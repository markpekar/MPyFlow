#!/usr/bin/env python3
"""
Persistent Python Sidecar for ESP/MicroPython VS Code Extension.

Protocol: NDJSON (one JSON-RPC 2.0 object per line) over stdin/stdout.
All non-RPC logs and stray print() calls are redirected to stderr.
Supports both real hardware via mpremote.transport_serial.SerialTransport
and a built-in virtual device (mock://esp32-mvp) for hardware-free testing.
"""

import base64
import codecs
import hashlib
import importlib
import io
import json
import os
import posixpath
import queue
import re
import sys
import threading
import time
import traceback
from contextlib import redirect_stderr, redirect_stdout
from typing import Any, Callable, Dict, List, Optional, Tuple

# 1. Isolate stdout strictly for JSON-RPC frames.
_rpc_fd = os.dup(1)
_rpc_out = os.fdopen(_rpc_fd, "w", buffering=1, encoding="utf-8", newline="\n")
os.dup2(2, 1)
sys.stdout = sys.stderr

try:
    from serial import SerialException  # type: ignore
    from serial.tools import list_ports  # type: ignore
except Exception:
    SerialException = type("SerialException", (Exception,), {})  # type: ignore
    list_ports = None  # type: ignore

try:
    from mpremote.transport import TransportError, TransportExecError  # type: ignore
except Exception:
    TransportError = None  # type: ignore
    TransportExecError = None  # type: ignore

try:
    import mpremote.transport_serial as mpremote_transport_serial  # type: ignore
    from mpremote.transport_serial import SerialTransport  # type: ignore

    # Force VT_ENABLED=True so SerialIntercept never strips ANSI escapes or blocks on partial reads
    mpremote_transport_serial.VT_ENABLED = True
except Exception:
    mpremote_transport_serial = None  # type: ignore
    SerialTransport = None  # type: ignore

try:
    from mpremote import mip as mpremote_mip  # type: ignore
except Exception:
    mpremote_mip = None  # type: ignore


MOCK_PORT = "mock://esp32-mvp"
MOUNT_POINT = "/remote"
UART_INTERFERENCE_RPC_CODE = -32010


def _is_mount_point_path(norm_path: str) -> bool:
    return norm_path == MOUNT_POINT or norm_path.startswith(MOUNT_POINT + "/")

_BANNER_RE = re.compile(
    r"(?:\r?\n)?MicroPython [^\r\n]*\r?\n"
    r'(?:Type "help\(\)" for more information\.[^\r\n]*\r?\n)?'
    r">>> ?"
)


class UartInterferenceError(RuntimeError):
    """Raised when background serial output corrupts Raw REPL handshakes or FS responses."""


def strip_friendly_repl_banner(text: str) -> str:
    """Strip MicroPython Ctrl-B friendly REPL banners/prompts while keeping async IRQ output."""
    if not text:
        return ""
    cleaned = text
    if cleaned.startswith(">") and not cleaned.startswith(">>>"):
        cleaned = cleaned[1:]

    def _replace_banner(match: re.Match[str]) -> str:
        before = cleaned[: match.start()]
        after = cleaned[match.end() :]
        if before.strip("\r\n") and after.strip("\r\n"):
            return "\r\n"
        return ""

    cleaned = _BANNER_RE.sub(_replace_banner, cleaned)
    if cleaned.endswith(">>> "):
        cleaned = cleaned[:-4]
    elif cleaned.endswith(">>>"):
        cleaned = cleaned[:-3]
    if not cleaned.strip("\r\n"):
        return ""
    return cleaned


def is_uart_interference_error(
    exc: BaseException, detect_eval_interference: bool = False
) -> bool:
    """Return True when an error likely came from noisy UART output disrupting Raw REPL."""
    if is_serial_disconnect_error(exc):
        return False
    if TransportExecError is not None and isinstance(exc, TransportExecError):
        return False
    if TransportError is not None and isinstance(exc, TransportError):
        return True
    if detect_eval_interference and isinstance(exc, (SyntaxError, ValueError)):
        return True
    msg = str(exc)
    return any(
        token in msg
        for token in (
            "could not enter raw repl",
            "unexpected read during raw paste",
            "could not complete raw paste",
            "could not exec command",
            "Timeout waiting for script error trailer",
        )
    )

write_lock = threading.Lock()
port_lock = threading.Lock()
cmd_queue: "queue.Queue[Dict[str, Any]]" = queue.Queue()


def log(msg: str) -> None:
    sys.stderr.write(f"[bridge.py] {msg}\n")
    sys.stderr.flush()


def is_serial_disconnect_error(exc: BaseException) -> bool:
    """Return True when an exception indicates the underlying serial/COM port dropped."""
    if isinstance(exc, SerialException):
        return True
    if isinstance(exc, OSError):
        winerror = getattr(exc, "winerror", None)
        # 5=ACCESS_DENIED, 22=BAD_COMMAND, 31=GEN_FAILURE, 433=NO_SUCH_DEVICE, 1167=DEVICE_NOT_CONNECTED
        if winerror in (5, 22, 31, 433, 1167):
            return True
    msg = str(exc)
    return any(
        token in msg
        for token in (
            "ClearCommError",
            "WriteFile failed",
            "GetOverlappedResult failed",
            "Device disconnected",
        )
    )


def send_json(payload: Dict[str, Any]) -> None:
    line = json.dumps(payload, ensure_ascii=False)
    with write_lock:
        _rpc_out.write(line + "\n")
        _rpc_out.flush()


def send_result(req_id: Any, result: Any) -> None:
    send_json({"jsonrpc": "2.0", "id": req_id, "result": result})


def send_error(req_id: Any, code: int, message: str, data: Any = None) -> None:
    err: Dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    send_json({"jsonrpc": "2.0", "id": req_id, "error": err})


def send_notification(method: str, params: Dict[str, Any]) -> None:
    send_json({"jsonrpc": "2.0", "method": method, "params": params})


class _MipOutputStream(io.TextIOBase):
    """Line-buffered stdout adapter that forwards mpremote.mip progress lines."""

    def __init__(self, on_output: Optional[Callable[[str], None]] = None) -> None:
        super().__init__()
        self._on_output = on_output
        self._buf = ""

    def write(self, s: str) -> int:
        if not s:
            return 0
        self._buf += s
        while "\n" in self._buf:
            line, self._buf = self._buf.split("\n", 1)
            cleaned = line.rstrip("\r")
            if cleaned and self._on_output:
                self._on_output(cleaned)
        return len(s)

    def flush(self) -> None:
        cleaned = self._buf.rstrip("\r")
        self._buf = ""
        if cleaned.strip() and self._on_output:
            self._on_output(cleaned)


