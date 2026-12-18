# Changelog

## 0.4.1

- **Guard `.vscode/settings.json` & Python Extension Prompt in Ordinary Python Repos (`src/env/IntelliSenseConfigurator.ts`, `src/env/EnvController.ts`, `src/extension.ts`, `src/commands/projectCommands.ts`, `src/commands/envCommands.ts`):**
  - Stopped `startBridgeAndCheckDevices()` from auto-modifying `.vscode/settings.json` on startup for arbitrary Python workspaces. Startup auto-configuration now runs only for recognized MicroPython folders (`.mpyignore`, `boot.py`, managed MPyFlow typings already in `.vscode/settings.json`, or a saved `workspaceState` marker).
  - Saved the workspace marker (`mpyflow.isMicroPythonWorkspace`) and applied IntelliSense (respecting `espMpremote.autoConfigureIntelliSense`) on explicit board connect (`syncStubsForConnectedPlatform`), `espMpremote.initProject`, `espMpremote.configureIntelliSense`, and `espMpremote.selectBoardStubs`. Multi-root startup only configures recognized MicroPython folders.
  - Guarded `checkPythonExtension()` so ordinary Python repositories are not prompted to install `ms-python.python` until the workspace is recognized or the user opens the MPyFlow view, connects a board, initializes a project, or invokes IntelliSense setup (prompted at most once per session).
- **Marketplace Positioning, SEO & README Repackaging (`package.json`, `README.md`):**
  - Restored the focused `v0.3.0` core-IDE `displayName` (`MPyFlow — MicroPython IDE (ESP32, Pico, STM32)`), rewrote `description` around zero-setup `mpremote`, live `/remote` mount, REPL + Serial Plotter, 1-click flasher, auto Pylance stubs, and built-in local MCP server, and rebalanced `keywords` (30 tags max) to add high-intent MicroPython/hardware terms while keeping core agent tags.
  - Restored the `v0.3.0` Hero (`media/recording.gif`), `Why MPyFlow?`, and comparison table flow in `README.md`, merged all `v0.4.0` IDE features (`/remote` mount, `Deploy as main.py`, interactive sync preview, inline `Auto-upload on Save` toggle), moved `media/ai-demo.gif` into **Built-in MCP Server (Optional)** with explicit **`100% local (127.0.0.1), zero cloud, zero API keys, optional`** framing, and fixed the Troubleshooting command title (`MPyFlow: USB Drivers & Cable Help`).
- **View Overflow MCP Actions & Legacy UI Cleanup (`package.json`, `src/env/EnvController.ts`):**
  - Added `espMpremote.configureMcp` and `espMpremote.showMcpStatus` to the `espMpremote.explorer` `view/title` overflow (`...`) menu without cluttering toolbar navigation icons.
  - Cleaned legacy `ESP:` / `ESP MicroPython` status/notification strings in `src/env/EnvController.ts` to `MPyFlow:` / `MPyFlow ready:`.
- **Tests (`scripts/test-env.mjs`, `scripts/test-user-flows.mjs`):**
  - Added unit tests for `isMicroPythonWorkspaceFolder()` and Flow 18 verifying startup leaves ordinary Python workspaces untouched, recognizes MicroPython folders, saves `workspaceState` markers on connect/init/configure, and guards `checkPythonExtension()`.

## 0.4.0

- **Live Workspace Mount (`/remote`) & Smart `ImportError`/`ENOENT` Hints (`python/bridge.py`, `src/execution/MountHintHelper.ts`):**
  - Added live local workspace mounting onto `/remote` via `mpremote mount` in `python/bridge.py`, `MpremoteBridge`, and `ExplorerTreeProvider` (`mounted /remote` green indicator), with automatic remount across soft resets and flash-write guards on `/remote`.
  - Added `espMpremote.autoMountOnConnect` and `espMpremote.autoMountOnRun`, plus smart **Mount Workspace & Re-run** and **Always Auto-Mount** prompts in `MountHintHelper` / `ExecutionController` when a local `Repository` script hits `ImportError` or `ENOENT`.
