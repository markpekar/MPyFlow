import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

async function waitFor(predicate, timeoutMs = 2000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

const { MpremoteBridge, resolveMountedSubdirPath } = require(
  path.join(rootDir, "dist", "bridge", "MpremoteBridge.js")
);
const { detectLocalMountHint } = require(
  path.join(rootDir, "dist", "execution", "MountHintHelper.js")
);
const { getVenvPythonPath } = require(path.join(rootDir, "dist", "env", "EnvironmentManager.js"));
const {
  parsePlotLine,
  PlotterStreamParser,
  samplesToCsv,
} = require(path.join(rootDir, "dist", "plotter", "PlotterParser.js"));
const {
  FIRMWARE_BOARDS,
  parseMicroPythonDownloadHtml,
  parseEsptoolChipOutput,
  parseEsptoolProgress,
  buildEsptoolEraseArgs,
  buildEsptoolWriteArgs,
  detectUf2Drives,
  flashUf2ToDrive,
} = require(path.join(rootDir, "dist", "flasher", "FirmwareFlasher.js"));
const {
  syncProjectToBoard,
  syncBoardToProject,
  shouldIgnorePath,
  loadIgnorePatterns,
} = require(path.join(rootDir, "dist", "fs", "ProjectSync.js"));

async function main() {
  const defaultPy = process.platform === "win32" ? "python" : "python3";
  const bridgePath = path.join(rootDir, "python", "bridge.py");
  const bridge = new MpremoteBridge(defaultPy, bridgePath);

  const replChunks = [];
  const states = [];
  bridge.on("replData", (chunk) => replChunks.push(chunk));
  bridge.on("deviceState", (ev) => states.push(ev.state));
  bridge.on("log", (line) => console.error(line));

  const tStart = performance.now();
  bridge.start();

  // 1. List ports
  const ports = await bridge.listPorts(true);
  const tCold = performance.now() - tStart;
  console.log(`[1] ports/list (${tCold.toFixed(1)} ms cold):`, ports.map((p) => p.port));
  assert.ok(
    ports.some((p) => p.port === "mock://esp32-mvp"),
    "Expected mock://esp32-mvp in port list"
  );

  // 2. Connect to virtual mock device
  const tConn = performance.now();
  const conn = await bridge.connect("mock://esp32-mvp", 115200);
  console.log(`[2] device/connect (${(performance.now() - tConn).toFixed(1)} ms):`, conn);
  assert.equal(conn.connected, true);

  // 3. Device info
  const info = await bridge.getDeviceInfo();
  console.log("[3] device/info:", info);
  assert.equal(info.isMock, true);

  // 3b. Device stats (RAM / Flash / CPU telemetry)
  const stats = await bridge.getDeviceStats();
  console.log("[3b] device/stats:", stats);
  assert.ok(typeof stats.ramFree === "number" && stats.ramFree > 0, "Expected positive ramFree");
  assert.ok(typeof stats.ramTotal === "number" && stats.ramTotal >= stats.ramFree, "Expected ramTotal >= ramFree");
  assert.ok(typeof stats.flashTotal === "number" && stats.flashTotal > 0, "Expected positive flashTotal");
  assert.ok(typeof stats.flashFree === "number" && stats.flashFree <= stats.flashTotal, "Expected flashFree <= flashTotal");
  assert.equal(stats.freqMhz, 240);

  // 4. List root directory (warm latency test)
  const tLs = performance.now();
  const rootEntries = await bridge.listDir("/");
  console.log(
    `[4] fs/ls '/' (${(performance.now() - tLs).toFixed(1)} ms warm):`,
    rootEntries.map((e) => e.name)
  );
  assert.ok(rootEntries.some((e) => e.name === "main.py"));

  // 5. Write & read back file
  const payload = Buffer.from("print('MVP OK:', 2 + 2)\n", "utf-8");
  const tWrite = performance.now();
  const writeRes = await bridge.writeFile("/test_mvp.py", payload);
  console.log(`[5] fs/write (${(performance.now() - tWrite).toFixed(1)} ms):`, writeRes);
  assert.equal(writeRes.ok, true);

  const readBack = await bridge.readFile("/test_mvp.py");
  assert.equal(readBack.toString("utf-8"), payload.toString("utf-8"));
  console.log("[6] fs/read verified exact roundtrip");

  // 6. Execute Python code on device
  const tExec = performance.now();
  const execRes = await bridge.execCode("a = 6 * 7\nprint('result:', a)");
  console.log(`[7] exec/run (${(performance.now() - tExec).toFixed(1)} ms):`, execRes);
  assert.equal(execRes.stdout.trim(), "result: 42");
  assert.equal(execRes.stderr, "");

  // 7. Interactive REPL roundtrip
  replChunks.length = 0;
  bridge.writeRepl("100 + 23\r");
  await waitFor(() => replChunks.join("").includes("123"));
  const replOut = replChunks.join("");
  console.log("[8] REPL roundtrip output:", JSON.stringify(replOut));
  assert.ok(replOut.includes("123"), `Expected '123' in REPL output, got: ${replOut}`);

  // 8. Install package via mip (mock)
  const mipLines = [];
  bridge.on("mipOutput", (line) => mipLines.push(line));
  const mipRes = await bridge.mipInstall("umqtt.simple");
  console.log("[8b] mip/install:", mipRes, "output:", mipLines);
  assert.equal(mipRes.ok, true);
  assert.equal(mipRes.target, "/lib");
  assert.ok(mipLines.length > 0, "Expected mipOutput progress lines");
  const libEntries = await bridge.listDir("/lib");
  assert.ok(
    libEntries.some((e) => e.name === "umqtt_simple.py"),
    `Expected umqtt_simple.py in /lib, got: ${libEntries.map((e) => e.name).join(", ")}`
  );

  // 8c. Custom target, index, and mpy flags pass through dispatch_request
  mipLines.length = 0;
  const mipCustomRes = await bridge.mipInstall("pkg_custom@1.0.0", {
    target: "/custom_lib",
    index: "https://example.invalid/mip",
    mpy: false,
  });
  console.log("[8c] mip/install (custom options):", mipCustomRes, "output:", mipLines);
  assert.equal(mipCustomRes.ok, true);
  assert.equal(mipCustomRes.package, "pkg_custom@1.0.0");
  assert.equal(mipCustomRes.target, "/custom_lib");
  assert.ok(
    mipLines.some((l) => l.includes("/custom_lib (mock)")),
    `Expected mock mip output for /custom_lib, got: ${JSON.stringify(mipLines)}`
  );
  const customLibEntries = await bridge.listDir("/custom_lib");
  assert.ok(
    customLibEntries.some((e) => e.name === "pkg_custom.py"),
    `Expected pkg_custom.py in /custom_lib, got: ${customLibEntries.map((e) => e.name).join(", ")}`
  );
  await bridge.removeFile("/custom_lib");

  // 9. Bidirectional incremental sync (Repository <-> On Board)
  const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "esp-sync-test-"));
  try {
    fs.writeFileSync(path.join(tmpProject, "app.py"), "print('sync v1')\n", "utf-8");
    fs.mkdirSync(path.join(tmpProject, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmpProject, "pkg", "util.py"), "VAL = 1\n", "utf-8");
    fs.writeFileSync(path.join(tmpProject, "secret.tmp"), "ignore me\n", "utf-8");
    fs.writeFileSync(
      path.join(tmpProject, ".mpyignore"),
      "# Ignore temporary files\n*.tmp\n",
      "utf-8"
    );

    const up1 = await syncProjectToBoard(bridge, tmpProject);
    console.log("[9a] syncProjectToBoard (1st pass):", up1);
    assert.equal(up1.transferred, 2);
    assert.equal(up1.skipped, 0);

    // Second pass with no changes -> 0 uploaded, 2 skipped via SHA-256
    const up2 = await syncProjectToBoard(bridge, tmpProject);
    console.log("[9b] syncProjectToBoard (2nd pass, unchanged):", up2);
    assert.equal(up2.transferred, 0);
    assert.equal(up2.skipped, 2);

    // Ignored file must not exist on board
    const ignoredHash = await bridge.hashFile("/secret.tmp");
    assert.equal(ignoredHash.exists, false);

    // Verify '?' glob matching and default ignores for build/cache dirs
    assert.equal(shouldIgnorePath("test1.py", ["test?.py"]), true);
    assert.equal(shouldIgnorePath("test12.py", ["test?.py"]), false);
    const tmpEmpty = fs.mkdtempSync(path.join(os.tmpdir(), "esp-empty-ignore-"));
    try {
      const defaults = loadIgnorePatterns(tmpEmpty);
      assert.equal(shouldIgnorePath("dist/out.js", defaults), true);
      assert.equal(shouldIgnorePath(".pytest_cache/x", defaults), true);
      assert.equal(shouldIgnorePath(".mypy_cache/y", defaults), true);
    } finally {
      fs.rmSync(tmpEmpty, { recursive: true, force: true });
    }

    // Download board -> fresh local folder
    const tmpDownload = fs.mkdtempSync(path.join(os.tmpdir(), "esp-download-test-"));
    try {
      const dl1 = await syncBoardToProject(bridge, tmpDownload);
      console.log("[9c] syncBoardToProject (1st pass):", dl1);
      assert.ok(dl1.transferred >= 3);
      assert.equal(fs.readFileSync(path.join(tmpDownload, "app.py"), "utf-8"), "print('sync v1')\n");
      assert.equal(fs.readFileSync(path.join(tmpDownload, "pkg", "util.py"), "utf-8"), "VAL = 1\n");

      const dl2 = await syncBoardToProject(bridge, tmpDownload);
      console.log("[9d] syncBoardToProject (2nd pass, unchanged):", dl2);
      assert.equal(dl2.transferred, 0);
      assert.equal(dl2.skipped, dl1.transferred);
    } finally {
      fs.rmSync(tmpDownload, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpProject, { recursive: true, force: true });
  }

  // 10. Background jobs, softResetBeforeRun, interrupt vs softReset, and busy/idle states
  states.length = 0;
  const keepGlobalsRes = await bridge.execCode("x_bg = 123\nprint('KEEP_OK')", 0, false);
  assert.equal(keepGlobalsRes.stdout.trim(), "KEEP_OK");
  assert.ok(states.includes("busy") && states.includes("idle"), `Expected busy/idle transitions, got: ${states}`);
  replChunks.length = 0;
  bridge.writeRepl("x_bg\r");
  await waitFor(() => replChunks.join("").includes("123"));
  assert.ok(
    replChunks.join("").includes("123"),
    `Expected x_bg=123 in REPL after softReset=false, got: ${JSON.stringify(replChunks.join(""))}`
  );

  // softReset=true clears globals
  const resetGlobalsRes = await bridge.execCode("print('has_x:', 'x_bg' in globals())", 0, true);
  assert.equal(resetGlobalsRes.stdout.trim(), "has_x: False");

  // Background print continues arriving via replData after execCode finishes
  replChunks.length = 0;
  await bridge.execCode("_mock_bg_print(0.08, '[BG_BRIDGE] tick\\r\\n')", 0, true);
  await waitFor(() => replChunks.join("").includes("[BG_BRIDGE] tick"));
  assert.ok(
    replChunks.join("").includes("[BG_BRIDGE] tick"),
    `Expected async replData after execCode finished, got: ${JSON.stringify(replChunks.join(""))}`
  );

  // Ctrl+C interrupt() does NOT cancel background timers
  replChunks.length = 0;
  await bridge.execCode("_mock_bg_print(0.12, '[BG_ALIVE]\\r\\n')", 0, true);
  await bridge.interrupt();
  await waitFor(() => replChunks.join("").includes("[BG_ALIVE]"));
  assert.ok(
    replChunks.join("").includes("[BG_ALIVE]"),
    `Expected background timer to survive interrupt(), got: ${JSON.stringify(replChunks.join(""))}`
  );

  // execCode(..., softReset=true) cancels leftover background timers
  replChunks.length = 0;
  await bridge.execCode("_mock_bg_print(0.18, '[BG_KILLED_EXEC]\\r\\n')", 0, true);
  await bridge.execCode("print('AFTER_RESET')", 0, true);
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(
    !replChunks.join("").includes("[BG_KILLED_EXEC]"),
    `Expected softReset=true execCode to cancel leftover bg timer, got: ${JSON.stringify(replChunks.join(""))}`
  );

  // softReset(true) cancels leftover background timers
  replChunks.length = 0;
  await bridge.execCode("_mock_bg_print(0.18, '[BG_KILLED_SR]\\r\\n')", 0, true);
  await bridge.softReset(true);
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(
    !replChunks.join("").includes("[BG_KILLED_SR]"),
    `Expected softReset(true) to cancel leftover bg timer, got: ${JSON.stringify(replChunks.join(""))}`
  );
  console.log("[10] Background jobs, softResetBeforeRun, interrupt vs softReset & busy/idle OK");

  // 11. Python sidecar helper unit checks (strip_friendly_repl_banner & is_uart_interference_error)
  const venvPython = getVenvPythonPath(path.join(rootDir, ".venv"));
  const pyExe = fs.existsSync(venvPython) ? venvPython : defaultPy;
  const pyCheck = spawnSync(
    pyExe,
    [
      "-c",
      [
        "import importlib.util, sys",
        "spec = importlib.util.spec_from_file_location('bridge_mod', sys.argv[1])",
        "m = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(m)",
        "assert m.strip_friendly_repl_banner('\\r\\nMicroPython v1.24.0 on 2025-01-01; ESP32\\r\\nType \"help()\" for more information.\\r\\n>>> ') == ''",
        "assert m.strip_friendly_repl_banner('>\\r\\nMicroPython v1.24.0 on 2025-01-01; ESP32\\r\\nType \"help()\" for more information.\\r\\n>>> ') == ''",
        "assert m.strip_friendly_repl_banner('>>> ') == ''",
        "before_after = m.strip_friendly_repl_banner('[IRQ] A\\r\\nMicroPython v1.24.0 on 2025-01-01; ESP32\\r\\nType \"help()\" for more information.\\r\\n>>> [IRQ] B\\r\\n')",
        "assert '[IRQ] A' in before_after and '[IRQ] B' in before_after, repr(before_after)",
        "assert m.is_uart_interference_error(RuntimeError('could not enter raw repl')) is True",
        "assert m.is_uart_interference_error(SyntaxError('invalid syntax'), detect_eval_interference=True) is True",
        "assert m.is_uart_interference_error(SyntaxError('invalid syntax'), detect_eval_interference=False) is False",
        "if m.TransportError is not None: assert m.is_uart_interference_error(m.TransportError('boom')) is True",
        "if m.TransportExecError is not None: assert m.is_uart_interference_error(m.TransportExecError(1, 'err')) is False",
        "assert m.is_uart_interference_error(m.SerialException('port gone')) is False",
        "import threading",
        "class DummySerial:",
        "    is_open = True",
        "    in_waiting = 0",
        "    def __init__(self):",
        "        self.writes = []",
        "        self.cancelled = []",
        "    def write(self, d): self.writes.append(d)",
        "    def flush(self): pass",
        "    def read(self, n): return b''",
        "    def cancel_read(self): self.cancelled.append('read')",
        "    def cancel_write(self): self.cancelled.append('write')",
        "class DummyTransport:",
        "    def __init__(self):",
        "        self.serial = DummySerial()",
        "        self.use_raw_paste = True",
        "        self.in_raw_repl = False",
        "        self.attempts = 0",
        "        self.entered = []",
        "        self.exited = 0",
        "        self.closed = False",
        "    def enter_raw_repl(self, soft_reset=False, timeout_overall=10):",
        "        self.entered.append(soft_reset)",
        "        self.in_raw_repl = True",
        "    def exit_raw_repl(self):",
        "        self.exited += 1",
        "        self.in_raw_repl = False",
        "    def close(self): self.closed = True",
        "    def read_until(self, min_num_bytes, ending, timeout=None, timeout_overall=None):",
        "        if ending == b'OK': raise m.SerialException('USB-CDC dropped on reset')",
        "        return b'>>> '",
        "    def exec_raw_no_follow(self, code):",
        "        self.attempts += 1",
        "        if self.attempts == 1:",
        "            self.use_raw_paste = False",
        "            raise RuntimeError(\"could not exec command (response: b'ra')\")",
        "s = object.__new__(m.RealSerialSession)",
        "s.port = 'COM3'; s.baudrate = 115200; s._on_repl_data = None; s._on_mount_state = None; s._mounted_path = None; s._mounted_unsafe_links = False; s._pending_repl_leftover = ''; s._closed = False",
        "s._write_lock = threading.Lock(); s.transport = DummyTransport()",
        "s._exec_raw_no_follow_robust('print(1)')",
        "assert s.transport.attempts == 2, s.transport.attempts",
        "assert s.transport.use_raw_paste is True, 'use_raw_paste should be restored'",
        "assert s.transport.entered == [False], s.transport.entered",
        "s.transport.serial.writes.clear()",
        "try:",
        "    def _fail_non_paste(): raise RuntimeError(\"could not exec command (response: b'ra')\")",
        "    s._in_raw_repl(_fail_non_paste)",
        "except m.UartInterferenceError:",
        "    pass",
        "assert all(b'\\x04' not in w for w in s.transport.serial.writes), s.transport.serial.writes",
        "s.transport.serial.writes.clear()",
        "try:",
        "    def _fail_paste(): raise RuntimeError('unexpected read during raw paste')",
        "    s._in_raw_repl(_fail_paste)",
        "except m.UartInterferenceError:",
        "    pass",
        "assert any(b'\\x04' in w for w in s.transport.serial.writes), s.transport.serial.writes",
        "# hard_reset() must write machine.reset() directly (no exec_raw_no_follow / exit_raw_repl) and survive USB-CDC drop",
        "prev_attempts = s.transport.attempts",
        "prev_exited = s.transport.exited",
        "s.transport.serial.writes.clear()",
        "s.hard_reset()",
        "assert s.transport.attempts == prev_attempts, 'hard_reset must not call exec_raw_no_follow'",
        "assert s.transport.exited == prev_exited, 'hard_reset must not call exit_raw_repl'",
        "assert b'import machine; machine.reset()\\x04' in s.transport.serial.writes, s.transport.serial.writes",
        "assert s.transport.in_raw_repl is False",
        "# close() must cancel pending I/O and close transport",
        "s.close()",
        "assert s.transport.serial.cancelled == ['read', 'write'], s.transport.serial.cancelled",
        "assert s.transport.closed is True",
        "# _close_session_bounded() must return quickly even when close() hangs",
        "import time",
        "class FastSess:",
        "    def close(self): pass",
        "class HungSess:",
        "    def close(self): time.sleep(0.5)",
        "assert m._close_session_bounded(FastSess(), timeout=0.2) is True",
        "t0 = time.monotonic()",
        "assert m._close_session_bounded(HungSess(), timeout=0.08) is False",
        "assert time.monotonic() - t0 < 0.35",
        "print('PY_HELPERS_OK')",
      ].join("\n"),
      bridgePath,
    ],
    { encoding: "utf-8" }
  );
  assert.equal(pyCheck.status, 0, `Python helper check failed: ${pyCheck.stderr || pyCheck.stdout}`);
  assert.ok(
    (pyCheck.stdout + pyCheck.stderr).includes("PY_HELPERS_OK"),
    `Expected PY_HELPERS_OK in output, got stdout=${pyCheck.stdout} stderr=${pyCheck.stderr}`
  );
  console.log("[11] Python sidecar banner-strip & UART-interference helpers OK");

  // 11b. PlotterParser unit checks
  assert.deepEqual(parsePlotLine("temp:23.5 hum:48.2"), { temp: 23.5, hum: 48.2 });
  assert.deepEqual(parsePlotLine("temp: 23.5, hum: 48.2"), { temp: 23.5, hum: 48.2 });
  assert.deepEqual(parsePlotLine("ax=0.12 ay=-0.98"), { ax: 0.12, ay: -0.98 });
  assert.deepEqual(parsePlotLine(">adc:1420"), { adc: 1420 });
  assert.deepEqual(parsePlotLine(">adc:1700000:1420"), { adc: 1420 });
  assert.deepEqual(parsePlotLine("10, 20, 30"), { ch1: 10, ch2: 20, ch3: 30 });
  assert.deepEqual(parsePlotLine("(1.5, -2.5)"), { ch1: 1.5, ch2: -2.5 });
  assert.deepEqual(parsePlotLine("[100, 200]"), { ch1: 100, ch2: 200 });
  assert.deepEqual(parsePlotLine("1.2e-3\t-4.5"), { ch1: 0.0012, ch2: -4.5 });
  assert.deepEqual(parsePlotLine("\x1b[32m>>> temp: 21.0\x1b[0m\r"), { temp: 21 });
  assert.equal(parsePlotLine("RAM free: 8309296 / 8321536 bytes"), null);
  assert.equal(parsePlotLine("Connecting to Wi-Fi..."), null);
  assert.equal(parsePlotLine("Traceback (most recent call last):"), null);
  assert.equal(parsePlotLine("TICK 1"), null);

  const streamParser = new PlotterStreamParser();
  assert.equal(streamParser.feed("sin: 0.5 cos: -0.").length, 0);
  const flushed = streamParser.feed("866\r\nnoise line\r\n12, 34\n", 1000);
  assert.equal(flushed.length, 2);
  assert.deepEqual(flushed[0].values, { sin: 0.5, cos: -0.866 });
  assert.deepEqual(flushed[1].values, { ch1: 12, ch2: 34 });
  const csv = samplesToCsv(flushed, ["sin", "cos", "ch1", "ch2"]);
  assert.ok(csv.startsWith("timestamp_ms,sin,cos,ch1,ch2\n"));
  assert.ok(csv.includes("1000,0.5,-0.866,,\n"));
  assert.ok(csv.includes("1000,,,12,34\n"));
  console.log("[11b] PlotterParser formats, chunking, log rejection & CSV OK");

  // 11c. FirmwareFlasher unit checks (HTML release parsing, esptool parsing/args, mock UF2 drive)
  const s3Board = FIRMWARE_BOARDS.find((b) => b.id === "ESP32_GENERIC_S3");
  const picoBoard = FIRMWARE_BOARDS.find((b) => b.id === "RPI_PICO");
  const esp32Board = FIRMWARE_BOARDS.find((b) => b.id === "ESP32_GENERIC");
  const sampleHtml = `
    <a href="/resources/firmware/ESP32_GENERIC_S3-20260824-v1.29.0.uf2">uf2</a>
    <a href="/resources/firmware/ESP32_GENERIC_S3-SPIRAM_OCT-20260824-v1.29.0.bin">spiram</a>
    <a href="/resources/firmware/ESP32_GENERIC_S3-20260901-v1.30.0-preview.1.bin">preview</a>
    <a href="/resources/firmware/ESP32_GENERIC_S3-20260824-v1.29.0.bin">base</a>
    <a href="/resources/firmware/ESP32_GENERIC_S3-20260406-v1.28.0.bin">old</a>
    <a href="/resources/firmware/RPI_PICO-20260824-v1.29.0.uf2">pico</a>
  `;
  const s3Releases = parseMicroPythonDownloadHtml(sampleHtml, s3Board);
  assert.equal(s3Releases.length, 3, "Preview & .uf2 must be excluded for ESP32_GENERIC_S3");
  assert.equal(s3Releases[0].filename, "ESP32_GENERIC_S3-20260824-v1.29.0.bin");
  assert.equal(s3Releases[1].filename, "ESP32_GENERIC_S3-20260406-v1.28.0.bin");
  assert.equal(s3Releases[2].variant, "SPIRAM_OCT");
  const picoReleases = parseMicroPythonDownloadHtml(sampleHtml, picoBoard);
  assert.equal(picoReleases.length, 1);
  assert.equal(picoReleases[0].filename, "RPI_PICO-20260824-v1.29.0.uf2");

  assert.equal(parseEsptoolChipOutput("Detecting chip type... ESP32-S3")?.chip, "esp32s3");
  assert.equal(parseEsptoolChipOutput("Chip is ESP32-C3 (QFN32)")?.chip, "esp32c3");
  assert.equal(parseEsptoolChipOutput("Detecting chip type... ESP32-C6")?.chip, "esp32c6");
  assert.equal(parseEsptoolChipOutput("Detecting chip type... ESP32-S2")?.chip, "esp32s2");
  assert.equal(parseEsptoolChipOutput("Detecting chip type... ESP32")?.chip, "esp32");
  assert.equal(parseEsptoolChipOutput("Detecting chip type... ESP8266")?.chip, "esp8266");
  assert.equal(parseEsptoolProgress("Writing at 0x00010000... (42 %)"), 42);
  assert.deepEqual(buildEsptoolEraseArgs("COM3", "esp32s3"), [
    "-m",
    "esptool",
    "--chip",
    "esp32s3",
    "--port",
    "COM3",
    "erase_flash",
  ]);
  assert.deepEqual(buildEsptoolWriteArgs("COM3", esp32Board.esptoolChip, esp32Board.flashOffset, "fw.bin"), [
    "-m",
    "esptool",
    "--chip",
    "esp32",
    "--port",
    "COM3",
    "--baud",
    "460800",
    "write_flash",
    "-z",
    "0x1000",
    "fw.bin",
  ]);

  const tmpUf2Root = fs.mkdtempSync(path.join(os.tmpdir(), "esp-uf2-test-"));
  const nonUf2Dir = fs.mkdtempSync(path.join(os.tmpdir(), "esp-non-uf2-"));
  try {
    fs.writeFileSync(
      path.join(tmpUf2Root, "INFO_UF2.TXT"),
      "UF2 Bootloader v3.0\nModel: Raspberry Pi Pico\nBoard-ID: RPI-RP2\n",
      "utf-8"
    );
    const fakeUf2 = path.join(nonUf2Dir, "RPI_PICO-v1.29.0.uf2");
    fs.writeFileSync(fakeUf2, "UF2DATA", "utf-8");

    const drives = detectUf2Drives([tmpUf2Root, nonUf2Dir]);
    assert.equal(drives.length, 1);
    assert.equal(drives[0].boardHint, "RPI_PICO");
    const copiedPath = flashUf2ToDrive(fakeUf2, tmpUf2Root);
    assert.equal(fs.readFileSync(copiedPath, "utf-8"), "UF2DATA");
    assert.throws(() => flashUf2ToDrive(fakeUf2, nonUf2Dir), /missing INFO_UF2\.TXT/);
  } finally {
    fs.rmSync(tmpUf2Root, { recursive: true, force: true });
    fs.rmSync(nonUf2Dir, { recursive: true, force: true });
  }
  console.log("[11c] FirmwareFlasher HTML parser, esptool args/chips & UF2 safety OK");

  // 11d. Mount Workspace Live (/remote) on MockTransport + resolveMountedSubdirPath
  assert.equal(resolveMountedSubdirPath(path.join("C:", "ws", "main.py"), path.join("C:", "ws")), undefined);
  const subDirTestRoot = path.join(os.tmpdir(), "esp-subdir-root");
  assert.equal(
    resolveMountedSubdirPath(path.join(subDirTestRoot, "examples", "ble", "main.py"), subDirTestRoot),
    "/remote/examples/ble"
  );
  assert.equal(
    resolveMountedSubdirPath(path.join(os.tmpdir(), "outside.py"), subDirTestRoot),
    undefined
  );

  const tmpMountWs = fs.mkdtempSync(path.join(os.tmpdir(), "esp-mount-test-"));
  try {
    fs.writeFileSync(
      path.join(tmpMountWs, "ble_advertising.py"),
      "ADV_NAME = 'MPY_BLE_V1'\ndef payload():\n    return 'ADV:' + ADV_NAME\n",
      "utf-8"
    );
    fs.mkdirSync(path.join(tmpMountWs, "nested"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpMountWs, "nested", "helper.py"),
      "def greet():\n    return 'NESTED_OK'\n",
      "utf-8"
    );

    const mountEvents = [];
    const onMountEv = (ev) => mountEvents.push(ev);
    bridge.on("mountState", onMountEv);

    // Before mount: importing local sibling module fails
    const beforeMountExec = await bridge.execCode("import ble_advertising\nprint(ble_advertising.payload())", 0, true);
    assert.ok(
      beforeMountExec.stderr.includes("No module named 'ble_advertising'"),
      `Expected ImportError before mount, got: ${beforeMountExec.stderr}`
    );

    // Mount workspace
    const mountedState = await bridge.mountWorkspace(tmpMountWs);
    assert.equal(mountedState.mounted, true);
    assert.equal(mountedState.mountPoint, "/remote");
    assert.equal(bridge.mountState.mounted, true);
    assert.ok(mountEvents.some((e) => e.mounted === true), "Expected mountState event");

    // After mount: sibling import works without copying to board flash
    const afterMountExec = await bridge.execCode("import ble_advertising\nprint(ble_advertising.payload())", 0, true);
    assert.equal(afterMountExec.stderr, "");
    assert.equal(afterMountExec.stdout.trim(), "ADV:MPY_BLE_V1");

    const boardRootAfterMount = await bridge.listDir("/");
    assert.ok(
      !boardRootAfterMount.some((e) => e.name === "ble_advertising.py" || e.name === "remote"),
      "Mounted module must NOT be copied to board flash"
    );

    // Live edit on disk + softReset=true automatically reloads mounted module
    fs.writeFileSync(
      path.join(tmpMountWs, "ble_advertising.py"),
      "ADV_NAME = 'MPY_BLE_V2'\ndef payload():\n    return 'ADV:' + ADV_NAME\n",
      "utf-8"
    );
    const liveReloadExec = await bridge.execCode("import ble_advertising\nprint(ble_advertising.payload())", 0, true);
    assert.equal(liveReloadExec.stderr, "");
    assert.equal(liveReloadExec.stdout.trim(), "ADV:MPY_BLE_V2");

    // Nested subdirectory sysPathPrepend
    const nestedExec = await bridge.execCode("import helper\nprint(helper.greet())", 0, true, "/remote/nested");
    assert.equal(nestedExec.stderr, "");
    assert.equal(nestedExec.stdout.trim(), "NESTED_OK");

    // Flash safety guard: cannot write/delete /remote via flash FS ops
    await assert.rejects(() => bridge.removeFile("/remote"), /Cannot modify mounted local workspace/i);
    await assert.rejects(
      () => bridge.writeFile("/remote/should_fail.py", Buffer.from("x = 1\n", "utf-8")),
      /Cannot modify mounted local workspace/i
    );

    // Unmount restores normal behavior
    const unmountedState = await bridge.unmountWorkspace();
    assert.equal(unmountedState.mounted, false);
    assert.equal(bridge.mountState.mounted, false);
    const afterUmountExec = await bridge.execCode("import ble_advertising", 0, true);
    assert.ok(afterUmountExec.stderr.includes("No module named 'ble_advertising'"));

    bridge.off("mountState", onMountEv);
    console.log("[11d] Mount Workspace Live (/remote), live reload, sysPathPrepend & flash guard OK");
  } finally {
    fs.rmSync(tmpMountWs, { recursive: true, force: true });
  }

  // 11e. Smart mount hint detection (ImportError + ENOENT, zero false positives)
  const tmpHintWs = fs.mkdtempSync(path.join(os.tmpdir(), "esp-hint-test-"));
  try {
    fs.writeFileSync(path.join(tmpHintWs, "ble_advertising.py"), "X = 1\n", "utf-8");
    fs.mkdirSync(path.join(tmpHintWs, "mypkg"), { recursive: true });
    fs.writeFileSync(path.join(tmpHintWs, "mypkg", "__init__.py"), "Y = 2\n", "utf-8");
    fs.writeFileSync(path.join(tmpHintWs, "config.json"), '{"ok":true}\n', "utf-8");
    const appPath = path.join(tmpHintWs, "main.py");

    // 1) Local module exists & unmounted -> hint returned with clear one-sentence reason
    const hImport = detectLocalMountHint({
      stderr: "Traceback (most recent call last):\n  File \"<stdin>\", line 1, in <module>\nImportError: no module named 'ble_advertising'\n",
      code: "import ble_advertising\n",
      localFilePath: appPath,
      workspaceRoots: [tmpHintWs],
      isMounted: false,
    });
    assert.ok(hImport, "Expected ImportError mount hint for existing local module");
    assert.equal(hImport.kind, "import");
    assert.equal(hImport.missingName, "ble_advertising");
    assert.equal(hImport.targetDir, path.resolve(tmpHintWs));
    assert.ok(hImport.message.includes("/remote") && hImport.message.includes("ble_advertising"));

    // 2) Missing external lib / typo -> null (no false positive!)
    const hTypo = detectLocalMountHint({
      stderr: "ImportError: no module named 'umqtt'\n",
      code: "import umqtt\n",
      localFilePath: appPath,
      workspaceRoots: [tmpHintWs],
      isMounted: false,
    });
    assert.equal(hTypo, null, "Must NOT suggest mounting for missing external module 'umqtt'");

    // 3) Already mounted -> null
    const hMounted = detectLocalMountHint({
      stderr: "ImportError: no module named 'ble_advertising'\n",
      code: "import ble_advertising\n",
      localFilePath: appPath,
      workspaceRoots: [tmpHintWs],
      isMounted: true,
    });
    assert.equal(hMounted, null, "Must NOT suggest mounting when already mounted");

    // 4) Package directory <pkg>/__init__.py -> hint returned
    const hPkg = detectLocalMountHint({
      stderr: "ModuleNotFoundError: No module named 'mypkg'\n",
      code: "import mypkg\n",
      localFilePath: appPath,
      workspaceRoots: [tmpHintWs],
      isMounted: false,
    });
    assert.ok(hPkg && hPkg.kind === "import" && hPkg.missingName === "mypkg");

    // 5) OSError ENOENT for existing local file -> hint returned
    const hEnoent = detectLocalMountHint({
      stderr: "Traceback (most recent call last):\n  File \"<stdin>\", line 2, in <module>\nOSError: [Errno 2] ENOENT\n",
      code: "import json\nf = open('config.json')\n",
      localFilePath: appPath,
      workspaceRoots: [tmpHintWs],
      isMounted: false,
    });
    assert.ok(hEnoent, "Expected ENOENT mount hint for existing config.json");
    assert.equal(hEnoent.kind, "enoent");
    assert.equal(hEnoent.missingName, "config.json");

    // 6) OSError ENOENT for nonexistent/typo filename -> null (no false positive!)
    const hEnoentTypo = detectLocalMountHint({
      stderr: "Traceback (most recent call last):\n  File \"<stdin>\", line 1, in <module>\nOSError: [Errno 2] ENOENT\n",
      code: "f = open('nonexistent_typo.json')\n",
      localFilePath: appPath,
      workspaceRoots: [tmpHintWs],
      isMounted: false,
    });
    assert.equal(hEnoentTypo, null, "Must NOT suggest mounting when literal file does not exist locally");

    // 7) OSError ENOENT for explicit absolute board flash path -> null
    const hEnoentAbs = detectLocalMountHint({
      stderr: "Traceback (most recent call last):\n  File \"<stdin>\", line 1, in <module>\nOSError: [Errno 2] ENOENT\n",
      code: "f = open('/flash_only.txt')\n",
      localFilePath: appPath,
      workspaceRoots: [tmpHintWs],
      isMounted: false,
    });
    assert.equal(hEnoentAbs, null, "Must NOT suggest mounting for explicit absolute '/' flash path");

    // 8) OSError ENOENT for dynamic open(cfg_path) when project has files -> generic enoent hint
    const hEnoentDynamic = detectLocalMountHint({
      stderr: "Traceback (most recent call last):\n  File \"<stdin>\", line 2, in <module>\nOSError: [Errno 2] ENOENT\n",
      code: "cfg_path = 'config.json'\nf = open(cfg_path)\n",
      localFilePath: appPath,
      workspaceRoots: [tmpHintWs],
      isMounted: false,
    });
    assert.ok(hEnoentDynamic && hEnoentDynamic.kind === "enoent" && hEnoentDynamic.missingName === null);
    console.log("[11e] Smart MountHintHelper (ImportError + ENOENT, zero false positives) OK");
  } finally {
    fs.rmSync(tmpHintWs, { recursive: true, force: true });
  }

  // 11f. Out-of-band ports/list must not block behind a running script in worker_loop
  const bgExec = bridge.execCode("import time\ntime.sleep(5)");
  await new Promise((r) => setTimeout(r, 120));
  const tPortsDuringExec = performance.now();
  const portsWhileBusy = await bridge.listPorts(true);
  const portsBusyMs = performance.now() - tPortsDuringExec;
  assert.ok(portsBusyMs < 1500, `Expected out-of-band ports/list < 1500ms, got ${portsBusyMs}ms`);
  assert.ok(portsWhileBusy.some((p) => p.port === "mock://esp32-mvp"));
  await bridge.interrupt();
  await bgExec;
  console.log(`[11f] Out-of-band ports/list while execCode running OK (${portsBusyMs.toFixed(1)} ms)`);

  // 12. Delete temp file and disconnect
  await bridge.removeFile("/test_mvp.py");
  await bridge.disconnect();
  console.log("[12] fs/rm + device/disconnect OK. State transitions:", states);

  bridge.dispose();

  // 13. Resilient disconnect(): force-restart wedged sidecar on disconnect RPC timeout
  const tmpStubDir = fs.mkdtempSync(path.join(os.tmpdir(), "esp-stuck-bridge-"));
  const markerPath = path.join(tmpStubDir, "first-launch.marker");
  const stubScriptPath = path.join(tmpStubDir, "stuck_stub.py");
  fs.writeFileSync(
    stubScriptPath,
    [
      "import json, os, sys",
      `MARKER = ${JSON.stringify(markerPath)}`,
      "is_first = not os.path.exists(MARKER)",
      "if is_first:",
      "    with open(MARKER, 'w', encoding='utf-8') as f:",
      "        f.write('1')",
      "def send(obj):",
      "    sys.stdout.write(json.dumps(obj) + '\\n')",
      "    sys.stdout.flush()",
      "for line in sys.stdin:",
      "    line = line.strip()",
      "    if not line: continue",
      "    msg = json.loads(line)",
      "    rid = msg.get('id')",
      "    method = msg.get('method')",
      "    if method == 'device/connect':",
      "        port = msg.get('params', {}).get('port', 'COM3')",
      "        send({'jsonrpc': '2.0', 'method': 'device/state', 'params': {'state': 'idle', 'port': port}})",
      "        send({'jsonrpc': '2.0', 'id': rid, 'result': {'connected': True, 'port': port}})",
      "    elif method == 'device/disconnect':",
      "        if not is_first:",
      "            send({'jsonrpc': '2.0', 'method': 'device/state', 'params': {'state': 'offline', 'port': None}})",
      "            send({'jsonrpc': '2.0', 'id': rid, 'result': {'disconnected': True}})",
      "    elif method == 'ports/list':",
      "        if not is_first:",
      "            send({'jsonrpc': '2.0', 'id': rid, 'result': {'ports': [{'port': 'mock://recovered', 'description': 'Recovered', 'hwid': '', 'manufacturer': '', 'isMock': True}]}})",
    ].join("\n") + "\n",
    "utf-8"
  );
  const stuckBridge = new MpremoteBridge(pyExe, stubScriptPath);
  const stuckStates = [];
  stuckBridge.on("deviceState", (ev) => stuckStates.push(ev.state));
  try {
    await stuckBridge.connect("COM3", 115200);
    assert.equal(stuckBridge.currentPort, "COM3");
    assert.equal(stuckBridge.connectionState, "idle");
    await stuckBridge.disconnect(300);
    assert.equal(stuckBridge.currentPort, null);
    assert.equal(stuckBridge.connectionState, "offline");
    assert.ok(stuckStates.includes("offline"), `Expected offline deviceState event, got ${JSON.stringify(stuckStates)}`);
    const recoveredPorts = await stuckBridge.listPorts(true);
    assert.ok(
      recoveredPorts.some((p) => p.port === "mock://recovered"),
      `Expected fresh sidecar after force-restart, got ${JSON.stringify(recoveredPorts)}`
    );
    console.log("[13] Force-restart recovery on hung device/disconnect OK");
  } finally {
    stuckBridge.dispose();
    fs.rmSync(tmpStubDir, { recursive: true, force: true });
  }

  console.log("\nALL MVP BRIDGE TESTS PASSED.");
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