class MockTransport:
    """In-memory virtual ESP32 MicroPython device for MVP testing without hardware."""

    def __init__(self, on_repl_data: Callable[[str], None]) -> None:
        self.port = MOCK_PORT
        self._on_repl_data = on_repl_data
        self._line_buf = ""
        self._closed = False
        self._exec_active = False
        self._interrupt_event = threading.Event()
        self._stdin_queue: "queue.Queue[str]" = queue.Queue()
        self._stdin_line_buf = ""
        self._bg_lock = threading.Lock()
        self._bg_timers: List[threading.Timer] = []
        self._mounted_path: Optional[str] = None
        self._globals: Dict[str, Any] = {"__name__": "__main__"}
        self._files: Dict[str, bytes] = {
            "/boot.py": (
                "# boot.py -- run on boot-up\n"
                "import gc\n"
                "gc.collect()\n"
            ).encode("utf-8"),
            "/main.py": (
                "# main.py -- sample ESP32 MicroPython script\n"
                "print('Hello from mock://esp32-mvp!')\n"
                "x = 21 * 2\n"
                "print('Answer =', x)\n"
            ).encode("utf-8"),
            "/lib/sensor.py": (
                "def read_temp():\n"
                "    return 24.7\n"
            ).encode("utf-8"),
        }
        self._dirs = {"/", "/lib"}
        self._emit_banner()

    def _cancel_bg_timers(self) -> None:
        with self._bg_lock:
            timers = list(self._bg_timers)
            self._bg_timers.clear()
        for timer in timers:
            try:
                timer.cancel()
            except Exception:
                pass

    @property
    def is_mounted(self) -> bool:
        return getattr(self, "_mounted_path", None) is not None

    def _clear_mounted_modules(self, mounted_path: Optional[str] = None) -> None:
        target = mounted_path or self._mounted_path
        if target:
            norm_root = os.path.normcase(os.path.realpath(target))
            for name, mod in list(sys.modules.items()):
                mod_file = getattr(mod, "__file__", None)
                if not mod_file:
                    continue
                try:
                    norm_mod = os.path.normcase(os.path.realpath(mod_file))
                    if os.path.commonpath([norm_root, norm_mod]) == norm_root:
                        del sys.modules[name]
                except Exception:
                    continue
        importlib.invalidate_caches()

    def mount_local(self, local_path: str, unsafe_links: bool = False) -> Dict[str, Any]:
        if not os.path.exists(local_path):
            raise FileNotFoundError(f"Directory not found: {local_path}")
        if not os.path.isdir(local_path):
            raise NotADirectoryError(f"Not a directory: {local_path}")
        abs_path = os.path.abspath(local_path)
        if self._mounted_path is not None:
            self._clear_mounted_modules(self._mounted_path)
        self._mounted_path = abs_path
        importlib.invalidate_caches()
        return self.mount_status()

    def umount_local(self) -> Dict[str, Any]:
        if self._mounted_path is not None:
            self._clear_mounted_modules(self._mounted_path)
            self._mounted_path = None
        return self.mount_status()

    def mount_status(self) -> Dict[str, Any]:
        return {
            "mounted": self._mounted_path is not None,
            "localPath": self._mounted_path,
            "mountPoint": MOUNT_POINT,
        }

    def _with_mount_context(
        self, fn: Callable[[], Any], sys_path_prepend: Optional[str] = None
    ) -> Any:
        if self._mounted_path is None:
            return fn()
        orig_sys_path = list(sys.path)
        orig_cwd = os.getcwd()
        orig_dont_write_bytecode = sys.dont_write_bytecode
        try:
            sys.dont_write_bytecode = True
            sys.path.insert(0, self._mounted_path)
            if sys_path_prepend and sys_path_prepend.startswith(MOUNT_POINT + "/"):
                rel = sys_path_prepend[len(MOUNT_POINT) + 1 :].strip("/")
                if rel:
                    sub_dir = os.path.abspath(os.path.join(self._mounted_path, rel))
                    norm_root = os.path.normcase(os.path.realpath(self._mounted_path))
                    try:
                        norm_sub = os.path.normcase(os.path.realpath(sub_dir))
                        if (
                            os.path.isdir(sub_dir)
                            and os.path.commonpath([norm_root, norm_sub]) == norm_root
                        ):
                            sys.path.insert(0, sub_dir)
                    except Exception:
                        pass
            os.chdir(self._mounted_path)
            return fn()
        finally:
            sys.dont_write_bytecode = orig_dont_write_bytecode
            try:
                os.chdir(orig_cwd)
            except Exception:
                pass
            sys.path[:] = orig_sys_path

    def _reset_vm_state(self) -> None:
        self._cancel_bg_timers()
        self._clear_mounted_modules()
        self._globals = {"__name__": "__main__"}

    def _schedule_bg_print(self, delay_s: float, text: str) -> None:
        if self._closed:
            return
        holder: List[Optional[threading.Timer]] = [None]

        def _fire() -> None:
            with self._bg_lock:
                if holder[0] in self._bg_timers:
                    self._bg_timers.remove(holder[0])
            if not self._closed:
                self._on_repl_data(str(text))

        timer = threading.Timer(max(0.0, float(delay_s)), _fire)
        timer.daemon = True
        holder[0] = timer
        with self._bg_lock:
            if self._closed:
                return
            self._bg_timers.append(timer)
            timer.start()

    def _emit_banner(self) -> None:
        self._on_repl_data(
            "MicroPython v1.24.0-mock on 2026-01-01; ESP32-S3 (Virtual MVP)\r\n"
            "Type \"help()\" for more information.\r\n>>> "
        )

    def _norm(self, path: str) -> str:
        if not path:
            return "/"
        p = posixpath.normpath("/" + path.lstrip("/"))
        return p

    def listdir(self, path: str) -> List[Dict[str, Any]]:
        base = self._norm(path)
        if base not in self._dirs:
            raise FileNotFoundError(f"Directory not found: {base}")

        seen: Dict[str, Dict[str, Any]] = {}
        prefix = "/" if base == "/" else base + "/"

        for d in sorted(self._dirs):
            if d == base or not d.startswith(prefix):
                continue
            rest = d[len(prefix) :]
            if "/" not in rest and rest:
                seen[rest] = {
                    "name": rest,
                    "path": prefix + rest,
                    "isDir": True,
                    "size": 0,
                }

        for fpath, content in sorted(self._files.items()):
            if not fpath.startswith(prefix):
                continue
            rest = fpath[len(prefix) :]
            if "/" not in rest and rest:
                seen[rest] = {
                    "name": rest,
                    "path": fpath,
                    "isDir": False,
                    "size": len(content),
                }

        return sorted(seen.values(), key=lambda item: (not item["isDir"], item["name"]))

    def read_file(self, path: str) -> bytes:
        p = self._norm(path)
        if p not in self._files:
            raise FileNotFoundError(f"File not found: {p}")
        return self._files[p]

    def write_file(self, path: str, data: bytes) -> None:
        p = self._norm(path)
        if self.is_mounted and _is_mount_point_path(p):
            raise PermissionError(
                "Cannot modify mounted local workspace '/remote' via board flash operations."
            )
        parent = posixpath.dirname(p)
        if parent and parent not in self._dirs:
            self.mkdir(parent)
        self._files[p] = data

    def rm_file(self, path: str) -> None:
        p = self._norm(path)
        if self.is_mounted and _is_mount_point_path(p):
            raise PermissionError(
                "Cannot modify mounted local workspace '/remote' via board flash operations."
            )
        if p in self._files:
            del self._files[p]
            return
        if p in self._dirs and p != "/":
            prefix = p + "/"
            for f in list(self._files.keys()):
                if f.startswith(prefix):
                    del self._files[f]
            for d in list(self._dirs):
                if d == p or d.startswith(prefix):
                    self._dirs.discard(d)
            return
        raise FileNotFoundError(f"Path not found: {p}")

    def rename(self, old_path: str, new_path: str) -> None:
        src = self._norm(old_path)
        dst = self._norm(new_path)
        if self.is_mounted and (_is_mount_point_path(src) or _is_mount_point_path(dst)):
            raise PermissionError(
                "Cannot modify mounted local workspace '/remote' via board flash operations."
            )
        if src == dst:
            return
        if src in self._files:
            parent = posixpath.dirname(dst)
            if parent and parent not in self._dirs:
                self.mkdir(parent)
            self._files[dst] = self._files.pop(src)
            return
        if src in self._dirs and src != "/":
            prefix = src + "/"
            self.mkdir(dst)
            for d in list(self._dirs):
                if d.startswith(prefix):
                    self._dirs.discard(d)
                    self._dirs.add(dst + d[len(src) :])
            self._dirs.discard(src)
            for f in list(self._files.keys()):
                if f.startswith(prefix):
                    self._files[dst + f[len(src) :]] = self._files.pop(f)
            return
        raise FileNotFoundError(f"Path not found: {src}")

    def mkdir(self, path: str) -> None:
        p = self._norm(path)
        if self.is_mounted and _is_mount_point_path(p):
            raise PermissionError(
                "Cannot modify mounted local workspace '/remote' via board flash operations."
            )
        parts = [seg for seg in p.split("/") if seg]
        cur = ""
        for seg in parts:
            cur += "/" + seg
            self._dirs.add(cur)

    def hash_file(self, path: str) -> Optional[str]:
        p = self._norm(path)
        if p not in self._files:
            return None
        return hashlib.sha256(self._files[p]).hexdigest()

    def write_stdin(self, data: str) -> None:
        for ch in data:
            if ch == "\x03":  # Ctrl+C
                self._stdin_line_buf = ""
                self._interrupt_event.set()
                self._stdin_queue.put("\x03")
                return
            elif ch in ("\r", "\n"):
                line = self._stdin_line_buf
                self._stdin_line_buf = ""
                self._stdin_queue.put(line)
            elif ch in ("\x7f", "\b"):
                if self._stdin_line_buf:
                    self._stdin_line_buf = self._stdin_line_buf[:-1]
            else:
                self._stdin_line_buf += ch

    def exec_code(
        self,
        code: str,
        on_output: Optional[Callable[[str], None]] = None,
        soft_reset: bool = False,
        sys_path_prepend: Optional[str] = None,
    ) -> Tuple[str, str]:
        if soft_reset:
            self._reset_vm_state()
        self._interrupt_event.clear()
        self._stdin_line_buf = ""
        while not self._stdin_queue.empty():
            try:
                self._stdin_queue.get_nowait()
            except queue.Empty:
                break

        out_buf = io.StringIO()
        err_buf = io.StringIO()
        streamed_pos = 0

        def _flush_out() -> None:
            nonlocal streamed_pos
            full = out_buf.getvalue()
            if len(full) > streamed_pos:
                delta = full[streamed_pos:]
                streamed_pos = len(full)
                if on_output and delta:
                    on_output(delta)

        def _interruptible_sleep(seconds: float) -> None:
            if self._interrupt_event.wait(max(0.0, float(seconds))):
                raise KeyboardInterrupt()

        def _mock_input(prompt: str = "") -> str:
            if prompt:
                out_buf.write(prompt)
                _flush_out()
            while True:
                if self._interrupt_event.is_set():
                    raise KeyboardInterrupt()
                try:
                    val = self._stdin_queue.get(timeout=0.05)
                except queue.Empty:
                    continue
                if val == "\x03" or self._interrupt_event.is_set():
                    raise KeyboardInterrupt()
                out_buf.write(val + "\n")
                _flush_out()
                return val

        # Patch sleep, input & async timer helpers in mock globals so loops, input() & bg jobs work
        self._globals["_mock_sleep"] = _interruptible_sleep
        self._globals["_mock_bg_print"] = self._schedule_bg_print
        self._globals["input"] = _mock_input
        orig_sleep = time.sleep
        time.sleep = _interruptible_sleep  # type: ignore
        self._exec_active = True
        try:
            with redirect_stdout(out_buf), redirect_stderr(err_buf):
                self._with_mount_context(
                    lambda: exec(compile(code, "<device>", "exec"), self._globals),
                    sys_path_prepend=sys_path_prepend,
                )
        except KeyboardInterrupt:
            err_buf.write("KeyboardInterrupt\n")
        except Exception:
            err_buf.write(traceback.format_exc())
        finally:
            self._exec_active = False
            time.sleep = orig_sleep  # type: ignore

        _flush_out()
        return out_buf.getvalue(), err_buf.getvalue()

    def exec_code_with_repl_tail(
        self,
        code: str,
        on_output: Optional[Callable[[str], None]] = None,
        soft_reset: bool = False,
        sys_path_prepend: Optional[str] = None,
    ) -> Tuple[str, str, str]:
        out, err = self.exec_code(
            code,
            on_output=on_output,
            soft_reset=soft_reset,
            sys_path_prepend=sys_path_prepend,
        )
        return out, err, ""

    def write_repl(self, data: str) -> None:
        for ch in data:
            if ch == "\x03":  # Ctrl+C
                self._line_buf = ""
                self._on_repl_data("^C\r\nKeyboardInterrupt\r\n>>> ")
            elif ch == "\x04":  # Ctrl+D
                self._line_buf = ""
                self._reset_vm_state()
                self._on_repl_data("\r\nMPY: soft reboot\r\n")
                self._emit_banner()
            elif ch == "\x02":  # Ctrl+B
                self._on_repl_data("\r\n")
                self._emit_banner()
            elif ch in ("\r", "\n"):
                line = self._line_buf
                self._line_buf = ""
                self._on_repl_data("\r\n")
                if line.strip():
                    out, err = self._eval_repl_line(line)
                    if out:
                        self._on_repl_data(out.replace("\n", "\r\n"))
                    if err:
                        self._on_repl_data(err.replace("\n", "\r\n"))
                self._on_repl_data(">>> ")
            elif ch in ("\x7f", "\b"):
                if self._line_buf:
                    self._line_buf = self._line_buf[:-1]
                    self._on_repl_data("\b \b")
            else:
                self._line_buf += ch
                self._on_repl_data(ch)

    def _eval_repl_line(self, line: str) -> Tuple[str, str]:
        out_buf = io.StringIO()
        err_buf = io.StringIO()

        def _do() -> None:
            try:
                val = eval(compile(line, "<repl>", "eval"), self._globals)
                if val is not None:
                    print(repr(val))
            except SyntaxError:
                exec(compile(line, "<repl>", "exec"), self._globals)

        try:
            with redirect_stdout(out_buf), redirect_stderr(err_buf):
                self._with_mount_context(_do)
        except Exception:
            err_buf.write(traceback.format_exc())
        return out_buf.getvalue(), err_buf.getvalue()

    def soft_reset(self, skip_main: bool = False) -> None:
        self._reset_vm_state()
        if not skip_main:
            self._on_repl_data("\r\nMPY: soft reboot\r\n")
            self._emit_banner()

    def hard_reset(self) -> None:
        self.umount_local()
        self._reset_vm_state()
        self._on_repl_data("\r\n[MOCK] Hard reset (machine.reset())\r\n")
        self._emit_banner()

    def interrupt(self) -> None:
        self._interrupt_event.set()
        if not self._exec_active:
            self.write_repl("\x03")

    def info(self) -> Dict[str, Any]:
        return {
            "port": self.port,
            "platform": "esp32-mock",
            "version": "MicroPython v1.24.0-mock",
            "isMock": True,
        }

    def stats(self) -> Dict[str, Any]:
        flash_used = sum(len(v) for v in self._files.values())
        flash_total = 2 * 1024 * 1024
        flash_free = max(0, flash_total - flash_used)
        ram_total = 327680
        ram_alloc = 48128
        ram_free = ram_total - ram_alloc
        return {
            "ramFree": ram_free,
            "ramAlloc": ram_alloc,
            "ramTotal": ram_total,
            "flashTotal": flash_total,
            "flashFree": flash_free,
            "flashUsed": flash_used,
            "freqMhz": 240,
        }

    def mip_install(
        self,
        package: str,
        target: Optional[str] = None,
        index: Optional[str] = None,
        mpy: bool = True,
        on_output: Optional[Callable[[str], None]] = None,
    ) -> Dict[str, Any]:
        pkg = package.strip()
        if not pkg:
            raise ValueError("Package name cannot be empty.")

        pkg_name = pkg.split("@", 1)[0]
        base_name = pkg_name.rstrip("/").rsplit("/", 1)[-1]
        if base_name.endswith(".py") or base_name.endswith(".mpy"):
            file_name = base_name
        else:
            module_name = base_name.replace("-", "_").replace(".", "_") or "package"
            file_name = f"{module_name}.py"

        resolved_target = self._norm(target or "/lib")
        dest = (
            f"/{file_name}"
            if resolved_target == "/"
            else f"{resolved_target}/{file_name}"
        )

        if on_output:
            on_output(f"Installing {pkg} to {resolved_target} (mock)")
            on_output(f"Installing: {dest}")

        stub_content = (
            f"# Mock mip package: {pkg}\n"
            f"PACKAGE_NAME = {pkg!r}\n"
        ).encode("utf-8")
        self.write_file(dest, stub_content)

        return {
            "ok": True,
            "package": pkg,
            "target": resolved_target,
        }

    def close(self) -> None:
        self._closed = True
        self._interrupt_event.set()
        self._cancel_bg_timers()
        self.umount_local()