- **Built-in MCP Server Upgrades (16 Tools, Codex & Claude Code 1-Click DX, Security Hardening):**
  - Added 3 new MCP tools in `src/mcp/McpTools.ts`: `mpy_mount_workspace`, `mpy_unmount_workspace`, and `mpy_mip_install` (install missing MicroPython libraries over USB on `ImportError`).
  - Added OpenAI Codex (`~/.codex/config.toml`) zero-dependency surgical TOML upsert/remove and CLI one-liner copy (`claude mcp add` / `codex mcp add`) in `src/mcp/McpConfigWriter.ts` & `src/mcp/McpController.ts`, prioritized Claude Code, OpenAI Codex, VS Code Copilot, and Antigravity in QuickPick, and added agent restart guidance.
  - Strengthened MCP `initialize` instructions (`src/mcp/McpHttpServer.ts`) and tool descriptions to prevent shell `mpremote`/`pyserial` port conflicts, made `mpy_connect` idempotent (preserving `/remote` mount), and hardened HTTP/filesystem security (`Origin: null` `403`, `Content-Type: application/json` `415`, `MAX_MCP_SESSIONS = 100`, symlink/junction workspace escape guards).
- **1-Click Deploy as `main.py`, Interactive Sync Preview & Auto-Upload Toggle:**
  - Added `espMpremote.deployAsMain` across Repository, On Board, Explorer, and Editor context menus (`src/commands/fileCommands.ts`, `src/views/ExplorerTreeProvider.ts`) with **Deploy as main.py** and **Deploy & Soft Reset** options.
  - Added interactive sync preview (`planSyncProjectToBoard` / `planSyncBoardToProject` in `src/fs/ProjectSync.ts`) before uploading or downloading changed project files.
  - Added inline **Auto-Upload on Save** toggle on the **Repository** header (`src/fs/AutoUploadManager.ts`, `media/auto-upload-on.svg`) that safely skips while `/remote` is live-mounted.
- **AI-Ready Positioning, Dual Demo GIFs & Tests:**
  - Updated Marketplace `displayName`, `description`, `keywords` (`package.json`), and `README.md` with new `media/ai-demo.gif` (Hero) and updated `media/recording.gif` (Core IDE).
  - Excluded `.gemini/**` in `.vscodeignore`.
  - Expanded automated tests (`scripts/test-bridge.mjs`, `scripts/test-mcp.mjs`, and Flow 17 in `scripts/test-user-flows.mjs`).

## 0.3.0

- **Built-in Zero-Dependency MCP Server for AI Agents & LLMs (`src/mcp/`):**
  - Added an embedded Streamable HTTP MCP server (`src/mcp/McpHttpServer.ts`) bound strictly to `127.0.0.1:27182` (with `Host`/`Origin` validation, automatic ephemeral fallback port when another IDE window holds `27182`, and discovery file cleanup) plus a non-blocking stdio-to-HTTP proxy (`src/mcp/mcpStdioProxy.ts`) sharing the single persistent `MpremoteBridge` serial connection with zero COM-port locks and live output mirroring into `MPyFlow Terminal` and `Serial Plotter`.
  - Added 13 hardware MCP tools (`src/mcp/McpTools.ts`, `src/mcp/ReplOutputBuffer.ts`): `mpy_status`, `mpy_list_ports`, `mpy_connect`, `mpy_disconnect`, `mpy_run_code` (inline code, workspace file with path-traversal guard, or `board:/...` with timeout/Ctrl+C recovery, UART-interference retry, and 128 KB output cap), `mpy_read_repl` (ANSI-stripped tail buffer), `mpy_interrupt`, `mpy_reset` (`soft` / `hard` with USB-CDC note), `mpy_list_files`, `mpy_read_file`, `mpy_write_file`, `mpy_delete_file` (with `/` and non-recursive directory safety guards + local cache cleanup), and `mpy_sync_project`, with board-op serialization and UI ↔ MCP running-state coordination in `src/execution/ExecutionController.ts`.
  - Added native auto-registration for VS Code Copilot (`contributes.mcpServerDefinitionProviders` + proposed-API-guarded `vscode.lm.registerMcpServerDefinitionProvider`) and Cursor (`vscode.cursor.mcp.registerServer`), plus `MPyFlow: Configure MCP Server for AI Agents` (`espMpremote.configureMcp` — 1-click config upsert and removal via `src/mcp/McpConfigWriter.ts` for Cursor, Antigravity, Windsurf, VS Code, Claude Code, URL/stdio snippet copy, and fallback-port warning) and `MPyFlow: Show MCP Server Status & Endpoint URL` (`espMpremote.showMcpStatus`), along with settings `espMpremote.mcp.enabled` and `espMpremote.mcp.port`.
- **Marketplace Metadata, Clean Build & Tests:**
  - Updated `package.json` (`description`, `keywords`, `clean` script before `tsc -p ./`) and `README.md` for Claude Code, OpenAI Codex, GitHub Copilot, Gemini / Antigravity, Cursor, Windsurf, and Cline.
  - Added `scripts/test-mcp.mjs` (`npm run test:mcp`) and Flow 16 in `scripts/test-user-flows.mjs` (16 user-flow tests total).

