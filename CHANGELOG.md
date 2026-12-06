# Changelog

## 0.1.3

- Fixed Windows `ClearCommError failed (PermissionError(13, ..., 5))` serial port crashes and race conditions across all MicroPython boards (USB-CDC and USB-UART):
  - Synchronized out-of-band `device/interrupt` writes with `port_lock` when no script is running, and removed the redundant pre-run `bridge.interrupt()` call in `stopRunningTaskIfAny()`.
  - Added serialized `_safe_write()` with resilient `flush()` handling in `RealSerialSession` to prevent Windows `FlushFileBuffers` / `ClearCommError` collisions.
  - Added centralized `handle_unexpected_disconnect()` in `BridgeState` so unexpected serial disconnects in `_repl_loop`, RPC dispatch, `repl/write`, or `device/interrupt` always close and clear the stale session handle cleanly.
  - Aborted raw REPL retry loops immediately on serial disconnect errors (`is_serial_disconnect_error()`) instead of retrying on a dead COM handle.
- Improved run failure UX in VS Code: serial disconnect errors now display a clear connection-lost message with **Reconnect** and **Driver Help** actions instead of a raw Win32 error string.

## 0.1.2

- Fixed `fs/read` RPC timeouts and hardened raw REPL entry (`_enter_raw_repl_robust`, 512-byte read chunks, 2s serial read timeout, 30s `fs/read` & `fs/write` RPC timeouts, and 5s stderr EOF timeout).
- Immediate `offline` state transition on `SerialException` (USB unplug) during any RPC or running script.
- Cache-first opening of board files while a script is running: cached files open instantly without interrupting execution; uncached files and folders are visually dimmed (`stops script`) and prompt for confirmation (`Stop & Open` / `Stop & Continue`) before stopping the script.
- Added consistent stop-running-script confirmations and command hints across board operations (Refresh, New File/Folder, Rename, Delete, Drag & Drop, Upload, Save, Soft/Hard Reset, `mip install`, Sync).

## 0.1.1

- `mpremote` is now pinned to the tested range (`mpremote>=1.29.0,<1.30.0`) instead of always installing the latest release. Existing environments with an out-of-range version are reinstalled on the next environment setup.
- The Output channel logs the active `mpremote` version on startup, and a notification is shown if it is outside the tested range (with options to install the tested version or ignore it for that version).

## 0.1.0 — Initial MVP Release

- Persistent Python `mpremote` JSON-RPC 2.0 sidecar over `stdio` (no native Node/Electron serialport bindings).
- Automatic isolated local Python `.venv` setup with standalone Python fallback via `uv`.
- Universal MicroPython stubs (`auto` mode): installs `micropython-stdlib-stubs` by default and auto-switches to the connected board's port stubs (`esp32`, `esp8266`, `rp2`, `stm32`, `samd`, `unix`) with automatic Pylance/Pyright configuration.
- Unified sidebar (`Project -> On Board / Repository` + `Devices`) with bidirectional Drag & Drop, New File/Folder, Rename, recursive Delete, and multi-root workspace support.
- Virtual `mpremote:///` FileSystemProvider: clean single-tab editing with direct `Ctrl+S` save to board.
- Native VS Code `Pseudoterminal` (`MicroPython Terminal`) with live streaming `print()`, interactive `input()`, and instant `Ctrl+C` / red stop button / amber `skip-forward` script switching.
- Built-in `mip` package installer (`MicroPython: Install Package (mip)`), Soft Reset, Hard Reset (`machine.reset()`), and USB-UART driver troubleshooting helper.