class RealSerialSession:
    """Wrapper around mpremote.transport_serial.SerialTransport."""

    def __init__(
        self,
        port: str,
        baudrate: int,
        on_repl_data: Optional[Callable[[str], None]] = None,
        on_mount_state: Optional[Callable[[Dict[str, Any]], None]] = None,
    ) -> None:
        if SerialTransport is None:
            raise RuntimeError(
                "mpremote is not installed in this Python environment. "
                "Install it with: pip install mpremote"
            )
        self.port = port
        self.baudrate = baudrate
        self._on_repl_data = on_repl_data
        self._on_mount_state = on_mount_state
        self._pending_repl_leftover = ""
        self._mounted_path: Optional[str] = None
        self._mounted_unsafe_links = False
        self._closed = False
        self._write_lock = threading.Lock()
        self.transport = SerialTransport(port, baudrate=baudrate, wait=0)
        # Use a balanced serial read timeout (2.0s) so mpremote's serial.read(2) handshakes
        # (raw-paste 'R\x01', window size, 'OK') never truncate prematurely on
        # slow/busy boards, while still failing quickly if the board stops responding.
        # (read_repl_chunk checks ser.in_waiting first so it never blocks.)
        raw = self._raw_serial()
        if raw is not None:
            raw.timeout = 2.0
            raw.write_timeout = 2.0

    @property
    def is_mounted(self) -> bool:
        return getattr(self, "_mounted_path", None) is not None

    def _raw_serial(self) -> Any:
        ser = getattr(self.transport, "serial", None)
        if ser is None:
            return None
        return getattr(ser, "orig_serial", ser)

    def _is_serial_open(self) -> bool:
        raw = self._raw_serial()
        return bool(raw is not None and raw.is_open)

    def _close_mount_files(self) -> None:
        cmd = getattr(self.transport, "cmd", None)
        data_files = getattr(cmd, "data_files", None)
        if not isinstance(data_files, list):
            return
        for entry in data_files:
            if entry is not None:
                try:
                    entry[0].close()
                except Exception:
                    pass
        data_files.clear()

    def _detach_mount_intercept(self) -> None:
        self._close_mount_files()
        ser = getattr(self.transport, "serial", None)
        if ser is not None and hasattr(ser, "orig_serial"):
            self.transport.serial = ser.orig_serial
        if hasattr(self.transport, "mounted"):
            self.transport.mounted = False
        raw = self._raw_serial()
        if raw is not None:
            try:
                raw.timeout = 2.0
                raw.write_timeout = 2.0
            except Exception:
                pass

    def _notify_mount_state(self) -> None:
        if self._on_mount_state:
            self._on_mount_state(self.mount_status())

    def mount_status(self) -> Dict[str, Any]:
        return {
            "mounted": self._mounted_path is not None,
            "localPath": self._mounted_path,
            "mountPoint": MOUNT_POINT,
        }

    def _safe_write(self, data: bytes, flush: bool = False) -> None:
        with self._write_lock:
            if self._closed:
                return
            if not self._is_serial_open():
                raise SerialException(f"Serial port {self.port} is closed")
            ser = getattr(self.transport, "serial", None)
            ser.write(data)
            if flush:
                raw = self._raw_serial()
                if raw is not None:
                    try:
                        raw.flush()
                    except Exception:
                        # On Windows USB-CDC (ESP32-S2/S3/C3), FlushFileBuffers can fail
                        # transiently while another thread reads; write() already queued bytes.
                        pass

    def _drain_input(self, max_bytes: int = 65536, max_seconds: float = 0.2) -> None:
        raw = self._raw_serial()
        if raw is None or not raw.is_open:
            return
        ser = getattr(self.transport, "serial", None)
        if ser is not None and hasattr(ser, "buf"):
            ser.buf = b""
        deadline = time.monotonic() + max_seconds
        total = 0
        while total < max_bytes and time.monotonic() < deadline:
            n = raw.in_waiting
            if n <= 0:
                break
            chunk = raw.read(min(n, max_bytes - total))
            if not chunk:
                break
            total += len(chunk)

    def _drain_post_raw_repl_stray(self) -> None:
        raw = self._raw_serial()
        time.sleep(0.02)
        if raw is not None and raw.is_open and raw.in_waiting > 1:
            log(f"Draining {raw.in_waiting} stray bytes after enter_raw_repl")
            self._drain_input(max_seconds=0.15)
            self._safe_write(b"\x01", flush=True)
            self.transport.read_until(
                1, b"raw REPL; CTRL-B to exit\r\n", timeout_overall=1.5
            )

    def _enter_raw_repl_robust(
        self, max_attempts: int = 3, soft_reset: bool = False
    ) -> None:
        """Enter raw REPL reliably even if the board just reset on port open,
        is running a busy main.py loop, has a slow boot.py, or was left in paste/raw-REPL mode."""
        raw = self._raw_serial()
        if raw is not None:
            raw.timeout = 5.0 if self.is_mounted else 2.0

        timeouts = (1.5, 2.0, 2.5)
        last_err: Optional[Exception] = None
        for attempt in range(max_attempts):
            try:
                timeout_overall = timeouts[min(attempt, len(timeouts) - 1)]
                if soft_reset:
                    if attempt == 0:
                        if raw is not None and raw.is_open:
                            self._safe_write(b"\r\x03\x03", flush=True)
                            time.sleep(0.05)
                            self._drain_input()
                        self.transport.enter_raw_repl(
                            soft_reset=False, timeout_overall=timeout_overall
                        )
                    else:
                        # Force-silence high-frequency Timer/BLE UART spammers into raw REPL
                        if raw is not None and raw.is_open:
                            self._safe_write(b"\r\x03\x03\x01", flush=True)
                            time.sleep(0.05)
                            self._drain_input(max_seconds=0.1)

                    if raw is not None and raw.is_open:
                        self._safe_write(b"\x04", flush=True)
                    sr_data = self.transport.read_until(
                        1, b"soft reboot\r\n", timeout_overall=2.0
                    )
                    if attempt == 0 and not sr_data.endswith(b"soft reboot\r\n"):
                        raise RuntimeError("soft reboot banner not received")

                    data = self.transport.read_until(
                        1, b"raw REPL; CTRL-B to exit\r\n", timeout_overall=1.5
                    )
                    if data.endswith(b"raw REPL; CTRL-B to exit\r\n"):
                        self.transport.in_raw_repl = True
                        self._drain_post_raw_repl_stray()
                        return

                    # Slow/blocking boot.py (e.g. Wi-Fi connect): soft reboot already cleared RAM/timers;
                    # interrupt boot.py instead of sending another Ctrl-D.
                    log("Slow/blocking boot.py during soft reset; interrupting boot.py with Ctrl-C")
                    if raw is not None and raw.is_open:
                        self._safe_write(b"\r\x03\x03", flush=True)
                        time.sleep(0.1)
                        self._drain_input(max_seconds=0.2)
                    self.transport.enter_raw_repl(
                        soft_reset=False, timeout_overall=2.0
                    )
                    self._drain_post_raw_repl_stray()
                    return

                if raw is not None and raw.is_open:
                    # On later retries, send Ctrl-B first in case the board is stuck in raw REPL
                    if attempt >= 2:
                        self._safe_write(b"\r\x02", flush=True)
                        time.sleep(0.05)
                    # Interrupt any running script (main.py) or paste mode before Ctrl-A
                    self._safe_write(b"\r\x03\x03", flush=True)
                    time.sleep(0.05 if attempt == 0 else 0.15)
                    self._drain_input()

                self.transport.enter_raw_repl(
                    soft_reset=False, timeout_overall=timeout_overall
                )
                self._drain_post_raw_repl_stray()
                return
            except Exception as exc:
                if is_serial_disconnect_error(exc):
                    log(f"enter_raw_repl aborted due to serial disconnect: {exc}")
                    raise
                last_err = exc
                log(
                    f"enter_raw_repl attempt {attempt + 1}/{max_attempts} failed: {exc}"
                )
                if attempt + 1 < max_attempts:
                    # Give a rebooting ESP32 (e.g. CH343/CH340 DTR/RTS reset on open) time to finish boot
                    time.sleep(0.2)

        if last_err is not None:
            raise last_err

    def _exit_raw_repl_clean(self) -> str:
        """Exit raw REPL via Ctrl-B and drain the boilerplate banner while preserving async output."""
        if self._closed or not self._is_serial_open():
            return ""
        try:
            self.transport.exit_raw_repl()
            raw = self.transport.read_until(
                1, b">>> ", timeout=0.35, timeout_overall=0.6
            )
            text = raw.decode("utf-8", errors="replace")
            return strip_friendly_repl_banner(text)
        except Exception:
            return ""

    def _mount_in_raw_repl(self, local_path: str, unsafe_links: bool = False) -> None:
        if getattr(self.transport, "mounted", False):
            self._close_mount_files()
            try:
                self.transport.exec("import os; os.chdir('/')")
                self.transport.umount_local()
            except Exception:
                self._detach_mount_intercept()
        self.transport.mount_local(local_path, unsafe_links=unsafe_links)
        self._mounted_path = local_path
        self._mounted_unsafe_links = unsafe_links

    def mount_local(self, local_path: str, unsafe_links: bool = False) -> Dict[str, Any]:
        if not hasattr(self.transport, "mount_local"):
            raise RuntimeError(
                "Installed mpremote version does not support mount_local(). Upgrade mpremote."
            )
        if not os.path.exists(local_path):
            raise FileNotFoundError(f"Directory not found: {local_path}")
        if not os.path.isdir(local_path):
            raise NotADirectoryError(f"Not a directory: {local_path}")
        abs_path = os.path.abspath(local_path).rstrip("/\\")
        if not abs_path:
            abs_path = os.path.abspath(local_path)

        self._in_raw_repl(
            lambda: self._mount_in_raw_repl(abs_path, unsafe_links=unsafe_links)
        )
        self._notify_mount_state()
        return self.mount_status()

    def umount_local(self) -> Dict[str, Any]:
        if self._mounted_path is None and not getattr(self.transport, "mounted", False):
            return self.mount_status()

        def _do() -> None:
            try:
                if getattr(self.transport, "mounted", False):
                    self._close_mount_files()
                    try:
                        self.transport.exec("import os; os.chdir('/')")
                    except Exception:
                        pass
                    self.transport.umount_local()
            except Exception as exc:
                if is_serial_disconnect_error(exc):
                    raise
                if TransportExecError is None or not isinstance(exc, TransportExecError):
                    raise
            finally:
                self._detach_mount_intercept()
                self._mounted_path = None

        try:
            self._in_raw_repl(_do)
        finally:
            self._detach_mount_intercept()
            self._mounted_path = None
            self._notify_mount_state()
        return self.mount_status()

    def _in_raw_repl(
        self,
        fn: Callable[[], Any],
        soft_reset: bool = False,
        defer_repl_leftover: bool = False,
        detect_eval_interference: bool = False,
    ) -> Any:
        self._pending_repl_leftover = ""
        failed = False
        failed_exc: Optional[BaseException] = None
        disconnected = False
        remount_path = getattr(self, "_mounted_path", None) if soft_reset else None
        remount_unsafe = getattr(self, "_mounted_unsafe_links", False)
        if remount_path is not None:
            self._detach_mount_intercept()
        try:
            self._enter_raw_repl_robust(soft_reset=soft_reset)
            if remount_path is not None:
                if os.path.isdir(remount_path):
                    self._mount_in_raw_repl(remount_path, unsafe_links=remount_unsafe)
                else:
                    self._mounted_path = None
                    self._notify_mount_state()
                    raise FileNotFoundError(
                        f"Mounted workspace folder no longer exists: {remount_path}"
                    )
            return fn()
        except Exception as exc:
            failed = True
            failed_exc = exc
            disconnected = is_serial_disconnect_error(exc)
            if not disconnected and is_uart_interference_error(
                exc, detect_eval_interference=detect_eval_interference
            ):
                raise UartInterferenceError(str(exc)) from exc
            raise
        finally:
            if not disconnected and not self._closed:
                if failed and self._is_serial_open():
                    try:
                        err_msg = str(failed_exc).lower() if failed_exc is not None else ""
                        if "raw paste" in err_msg:
                            # Unstick raw-paste mode (Ctrl-D) and interrupt any partial command (Ctrl-C)
                            self._safe_write(b"\x04\r\x03\x03")
                        else:
                            # Interrupt without triggering an accidental Raw-REPL soft reboot
                            self._safe_write(b"\r\x03\x03")
                        time.sleep(0.05)
                        self._drain_input(max_seconds=0.15)
                    except Exception:
                        pass
                leftover = self._exit_raw_repl_clean()
                if leftover:
                    if defer_repl_leftover:
                        self._pending_repl_leftover = leftover
                    elif self._on_repl_data:
                        self._on_repl_data(leftover)

    def listdir(self, path: str) -> List[Dict[str, Any]]:
        norm = "/" if not path else ("/" + path.lstrip("/"))
        if norm != "/" and norm.endswith("/"):
            norm = norm.rstrip("/")

        def _do() -> List[Dict[str, Any]]:
            entries = self.transport.fs_listdir(norm)
            result: List[Dict[str, Any]] = []
            prefix = "/" if norm == "/" else norm + "/"
            for entry in entries:
                # mpremote DirResult(name, st_mode, st_ino, st_size)
                name = entry.name
                if self.is_mounted and norm == "/" and name == "remote":
                    continue
                is_dir = (entry.st_mode & 0x4000) != 0
                result.append(
                    {
                        "name": name,
                        "path": prefix + name,
                        "isDir": is_dir,
                        "size": int(entry.st_size),
                    }
                )
            return sorted(result, key=lambda item: (not item["isDir"], item["name"]))

        return self._in_raw_repl(_do, detect_eval_interference=True)

    def read_file(self, path: str) -> bytes:
        norm = "/" + path.lstrip("/")
        return self._in_raw_repl(
            lambda: self.transport.fs_readfile(norm, chunk_size=512),
            detect_eval_interference=True,
        )

    def _ensure_dir(self, dir_path: str) -> None:
        norm = "/" + dir_path.lstrip("/")
        if norm != "/" and norm.endswith("/"):
            norm = norm.rstrip("/")
        if not norm or norm == "/":
            return
        cur = ""
        for seg in [s for s in norm.split("/") if s]:
            cur += "/" + seg
            try:
                self.transport.fs_mkdir(cur)
            except Exception as exc:
                if is_serial_disconnect_error(exc):
                    raise

    def write_file(self, path: str, data: bytes) -> None:
        norm = "/" + path.lstrip("/")
        if self.is_mounted and _is_mount_point_path(norm):
            raise PermissionError(
                "Cannot modify mounted local workspace '/remote' via board flash operations. Edit files in Repository instead."
            )
        parent = posixpath.dirname(norm)

        def _do() -> None:
            if parent and parent != "/":
                self._ensure_dir(parent)
            self.transport.fs_writefile(norm, data)

        self._in_raw_repl(_do)

    def rm_file(self, path: str) -> None:
        norm = "/" + path.lstrip("/")
        if norm != "/" and norm.endswith("/"):
            norm = norm.rstrip("/")
        if self.is_mounted and _is_mount_point_path(norm):
            raise PermissionError(
                "Cannot modify mounted local workspace '/remote' via board flash operations. Edit files in Repository instead."
            )

        def _rm_recursive(p: str) -> None:
            st = self.transport.fs_stat(p)
            is_dir = (st.st_mode & 0x4000) != 0
            if is_dir:
                for entry in self.transport.fs_listdir(p):
                    child = ("/" if p == "/" else p + "/") + entry.name
                    _rm_recursive(child)
                self.transport.fs_rmdir(p)
            else:
                self.transport.fs_rmfile(p)

        self._in_raw_repl(lambda: _rm_recursive(norm), detect_eval_interference=True)

    def rename(self, old_path: str, new_path: str) -> None:
        src = "/" + old_path.lstrip("/")
        dst = "/" + new_path.lstrip("/")
        if self.is_mounted and (_is_mount_point_path(src) or _is_mount_point_path(dst)):
            raise PermissionError(
                "Cannot modify mounted local workspace '/remote' via board flash operations. Edit files in Repository instead."
            )
        cmd = f"import os\nos.rename({src!r}, {dst!r})\n"
        self._in_raw_repl(lambda: self.transport.exec(cmd))

    def hash_file(self, path: str) -> Optional[str]:
        norm = "/" + path.lstrip("/")

        def _do() -> Optional[str]:
            try:
                digest = self.transport.fs_hashfile(norm, "sha256")
                return digest.hex() if isinstance(digest, (bytes, bytearray)) else str(digest)
            except FileNotFoundError:
                return None

        return self._in_raw_repl(_do, detect_eval_interference=True)

    def mkdir(self, path: str) -> None:
        norm = "/" + path.lstrip("/")
        if self.is_mounted and _is_mount_point_path(norm):
            raise PermissionError(
                "Cannot modify mounted local workspace '/remote' via board flash operations. Edit files in Repository instead."
            )
        self._in_raw_repl(lambda: self._ensure_dir(norm))

    def _exec_raw_no_follow_robust(self, code: str) -> None:
        had_raw_paste = getattr(self.transport, "use_raw_paste", True)
        try:
            self.transport.exec_raw_no_follow(code)
            return
        except Exception as exc:
            if is_serial_disconnect_error(exc):
                raise
            msg = str(exc).lower()
            is_exec_err = TransportExecError is not None and isinstance(
                exc, TransportExecError
            )
            is_desync = (
                (
                    TransportError is not None
                    and isinstance(exc, TransportError)
                    and not is_exec_err
                )
                or "could not exec command" in msg
                or "could not enter raw repl" in msg
                or "unexpected read during raw paste" in msg
                or "could not complete raw paste" in msg
            )
            if not is_desync:
                raise
            log(
                f"exec_raw_no_follow desync ({exc}); resyncing Raw REPL and retrying once"
            )
            self._safe_write(b"\x03\x03", flush=True)
            time.sleep(0.05)
            self._drain_input(max_seconds=0.2)
            self._safe_write(b"\x02", flush=True)
            time.sleep(0.05)
            self._drain_input(max_seconds=0.15)
            if hasattr(self.transport, "use_raw_paste"):
                self.transport.use_raw_paste = had_raw_paste
            self._enter_raw_repl_robust(soft_reset=False)
            self.transport.exec_raw_no_follow(code)

    def _exec_code_impl(
        self,
        code: str,
        on_output: Optional[Callable[[str], None]] = None,
        soft_reset: bool = False,
        defer_repl_leftover: bool = False,
        sys_path_prepend: Optional[str] = None,
    ) -> Tuple[str, str]:
        def _do() -> Tuple[str, str]:
            if self._mounted_path is not None and not soft_reset:
                try:
                    has_remote_fs = bool(self.transport.eval('"RemoteFS" in globals()'))
                except Exception:
                    has_remote_fs = False
                if not has_remote_fs:
                    self._detach_mount_intercept()
                    if os.path.isdir(self._mounted_path):
                        self._mount_in_raw_repl(
                            self._mounted_path, unsafe_links=self._mounted_unsafe_links
                        )
                    else:
                        missing_path = self._mounted_path
                        self._mounted_path = None
                        self._notify_mount_state()
                        raise FileNotFoundError(
                            f"Mounted workspace folder no longer exists: {missing_path}"
                        )
            if sys_path_prepend:
                self.transport.exec(
                    "import sys\n"
                    f"_p = {sys_path_prepend!r}\n"
                    "if _p not in sys.path: sys.path.insert(0, _p)\n"
                    "del _p\n"
                )
            decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
            collected_chunks: List[str] = []

            def _consumer(chunk: bytes) -> None:
                clean = chunk.replace(b"\x04", b"")
                if not clean:
                    return
                text = decoder.decode(clean, final=False)
                if not text:
                    return
                collected_chunks.append(text)
                if on_output:
                    on_output(text)

            self._exec_raw_no_follow_robust(code)
            # Wait indefinitely for stdout (supports infinite loops), but bound stderr EOF to 5s
            # so a board that disconnects right after finishing never hangs forever.
            data = self.transport.read_until(1, b"\x04", timeout=None, data_consumer=_consumer)
            if not data.endswith(b"\x04"):
                raise RuntimeError("Device disconnected while waiting for script output")
            tail = decoder.decode(b"", final=True)
            if tail:
                collected_chunks.append(tail)
                if on_output:
                    on_output(tail)
            err_bytes = self.transport.read_until(1, b"\x04", timeout=5)
            if not err_bytes.endswith(b"\x04"):
                raise RuntimeError("Timeout waiting for script error trailer from device")
            err_bytes = err_bytes[:-1]
            return (
                "".join(collected_chunks),
                err_bytes.decode("utf-8", errors="replace"),
            )

        return self._in_raw_repl(
            _do, soft_reset=soft_reset, defer_repl_leftover=defer_repl_leftover
        )

    def exec_code(
        self,
        code: str,
        on_output: Optional[Callable[[str], None]] = None,
        soft_reset: bool = False,
        sys_path_prepend: Optional[str] = None,
    ) -> Tuple[str, str]:
        return self._exec_code_impl(
            code,
            on_output=on_output,
            soft_reset=soft_reset,
            defer_repl_leftover=False,
            sys_path_prepend=sys_path_prepend,
        )

    def exec_code_with_repl_tail(
        self,
        code: str,
        on_output: Optional[Callable[[str], None]] = None,
        soft_reset: bool = False,
        sys_path_prepend: Optional[str] = None,
    ) -> Tuple[str, str, str]:
        out, err = self._exec_code_impl(
            code,
            on_output=on_output,
            soft_reset=soft_reset,
            defer_repl_leftover=True,
            sys_path_prepend=sys_path_prepend,
        )
        return out, err, self._pending_repl_leftover

    def soft_reset(self, skip_main: bool = False) -> None:
        if skip_main:
            # Soft reboot inside raw REPL (Ctrl-A -> Ctrl-D) clears RAM/timers/BLE and skips main.py
            self._in_raw_repl(lambda: None, soft_reset=True)
            return
        if self._mounted_path is not None:
            remount_path = self._mounted_path
            remount_unsafe = self._mounted_unsafe_links
            self._detach_mount_intercept()
            self._safe_write(b"\x03\x04", flush=True)
            raw = self._raw_serial()
            acc = b""
            decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
            deadline = time.monotonic() + 2.5
            prompt_reached = False
            while time.monotonic() < deadline and raw is not None and raw.is_open:
                n = raw.in_waiting
                if n > 0:
                    chunk = raw.read(n)
                    if chunk:
                        acc += chunk
                        text = decoder.decode(chunk, final=False)
                        if text and self._on_repl_data:
                            self._on_repl_data(text)
                        if b">>> " in acc:
                            prompt_reached = True
                            break
                else:
                    time.sleep(0.02)
            tail = decoder.decode(b"", final=True)
            if tail and self._on_repl_data:
                self._on_repl_data(tail)
            if prompt_reached and os.path.isdir(remount_path):
                try:
                    self._enter_raw_repl_robust(soft_reset=False)
                    self._mount_in_raw_repl(remount_path, unsafe_links=remount_unsafe)
                    leftover = self._exit_raw_repl_clean()
                    if leftover and self._on_repl_data:
                        self._on_repl_data(leftover)
                    return
                except Exception as exc:
                    log(f"Remount after soft_reset failed: {exc}")
            self._mounted_path = None
            self._notify_mount_state()
            return
        self._safe_write(b"\x03\x04", flush=True)

    def hard_reset(self) -> None:
        if self._mounted_path is not None:
            self._detach_mount_intercept()
            self._mounted_path = None
            self._notify_mount_state()
        self._enter_raw_repl_robust()
        try:
            # Wait briefly for the raw REPL '>' prompt, then send machine.reset()
            # via standard raw REPL (NOT mpremote's exec_raw_no_follow/raw_paste_write,
            # whose read_until(1, b"\x04") has a 10s inter-char timeout and no overall
            # timeout, causing 15s RPC timeouts when the MCU reboots or prints boot logs).
            try:
                self.transport.read_until(1, b">", timeout=0.5, timeout_overall=1.0)
            except Exception as exc:
                if is_serial_disconnect_error(exc):
                    raise
            self._safe_write(b"import machine; machine.reset()\x04", flush=True)
            try:
                self.transport.read_until(1, b"OK", timeout=0.3, timeout_overall=0.5)
            except Exception:
                # Board may immediately reset USB-CDC before sending 'OK'
                pass
        finally:
            # Do not call exit_raw_repl() after machine.reset(): the MCU is already
            # rebooting out of raw REPL, and writing Ctrl-B to a resetting USB-CDC
            # port can stall or inject bytes into the bootloader.
            self.transport.in_raw_repl = False

    def interrupt(self) -> None:
        self._safe_write(b"\x03\x03", flush=False)

    def write_repl(self, data: str) -> None:
        self._safe_write(data.encode("utf-8"), flush=False)

    def write_stdin(self, data: str) -> None:
        self._safe_write(data.encode("utf-8"), flush=False)

    def read_repl_chunk(self) -> bytes:
        if self._closed:
            return b""
        raw = self._raw_serial()
        if raw is None or not raw.is_open:
            return b""
        ser = getattr(self.transport, "serial", None)
        if ser is not None and hasattr(ser, "orig_serial"):
            chunks: List[bytes] = []
            for _ in range(512):
                avail = ser.inWaiting()
                if avail > 0:
                    chunks.append(ser.read(avail))
                elif raw.in_waiting > 0:
                    # RemoteFS 0x18 command was serviced inside ser.inWaiting(); keep draining
                    continue
                else:
                    break
            return b"".join(chunks)
        n = raw.in_waiting
        if n > 0:
            return raw.read(n)
        return b""

    def _parse_last_json_dict(self, out: str) -> Dict[str, Any]:
        for line in reversed(out.splitlines()):
            s = line.strip()
            if s.startswith("{") and s.endswith("}"):
                try:
                    candidate = json.loads(s)
                    if isinstance(candidate, dict):
                        return candidate
                except Exception:
                    continue
        return {}

    def info(self) -> Dict[str, Any]:
        out, _ = self.exec_code(
            "import sys, json; "
            "print(json.dumps({'platform': sys.platform, 'version': sys.version}))"
        )
        parsed = self._parse_last_json_dict(out)
        return {
            "port": self.port,
            "platform": parsed.get("platform", "micropython"),
            "version": parsed.get("version", "unknown"),
            "isMock": False,
        }

    def stats(self) -> Dict[str, Any]:
        code = (
            "import gc, json, os\n"
            "gc.collect()\n"
            "rf = gc.mem_free()\n"
            "ra = gc.mem_alloc()\n"
            "rt = rf + ra\n"
            "ft = ff = fu = None\n"
            "try:\n"
            "    sv = os.statvfs('/')\n"
            "    ft = sv[0] * sv[2]\n"
            "    ff = sv[0] * sv[3]\n"
            "    fu = ft - ff\n"
            "except Exception:\n"
            "    pass\n"
            "fm = None\n"
            "try:\n"
            "    import machine\n"
            "    f = machine.freq()\n"
            "    if isinstance(f, (tuple, list)):\n"
            "        f = f[0]\n"
            "    fm = int(f // 1000000)\n"
            "except Exception:\n"
            "    pass\n"
            "print(json.dumps({'ramFree': rf, 'ramAlloc': ra, 'ramTotal': rt, 'flashTotal': ft, 'flashFree': ff, 'flashUsed': fu, 'freqMhz': fm}))\n"
        )
        out, _ = self.exec_code(code)
        parsed = self._parse_last_json_dict(out)
        return {
            "ramFree": parsed.get("ramFree"),
            "ramAlloc": parsed.get("ramAlloc"),
            "ramTotal": parsed.get("ramTotal"),
            "flashTotal": parsed.get("flashTotal"),
            "flashFree": parsed.get("flashFree"),
            "flashUsed": parsed.get("flashUsed"),
            "freqMhz": parsed.get("freqMhz"),
        }

    def mip_install(
        self,
        package: str,
        target: Optional[str] = None,
        index: Optional[str] = None,
        mpy: bool = True,
        on_output: Optional[Callable[[str], None]] = None,
    ) -> Dict[str, Any]:
        if mpremote_mip is None:
            raise RuntimeError(
                "mpremote.mip is not available in this Python environment. "
                "Install or upgrade mpremote with: pip install -U mpremote"
            )

        pkg = package.strip()
        if not pkg:
            raise ValueError("Package name cannot be empty.")

        version: Optional[str] = None
        if "@" in pkg:
            pkg, version = pkg.split("@", 1)

        resolved_index = (index or mpremote_mip._PACKAGE_INDEX).rstrip("/")

        def _do() -> Dict[str, Any]:
            resolved_target = target.strip() if target else ""
            if not resolved_target:
                self.transport.exec("import sys")
                lib_paths = [
                    p
                    for p in self.transport.eval("sys.path")
                    if isinstance(p, str) and not p.startswith("/rom") and p.endswith("/lib")
                ]
                resolved_target = lib_paths[0] if lib_paths and lib_paths[0] else "/lib"
            resolved_target = "/" + resolved_target.lstrip("/")
            if resolved_target != "/" and resolved_target.endswith("/"):
                resolved_target = resolved_target.rstrip("/")
            if resolved_target != "/":
                self._ensure_dir(resolved_target)

            stream = _MipOutputStream(on_output)
            with redirect_stdout(stream):
                mpremote_mip._install_package(
                    self.transport,
                    pkg,
                    resolved_index,
                    resolved_target,
                    version,
                    mpy,
                )
            stream.flush()
            return {
                "ok": True,
                "package": package.strip(),
                "target": resolved_target,
            }

        return self._in_raw_repl(_do)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._detach_mount_intercept()
        self._mounted_path = None
        raw = self._raw_serial()
        if raw is not None:
            for fn_name in ("cancel_read", "cancel_write"):
                fn = getattr(raw, fn_name, None)
                if callable(fn):
                    try:
                        fn()
                    except Exception:
                        pass
        try:
            self.transport.close()
        except Exception:
            pass