## 0.2.0

- **Live Serial Plotter (`src/plotter/PlotterParser.ts`, `src/plotter/PlotterPanel.ts`):**
  - Added `MPyFlow: Open Serial Plotter` (`espMpremote.openPlotter`) and a header button in the MPyFlow explorer view to chart live numeric `print()` output on a HiDPI `<canvas>` **simultaneously alongside the REPL** without closing or locking the serial port.
  - Supports named pairs (`temp:23.5 hum:48.2`, `temp: 23.5, hum: 48.2`, `ax=0.12 ay=-0.98`), Teleplot (`>adc:1420`, `>adc:ts:val`), positional numbers (`10, 20, 30`), Python tuples/lists, and scientific notation while filtering out non-numeric logs, banners, and tracebacks.
  - Includes `40 ms` batched rendering, `5000`-sample ring buffer, **Pause / Resume**, **Clear**, **Window** (`50`–`1000` pts), **Auto Y / Lock Y**, **Auto-clear on run**, clickable channel legend (`min..max` + toggle), hover crosshair tooltip, **Copy Demo Script**, and **Export CSV**.
- **1-Click Firmware Flasher (`src/flasher/FirmwareFlasher.ts`, `src/commands/flashCommands.ts`):**
  - Added `MPyFlow: Flash MicroPython Firmware` (`espMpremote.flashFirmware`), inline action on **Devices**, and device context menu action covering 10 board profiles (`ESP32_GENERIC`, `ESP32_GENERIC_S3`, `ESP32_GENERIC_S2`, `ESP32_GENERIC_C3`, `ESP32_GENERIC_C6`, `ESP8266_GENERIC`, `RPI_PICO`, `RPI_PICO_W`, `RPI_PICO2`, `RPI_PICO2_W`).
  - Fetches live stable firmware releases from `micropython.org` (strictly filtered by `.bin` vs `.uf2`, cached under `globalStorage/firmware-cache/`) or accepts local `.bin` / `.uf2` files.
  - Lazily installs `esptool` into the managed `.venv`, auto-detects the connected ESP chip, applies official flash offsets (`0x1000` / `0x0`), optionally erases flash, streams write progress `%`, and supports RP2040/RP2350 BOOTSEL UF2 drive detection and flashing (`INFO_UF2.TXT` verified).
- **Cross-Platform CI & OIDC Releases (`.github/workflows/ci.yml`, `.github/workflows/release.yml`):**
  - Added GitHub Actions CI matrix running `npm ci` + `npm test` on `windows-latest`, `ubuntu-latest`, and `macos-latest`, updated test scripts (`test-bridge.mjs`, `test-env.mjs`, `test-user-flows.mjs`, `test-hardware.mjs`) to use cross-platform `getVenvPythonPath`, excluded `.github/**` in `.vscodeignore`, and added the CI badge to `README.md`.
  - Added automated tag-triggered (`v*.*.*`) release workflow with tag/version validation, `npm test` gate, `.vsix` packaging, VS Code Marketplace Trusted Publishing (`--oidc`), Open VSX publishing, and GitHub Release creation with changelog notes.
- **Expanded Automated & Hardware Tests:**
  - Added `[11b]` (`PlotterParser`) and `[11c]` (`FirmwareFlasher`) unit checks in `scripts/test-bridge.mjs`, Flows 14–15 in `scripts/test-user-flows.mjs` (15 flows total), and Tests `[15]`–`[16]` in `scripts/test-hardware.mjs` (16 real-hardware tests including live `micropython.org` catalog + non-destructive `esptool chip_id` on `COM3`).

## 0.1.7

- **Fixed Raw REPL `b'ra'` desync & slow `boot.py` soft resets (`python/bridge.py`):**
  - Handled slow/blocking `/boot.py` scripts (such as Wi-Fi connection loops) during `softResetBeforeRun`: after `soft reboot` clears RAM/timers/BLE, interrupts blocking `boot.py` with `Ctrl-C` after 1.5s instead of looping `Ctrl-D` retries.
  - Added `_drain_post_raw_repl_stray()` to clear stray RX bytes after `enter_raw_repl()`, added `_exec_raw_no_follow_robust()` to automatically resync Raw REPL and restore `use_raw_paste` on transient `could not exec command (response: b'ra')` desyncs, and prevented `_in_raw_repl()` failure cleanup from sending unintended `Ctrl-D` soft reboots on non-raw-paste errors.