class BridgeState:
    def __init__(self) -> None:
        self.session: Optional[Any] = None
        self.port: Optional[str] = None
        self.repl_running = False
        self.exec_active = False
        self.repl_thread: Optional[threading.Thread] = None
        self._disconnect_lock = threading.Lock()

    def set_state(self, state: str) -> None:
        send_notification("device/state", {"state": state, "port": self.port})

    def start_repl_reader(self) -> None:
        if isinstance(self.session, MockTransport):
            return
        self.repl_running = True
        self.repl_thread = threading.Thread(target=self._repl_loop, daemon=True)
        self.repl_thread.start()

    def stop_repl_reader(self) -> None:
        self.repl_running = False
        t = self.repl_thread
        if t and t.is_alive() and threading.current_thread() is not t:
            t.join(timeout=0.5)
        if threading.current_thread() is not t:
            self.repl_thread = None

    def handle_unexpected_disconnect(self, reason: str) -> None:
        with self._disconnect_lock:
            sess = self.session
            dropped_port = self.port
            was_mounted = bool(sess is not None and getattr(sess, "is_mounted", False))
            if sess is None and dropped_port is None:
                return
            log(f"Unexpected disconnect on {dropped_port}: {reason}")
            self.repl_running = False
            self.session = None
            self.port = None
            t = self.repl_thread
            if t and t.is_alive() and threading.current_thread() is not t:
                t.join(timeout=0.5)
            if threading.current_thread() is not t:
                self.repl_thread = None
            if sess is not None:
                try:
                    sess.close()
                except Exception:
                    pass
            send_notification(
                "device/state",
                {"state": "offline", "port": dropped_port, "unexpected": True},
            )
            if was_mounted:
                send_notification(
                    "mount/state",
                    {"mounted": False, "localPath": None, "mountPoint": MOUNT_POINT},
                )

    def _repl_loop(self) -> None:
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        while self.repl_running:
            chunk = b""
            try:
                if port_lock.acquire(timeout=0.02):
                    try:
                        sess = self.session
                        if isinstance(sess, RealSerialSession):
                            chunk = sess.read_repl_chunk()
                    finally:
                        port_lock.release()
            except Exception as exc:
                self.handle_unexpected_disconnect(f"REPL reader error: {exc}")
                return

            if chunk:
                text = decoder.decode(chunk, final=False)
                if text:
                    send_notification("repl/data", {"data": text})
            else:
                time.sleep(0.01)

        tail = decoder.decode(b"", final=True)
        if tail:
            send_notification("repl/data", {"data": tail})


state = BridgeState()


def _close_session_bounded(sess: Any, timeout: float = 1.5) -> bool:
    """Close a device session in a daemon thread so a wedged serial driver cannot block main()."""
    if sess is None:
        return True

    def _closer() -> None:
        try:
            sess.close()
        except Exception:
            pass

    t = threading.Thread(target=_closer, daemon=True)
    t.start()
    t.join(timeout=timeout)
    return not t.is_alive()


def list_available_ports(include_mock: bool = True) -> List[Dict[str, Any]]:
    ports: List[Dict[str, Any]] = []
    if list_ports is not None:
        try:
            for p in list_ports.comports():
                ports.append(
                    {
                        "port": p.device,
                        "description": p.description or p.device,
                        "hwid": p.hwid or "",
                        "manufacturer": p.manufacturer or "",
                        "isMock": False,
                    }
                )
        except Exception as exc:
            log(f"Failed to enumerate serial ports: {exc}")

    if include_mock:
        ports.append(
            {
                "port": MOCK_PORT,
                "description": "Virtual ESP32-S3 (Mock MVP Device)",
                "hwid": "MOCK:ESP32:0001",
                "manufacturer": "Local Simulator",
                "isMock": True,
            }
        )
    return ports


def require_session() -> Any:
    if state.session is None:
        raise RuntimeError("No device connected. Call device/connect first.")
    return state.session