- **Improved `F5` / `Shift+F5` focus & terminal handling:**
  - Removed `editorTextFocus` from the `F5` keybinding (`package.json`) and added `visibleTextEditors` Python fallback (`src/commands/executionCommands.ts`) so `F5` runs the open Python file even when focus is outside editor text.
  - Kept editor focus when running scripts (`ensureReplTerminal(true)` in `src/execution/ExecutionController.ts`) while **Open REPL** continues to focus the terminal.
  - Intercepted `Shift+F5` (`\x1b[15;2~`, `\x1b[28~`) and `F5` (`\x1b[15~`) escape sequences in `src/terminal/ReplTerminal.ts` so they stop or run scripts cleanly even when focus is inside `MPyFlow Terminal`.
- **README Badge & Regression Tests:**
  - Replaced the retired Shields.io VS Code Marketplace badge in `README.md` with the blue `badgen.net` version badge (`#007ACC`).
  - Added regression coverage in `scripts/test-bridge.mjs` (`_exec_raw_no_follow_robust` & `_in_raw_repl` cleanup), `scripts/test-user-flows.mjs` (Flow 11 terminal `Shift+F5`/`F5` and `visibleTextEditors` fallback), and `scripts/test-hardware.mjs` (Test 14: 5 consecutive `F5` `softReset=true` runs + interleaved `device/stats`).

## 0.1.6

- **Live Board Telemetry (RAM, Flash, CPU):** Added `device/stats` JSON-RPC endpoint in `python/bridge.py` (`RealSerialSession.stats()`, `MockTransport.stats()`, and `_parse_last_json_dict()` helper) and `MpremoteBridge.getDeviceStats()` / `DeviceStats`. Displays free RAM and Flash directly in the Status Bar (`MPyFlow: <port> · RAM ... · Flash ...`), **On Board** tree description, and **Devices** tooltips (including CPU MHz and free/total RAM & Flash). Automatically refreshes telemetry on connect, reconnect, soft reset, and board file mutations (`onBoardMutated`), plus added `MPyFlow: Refresh Board Memory & Flash Stats` (`espMpremote.refreshDeviceStats`).
- **Keyboard Shortcuts & Auto-Upload on Save:** Added Thonny-style default keybindings — **`F5`** (`espMpremote.runActiveFile`) to run the active Python file and **`Shift+F5`** (`espMpremote.interrupt`) to stop execution (guarded by `!inDebugMode`). Added `AutoUploadManager` (`src/fs/AutoUploadManager.ts`) and `espMpremote.autoUploadOnSave` setting (default `false`) to automatically upload saved local workspace files (respecting `.mpyignore`, with multi-root workspace support and UART recovery) to the connected board on `Ctrl+S` while safely skipping when a script is running.
- **Project Scaffolding & Built-in MicroPython Snippets:** Added `MPyFlow: Initialize MicroPython Project` (`espMpremote.initProject`, `src/commands/projectCommands.ts`, `src/commands/projectTemplates.ts`) with 5 starter templates (**Blank Project**, **LED Blink**, **Wi-Fi Station**, **I2C Bus Scanner**, **Asyncio Tasks**) creating `boot.py`, `main.py`, and `.mpyignore` (preserving or optionally overwriting `main.py`, configuring Pylance/Pyright IntelliSense, and showing an inline `"Initialize MicroPython Project..."` action in empty workspace roots). Added 15 built-in MicroPython Python snippets in `snippets/micropython.json` (`mp-blink`, `mp-pin-in`, `mp-irq`, `mp-timer`, `mp-adc`, `mp-pwm`, `mp-i2c`, `mp-spi`, `mp-uart`, `mp-wifi`, `mp-ap`, `mp-async`, `mp-http`, `mp-mqtt`, `mp-mem`).
- **Marketplace Identity, Icon & Documentation:** Updated Marketplace `displayName` to `MPyFlow — MicroPython IDE (ESP32, Pico, STM32)`, updated `description`, expanded `keywords`, updated `categories` (`Programming Languages`, `Snippets`, `Other`), added dark `galleryBanner` (`#0f172a`), and replaced `media/icon.jpg` with the dark rounded-badge `media/icon.png`. Updated `README.md` with Marketplace / Open VSX / GitHub badges, AI-IDE support notes (VS Code, Cursor, Windsurf, VSCodium), comparison table, and documentation for all `0.1.6` features.
- **Expanded Automated & Hardware Tests:** Added `device/stats` test coverage in `scripts/test-bridge.mjs`, added Flows 11–13 in `scripts/test-user-flows.mjs` (keybindings & auto-upload on save, RAM/Flash telemetry, project scaffolding & 15 snippets validation — 13 flows total), and expanded `scripts/test-hardware.mjs`.