def dispatch_request(req: Dict[str, Any]) -> None:
    req_id = req.get("id")
    method = req.get("method", "")
    params = req.get("params") or {}

    try:
        if method == "ports/list":
            include_mock = bool(params.get("includeMock", True))
            send_result(req_id, {"ports": list_available_ports(include_mock)})
            return

        if method == "device/connect":
            port = str(params["port"])
            baudrate = int(params.get("baudrate", 115200))

            state.stop_repl_reader()
            was_mounted = False
            with port_lock:
                if state.session is not None:
                    was_mounted = bool(getattr(state.session, "is_mounted", False))
                    try:
                        state.session.close()
                    except Exception:
                        pass
                    state.session = None
                    state.port = None
                if was_mounted:
                    send_notification(
                        "mount/state",
                        {"mounted": False, "localPath": None, "mountPoint": MOUNT_POINT},
                    )

                if port == MOCK_PORT:
                    state.session = MockTransport(
                        on_repl_data=lambda data: send_notification(
                            "repl/data", {"data": data}
                        )
                    )
                else:
                    state.session = RealSerialSession(
                        port,
                        baudrate,
                        on_repl_data=lambda data: send_notification(
                            "repl/data", {"data": data}
                        ),
                        on_mount_state=lambda st: send_notification("mount/state", st),
                    )
                state.port = port

            state.start_repl_reader()
            state.set_state("idle")
            send_result(req_id, {"connected": True, "port": port})
            return

        if method == "device/disconnect":
            state.stop_repl_reader()
            was_mounted = False
            with state._disconnect_lock:
                with port_lock:
                    if state.session is not None:
                        was_mounted = bool(getattr(state.session, "is_mounted", False))
                        try:
                            state.session.close()
                        except Exception:
                            pass
                    state.session = None
                    state.port = None
            if was_mounted:
                send_notification(
                    "mount/state",
                    {"mounted": False, "localPath": None, "mountPoint": MOUNT_POINT},
                )
            state.set_state("offline")
            send_result(req_id, {"disconnected": True})
            return

        # Operations requiring an active device session
        with port_lock:
            sess = require_session()
            if method == "device/info":
                result = sess.info()
            elif method == "device/stats":
                result = sess.stats()
            elif method == "device/softReset":
                skip_main = bool(params.get("skipMain", False))
                sess.soft_reset(skip_main=skip_main)
                result = {"ok": True}
            elif method == "device/hardReset":
                was_mock_mounted = isinstance(sess, MockTransport) and sess.is_mounted
                sess.hard_reset()
                if was_mock_mounted:
                    send_notification(
                        "mount/state",
                        {"mounted": False, "localPath": None, "mountPoint": MOUNT_POINT},
                    )
                result = {"ok": True}
            elif method == "mount/start":
                local_path = str(params["path"])
                unsafe_links = bool(params.get("unsafeLinks", False))
                result = sess.mount_local(local_path, unsafe_links=unsafe_links)
                if isinstance(sess, MockTransport):
                    send_notification("mount/state", result)
            elif method == "mount/stop":
                result = sess.umount_local()
                if isinstance(sess, MockTransport):
                    send_notification("mount/state", result)
            elif method == "fs/ls":
                path = str(params.get("path", "/"))
                result = {"entries": sess.listdir(path)}
            elif method == "fs/read":
                path = str(params["path"])
                raw = sess.read_file(path)
                result = {
                    "path": path,
                    "contentBase64": base64.b64encode(raw).decode("ascii"),
                }
            elif method == "fs/write":
                path = str(params["path"])
                raw = base64.b64decode(str(params["contentBase64"]))
                sess.write_file(path, raw)
                result = {"ok": True, "bytes": len(raw)}
            elif method == "fs/rm":
                path = str(params["path"])
                sess.rm_file(path)
                result = {"ok": True}
            elif method == "fs/rename":
                old_path = str(params["oldPath"])
                new_path = str(params["newPath"])
                sess.rename(old_path, new_path)
                result = {"ok": True}
            elif method == "fs/mkdir":
                path = str(params["path"])
                sess.mkdir(path)
                result = {"ok": True}
            elif method == "fs/hash":
                path = str(params["path"])
                digest = sess.hash_file(path)
                result = {"exists": digest is not None, "sha256": digest}
            elif method == "mip/install":
                package = str(params["package"])
                raw_target = params.get("target")
                target = str(raw_target) if raw_target is not None else None
                raw_index = params.get("index")
                index = str(raw_index) if raw_index is not None else None
                mpy = bool(params.get("mpy", True))
                start_msg = (
                    f"Installing {package} -> {target}..."
                    if target
                    else f"Installing {package}..."
                )
                state.set_state("busy")
                disconnected = False
                try:
                    send_notification("mip/output", {"data": start_msg})
                    result = sess.mip_install(
                        package,
                        target=target,
                        index=index,
                        mpy=mpy,
                        on_output=lambda line: send_notification("mip/output", {"data": line}),
                    )
                    send_notification(
                        "mip/output",
                        {
                            "data": f"Done installing {result.get('package', package)} -> {result.get('target', target or '/lib')}."
                        },
                    )
                except Exception as exc:
                    disconnected = is_serial_disconnect_error(exc)
                    raise
                finally:
                    if not disconnected and state.session is not None:
                        state.set_state("idle")
            elif method == "exec/run":
                code = str(params["code"])
                soft_reset = bool(params.get("softReset", False))
                raw_prepend = params.get("sysPathPrepend")
                sys_path_prepend = str(raw_prepend) if raw_prepend else None
                state.exec_active = True
                state.set_state("busy")
                disconnected = False
                try:
                    stdout, stderr, leftover_repl = sess.exec_code_with_repl_tail(
                        code,
                        on_output=lambda chunk: send_notification("exec/output", {"data": chunk}),
                        soft_reset=soft_reset,
                        sys_path_prepend=sys_path_prepend,
                    )
                except Exception as exc:
                    disconnected = is_serial_disconnect_error(exc)
                    raise
                finally:
                    state.exec_active = False
                    if not disconnected and state.session is not None:
                        state.set_state("idle")
                send_result(req_id, {"stdout": stdout, "stderr": stderr})
                if leftover_repl:
                    send_notification("repl/data", {"data": leftover_repl})
                return
            else:
                send_error(req_id, -32601, f"Method not found: {method}")
                return
        send_result(req_id, result)

    except Exception as exc:
        log(f"Error handling {method}: {exc}")
        if is_serial_disconnect_error(exc) and isinstance(state.session, RealSerialSession):
            state.handle_unexpected_disconnect(f"{method} failed: {exc}")
        if req_id is not None:
            if isinstance(exc, UartInterferenceError):
                send_error(req_id, UART_INTERFERENCE_RPC_CODE, str(exc))
            else:
                send_error(req_id, -32000, str(exc))


def worker_loop() -> None:
    while True:
        req = cmd_queue.get()
        if req is None:
            break
        dispatch_request(req)
        cmd_queue.task_done()


def main() -> None:
    log("Sidecar started")
    worker = threading.Thread(target=worker_loop, daemon=True)
    worker.start()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError as exc:
            log(f"Invalid JSON frame: {exc}")
            continue

        method = msg.get("method", "")
        params = msg.get("params") or {}
        req_id = msg.get("id")

        # Out-of-band fast paths (do not wait behind queued exec/fs commands)
        if method == "ports/list":
            include_mock = bool(params.get("includeMock", True))

            def _list_ports_job(rid: Any = req_id, inc_mock: bool = include_mock) -> None:
                try:
                    send_result(rid, {"ports": list_available_ports(inc_mock)})
                except Exception as exc:
                    if rid is not None:
                        send_error(rid, -32000, str(exc))

            threading.Thread(target=_list_ports_job, daemon=True).start()
            continue

        if method == "mount/status":
            sess = state.session
            if sess is None:
                send_result(
                    req_id,
                    {"mounted": False, "localPath": None, "mountPoint": MOUNT_POINT},
                )
            else:
                send_result(req_id, sess.mount_status())
            continue

        if method == "repl/write":
            sess = state.session
            if sess is not None:
                try:
                    data = str(params.get("data", ""))
                    if state.exec_active:
                        # Feed interactive input() or Ctrl+C directly to the running script
                        sess.write_stdin(data)
                    elif "\x04" in data and getattr(sess, "is_mounted", False):
                        # Soft reset via worker thread so mounted /remote cleanly remounts/unmounts
                        cmd_queue.put(
                            {"jsonrpc": "2.0", "method": "device/softReset", "params": {"skipMain": False}}
                        )
                    elif port_lock.acquire(timeout=0.05):
                        try:
                            if state.session is sess:
                                sess.write_repl(data)
                        finally:
                            port_lock.release()
                except Exception as exc:
                    log(f"repl/write error: {exc}")
                    if is_serial_disconnect_error(exc) and isinstance(sess, RealSerialSession):
                        state.handle_unexpected_disconnect(f"repl/write failed: {exc}")
            continue

        if method == "device/disconnect":
            state.stop_repl_reader()
            was_mounted = False
            sess = None
            acquired = port_lock.acquire(timeout=0.3)
            try:
                with state._disconnect_lock:
                    sess = state.session
                    if sess is not None:
                        was_mounted = bool(getattr(sess, "is_mounted", False))
                    state.session = None
                    state.port = None
            finally:
                if acquired:
                    port_lock.release()
            closed_cleanly = _close_session_bounded(sess, timeout=1.5) if sess is not None else True
            if acquired:
                worker_released = True
            else:
                reacquired = port_lock.acquire(timeout=0.5)
                if reacquired:
                    port_lock.release()
                worker_released = reacquired
            worker_stuck = (not closed_cleanly) or (not worker_released)
            if was_mounted:
                send_notification(
                    "mount/state",
                    {"mounted": False, "localPath": None, "mountPoint": MOUNT_POINT},
                )
            state.set_state("offline")
            if req_id is not None:
                send_result(req_id, {"disconnected": True, "workerStuck": worker_stuck})
            continue

        if method == "device/interrupt":
            sess = state.session
            try:
                if sess is not None:
                    if state.exec_active:
                        # Worker thread holds port_lock during exec_code; write Ctrl+C directly
                        sess.interrupt()
                    elif port_lock.acquire(timeout=0.15):
                        try:
                            if state.session is sess:
                                sess.interrupt()
                        finally:
                            port_lock.release()
                if req_id is not None:
                    send_result(req_id, {"ok": True})
            except Exception as exc:
                if is_serial_disconnect_error(exc) and isinstance(sess, RealSerialSession):
                    state.handle_unexpected_disconnect(f"device/interrupt failed: {exc}")
                if req_id is not None:
                    send_error(req_id, -32000, str(exc))
            continue

        cmd_queue.put(msg)

    # Graceful shutdown on stdin EOF
    state.stop_repl_reader()
    with port_lock:
        if state.session is not None:
            try:
                state.session.close()
            except Exception:
                pass
    log("Sidecar stopped")


if __name__ == "__main__":
    main()