## 0.1.5

- Added full background-job support (`Timer`, `BLE.irq`, `Pin.irq`, `_thread`) over the persistent serial connection: scripts cleanly hand off from Raw REPL to Friendly REPL (`Ctrl-B`) without resetting after completion, keeping RAM state alive and streaming async `print()` output directly into `MPyFlow Terminal`.
- Added `espMpremote.softResetBeforeRun` setting (default `true`) and `device/softReset` `skipMain` support (`Ctrl-A` → `Ctrl-D`, skipping `main.py`) so new script runs cleanly tear down leftover timers/BLE handlers and clear RAM before execution (avoiding duplicate resets when running board files via `runTreeFile`).
- Hardened `python/bridge.py` and `ReplTerminal`: added `strip_friendly_repl_banner()` and `_exit_raw_repl_clean()` to eliminate repeated `MicroPython v... >>> ` banner spam on script exit and filesystem operations while preserving async IRQ output; serialized `exec/run` RPC responses inside `port_lock`; emitted `device/state` `busy`/`idle` transitions during `exec/run` and `mip/install`; and subscribed `ReplTerminal` listeners on construction with `execRunning` buffering to prevent dropped or interleaved output.
- Added UART interference detection (`UartInterferenceError` / JSON-RPC `-32010` / `BridgeRpcError`) and actionable **Soft Reset & Retry** / **Soft Reset & Run** recovery prompts across `ExecutionController`, `fileCommands`, `BoardCacheManager`, and `ExplorerTreeProvider`, plus robust retry silencing of high-frequency UART spammers on `soft_reset=True`.
- Improved terminal footer/tips, status-bar tooltip, command titles, and `README.md` documentation to clarify live REPL listening and `Soft Reset (Ctrl+D)` for stopping background jobs; cleaned up `package.json` manifest warnings (removed redundant auto-generated `activationEvents` and added `$(circuit-board)` view icon).
- Expanded automated test suites (`scripts/test-bridge.mjs` and `scripts/test-user-flows.mjs` Flow 10) covering background timers, live REPL globals, `Ctrl+C` vs `Soft Reset`, `busy`/`idle` transitions, and Python sidecar helpers.

## 0.1.4

- Fixed `mip/install` on real MicroPython hardware: implemented `_MipOutputStream`, removed duplicate shadowed `mip_install` definitions in `MockTransport` and `RealSerialSession`, forwarded `target`/`index`/`mpy` and live `mip/output` lines, and added recursive parent directory creation (`_ensure_dir`).
- Hardened `python/bridge.py`: fixed `is_serial_disconnect_error()` false positives on board filesystem errors (`PermissionError`/`OSError` from `mpremote._convert_filesystem_error`), switched `exec_code` and `_repl_loop` to incremental UTF-8 decoding for multi-byte characters, made `info()` JSON parsing resilient to stray UART output, and fixed duplicate `input()` prompts in `MockTransport`.
- Made `IntelliSenseConfigurator` JSONC-safe (preserves comments and trailing commas, and skips unparseable `.vscode/settings.json` files without wiping them), persisted auto-detected stubs across VS Code restarts (`lastAutoStubsPackage`), verified `.venv` markers on startup, and cleaned existing `.venv` directories on forced reinstall.
- Improved reliability and UX across controllers and commands: dynamic `ReplTerminal` tab title (`onDidChangeName`), double-click guard on script execution (`startingRun`), 3-attempt auto-reconnect with `getDeviceInfo()` verification, `BoardCacheManager` reload recovery / cache invalidation / file↔directory conflict prevention, preserved error types in `DeviceFileSystemProvider.readFile()`, `?` glob and default ignore alignment (`dist`, `.pytest_cache`, `.mypy_cache`) in `ProjectSync`, multi-root support for sync and Drag & Drop (plus overwrite confirmation on local moves), path-preserving `uploadActiveFile`, stop-before-switch confirmation in `connectDevice`, and clean `hardReset`/`interrupt` handling.
- Modularized `src/extension.ts` into focused controllers (`ExtensionLogger`, `BoardCacheManager`, `ExecutionController`, `ConnectionController`, `EnvController`) and `src/commands/*`, and removed the unused `examples/` directory.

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
