<div align="center">

<img src="media/icon.png" alt="MPyFlow Icon" width="96" height="96" />

# MPyFlow

**Plug in any MicroPython board and start coding in seconds.**  
Zero manual Python setup · Smart board-aware autocomplete · Live REPL & Serial Plotter · Built-in MCP Server for AI Agents (Claude Code, Codex, Copilot, Gemini) · 1-Click Firmware Flasher · Drag-and-drop file manager  
Works in **VS Code**, **Cursor**, **Antigravity**, **Windsurf**, and **VSCodium** (via VS Code Marketplace & Open VSX).

[![VS Code Marketplace](https://badgen.net/vs-marketplace/v/markpekar.mpyflow?color=007ACC)](https://marketplace.visualstudio.com/items?itemName=markpekar.mpyflow)
[![Open VSX](https://img.shields.io/open-vsx/dt/markpekar/mpyflow?label=Open%20VSX&color=a855f7)](https://open-vsx.org/extension/markpekar/mpyflow)
[![GitHub Stars](https://img.shields.io/github/stars/markpekar/MPyFlow?style=flat&color=f59e0b)](https://github.com/markpekar/MPyFlow)
[![CI](https://github.com/markpekar/MPyFlow/actions/workflows/ci.yml/badge.svg)](https://github.com/markpekar/MPyFlow/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-3fb950.svg)](./LICENSE)
[![Boards](https://img.shields.io/badge/Boards-ESP32%20%7C%20RP2040%2FRP2350%20%7C%20STM32%20%7C%20ESP8266%20%7C%20SAMD-f59e0b.svg)](#supported-boards)

<br />

<img src="media/recording.gif" alt="MPyFlow Demo" width="760" />

</div>

---

## Why MPyFlow?

- **Works out of the box — even without Python installed.** MPyFlow creates its own isolated `.venv`, installs `mpremote`, and automatically downloads a standalone Python 3.12 via `uv` if no system Python is available.
- **No broken native serial bindings.** Uses MicroPython's official `mpremote` transport over a persistent sidecar — no C++ Node/Electron native addons that break after VS Code updates.
- **Zero COM-port conflicts.** File browsing, uploads, script execution, and the interactive REPL all share one persistent serial connection.
- **Board-aware MicroPython autocomplete.** Connect an ESP32, Raspberry Pi Pico, or STM32 and MPyFlow automatically installs the right MicroPython type stubs and configures Pylance/Pyright for your workspace.
- **Effortless run & switch controls.** Run any script with a single click (**▶**), stop infinite loops instantly (**■**), or jump straight to another script (**⏭**) without manually interrupting first.
- **Built-in MCP Server for AI Agents & LLMs.** Let **Claude Code**, **OpenAI Codex**, **GitHub Copilot**, **Gemini / Antigravity**, **Cursor**, **Windsurf**, and **Cline** run code directly on your connected ESP32/Pico, read live REPL output and tracebacks, fix bugs, and sync files — all sharing the same persistent serial connection with zero COM-port locks.

---

## How MPyFlow Compares

| Feature | MPyFlow | Pymakr | MicroPico | Thonny |
| :--- | :---: | :---: | :---: | :---: |
| **Supported boards** | All `mpremote` boards | ESP / Pycom | RP2040 / Pico only | All MicroPython |
| **Zero Python setup** (auto `.venv` + `uv`) | ✅ | ❌ | ❌ | Bundled |
| **No native serialport addons** (safe on updates) | ✅ | ❌ | ❌ | ✅ |
| **Single connection / no COM-port locks** | ✅ | ⚠️ | ✅ | ✅ |
| **Board-aware Pylance / Pyright stubs** | ✅ Auto | ❌ | ✅ Pico only | Basic |
| **Built-in `mip` package install over USB** | ✅ | ❌ | ❌ | ✅ |
| **Live Serial Plotter (alongside REPL)** | ✅ Built-in + CSV | ❌ | ❌ | ✅ Built-in |
| **1-Click Firmware Flasher (`esptool` + Pico UF2)** | ✅ | ❌ | ❌ | ✅ |
| **Built-in AI IDE MCP Server (run & debug on board)** | ✅ Native | ❌ | ❌ | ❌ |
| **Full IDE** (VS Code, Cursor, Antigravity, Windsurf, VSCodium) | ✅ | ⚠️ VS Code only | ⚠️ VS Code only | ❌ Standalone |

---

## Quick Start

1. **Connect your board** via a USB data cable (if your board doesn't have MicroPython installed yet, click the flame icon in **Devices** or run **`MPyFlow: Flash MicroPython Firmware`**; you can also start from an empty folder with **Initialize MicroPython Project...** in **Repository**).
2. Open the **MPyFlow** icon in the VS Code Activity Bar and click your board under **Devices**.
3. Press **`F5`** (or click the green **▶**) next to any `.py` file to run it immediately — or drag files/folders between **Repository** and **On Board**.

---

## Key Features

### Unified Project & Board Explorer
Everything lives in one clean sidebar:
- **Project → On Board**: Browse files and folders on your microcontroller. Click any file to open it directly (`mpremote:///...`) and press **`Ctrl+S`** to save straight back to flash.
- **Project → Repository**: Manage your local workspace files (supports single-root and multi-root workspaces) with **New File**, **New Folder**, **Rename**, and **Delete**.
- **Project Starter Templates**: Run **`MPyFlow: Initialize MicroPython Project`** (or click **Initialize MicroPython Project...** in an empty **Repository**) to scaffold `boot.py`, `main.py`, and `.mpyignore` from 5 templates (**Blank Project**, **LED Blink**, **Wi-Fi Station**, **I2C Bus Scanner**, **Asyncio Tasks**) with automatic Pylance configuration.
- **Auto-upload on `Ctrl+S`**: Enable `espMpremote.autoUploadOnSave` to automatically push saved local workspace files to the connected board (respecting `.mpyignore`, without interrupting a running script).
- **Bidirectional Drag & Drop**: Drag single files, multi-selections, or entire folders from **Repository** (or VS Code Explorer) onto **On Board** to upload — or drag from **On Board** back to **Repository** to download.
- **Project Sync (`.mpyignore`)**: Sync only changed files between your workspace and the board while skipping ignored paths.

### Interactive MicroPython Terminal
- **Live streaming output**: `print()` output streams in real time — even for infinite `while True:` loops (no arbitrary 10-second timeout).
- **Background jobs & REPL monitoring**: After a script exits, MPyFlow stays connected in Friendly REPL (`>>> `) without resetting the board, so async `print()` output from `Timer`, `BLE.irq`, and `Pin.irq` keeps streaming into the terminal. New runs soft-reset first by default (`espMpremote.softResetBeforeRun`) to clear leftover timers/BLE state, or use **Soft Reset (`Ctrl+D`)** anytime to stop background jobs manually.
- **Interactive `input()` support**: Type directly into the terminal when your script waits for user input.
- **Smart per-file controls**:
  - **Green ▶** — Run file on board.
  - **Red ■** (with green `● running` highlight) — Stop the active script (`Ctrl+C`).
  - **Amber ⏭** — Stop the currently running script and immediately launch another file.
- **Keyboard shortcuts**: Press **`F5`** while editing a Python file to run it on the connected board, and **`Shift+F5`** to stop execution (guarded by `!inDebugMode` so standard Python debugging is never hijacked).
- **Live Serial Plotter**: Click **Open Serial Plotter** in the MPyFlow sidebar header (or run `MPyFlow: Open Serial Plotter`) to chart numeric `print()` streams (`temp: 23.5, hum: 48.2`, `ax=0.12 ay=-0.98`, `>adc:1420`, `10, 20, 30`, tuples) on a HiDPI `<canvas>` **without closing or disconnecting the REPL** — with **Pause**, **Clear**, **Window** (`50`–`1000` pts), **Auto Y / Lock Y**, **Auto-clear on run**, interactive channel toggles, hover crosshair, and **Export CSV**.
- **Instant REPL access**: Click **Open REPL (`>_`)** anytime to stop any running task and drop straight into `>>> `.

### Built-in MCP Server for AI Agents & LLMs (Claude Code, Codex, Copilot, Gemini, Cursor, Windsurf)
Let your AI coding agent test hardware code directly on the real microcontroller — **without closing REPL or fighting COM-port locks**:
- **Auto-registers** natively in **VS Code Copilot** (`vscode.lm` MCP provider) and **Cursor** (`vscode.cursor.mcp`), plus 1-click setup via **`MPyFlow: Configure MCP Server for AI Agents`** (`.cursor/mcp.json`, `~/.gemini/config/mcp_config.json`, `~/.codeium/windsurf/mcp_config.json`, `.vscode/mcp.json`, `.mcp.json`, or stdio proxy fallback).
- **Works across top AI agents & LLMs**: **Claude Code**, **OpenAI Codex**, **Gemini / Antigravity**, **Cursor**, **Windsurf**, **Cline / Roo Code**, and **GitHub Copilot** over Streamable HTTP (`http://127.0.0.1:27182/mcp`) or the bundled stdio proxy.
- **13 Hardware Tools**: `mpy_status`, `mpy_list_ports`, `mpy_connect`, `mpy_disconnect`, `mpy_run_code` (inline, workspace file, or `board:/...` with timeout & Ctrl+C recovery), `mpy_read_repl`, `mpy_interrupt`, `mpy_reset`, `mpy_list_files`, `mpy_read_file`, `mpy_write_file`, `mpy_delete_file`, and `mpy_sync_project`.
- **Live Mirroring**: Scripts executed by the AI agent stream straight into your MPyFlow REPL terminal and Serial Plotter in real time.

### Board Telemetry, Firmware Flasher, Snippets, `mip` & Controls
- **1-Click Firmware Flasher (`esptool` & Pico UF2)**: Click the flame icon on **Devices** (or run `MPyFlow: Flash MicroPython Firmware`) to install or update official MicroPython firmware from `micropython.org` or a local `.bin`/`.uf2` file — with lazy `esptool` setup, automatic chip & flash-offset detection (`0x1000` / `0x0` for ESP32, S2, S3, C3, C6, ESP8266), and BOOTSEL `.uf2` drive flashing for Raspberry Pi Pico / Pico W / Pico 2.
- **Live RAM, Flash & CPU Telemetry**: View free RAM and free Flash directly in the VS Code Status Bar and **On Board** section (with CPU MHz and totals on hover), updated safely when the board is idle or via **`MPyFlow: Refresh Board Memory & Flash Stats`**.
- **15 MicroPython Snippets**: Type `mp-` in any Python file for ready-to-use snippets (`mp-blink`, `mp-pin-in`, `mp-irq`, `mp-timer`, `mp-adc`, `mp-pwm`, `mp-i2c`, `mp-spi`, `mp-uart`, `mp-wifi`, `mp-ap`, `mp-async`, `mp-http`, `mp-mqtt`, `mp-mem`).
- **Install libraries over USB (`mip`)**: Click the package icon on **On Board** (or run `MPyFlow: Install Package (mip)`) to install packages from `micropython-lib` or GitHub (e.g. `umqtt.simple`, `ssd1306`, `github:user/repo/package.json`) directly into `/lib` — no Wi-Fi required on the board.
- **Soft Reset (`Ctrl+D`) & Hard Reset (`machine.reset()`)** right from the sidebar header.

---

## Supported Boards

MPyFlow works with any microcontroller supported by `mpremote` and automatically installs matching IntelliSense stubs on connect:

| Board / Port | Auto-detected Stubs |
| :--- | :--- |
| **ESP32 / ESP32-S2 / ESP32-S3 / ESP32-C3 / ESP32-C6** | `micropython-esp32-stubs` |
| **ESP8266** | `micropython-esp8266-stubs` |
| **Raspberry Pi Pico / RP2040 / RP2350** | `micropython-rp2-stubs` |
| **STM32 / Pyboard** | `micropython-stm32-stubs` |
| **SAMD21 / SAMD51** | `micropython-samd-stubs` |
| **Unix / Other MicroPython ports** | `micropython-unix-stubs` / `micropython-stdlib-stubs` |

---

## Troubleshooting

**My board doesn't appear under Devices**
- Make sure you are using a **USB data cable** (many charging cables have no data lines).
- Install the USB-UART driver for your board's chip (click **`No USB board found — Driver & cable help`** in Devices or run `MicroPython: USB Drivers & Cable Help` for official **CP210x**, **CH340**, and **FTDI** links).

**`failed to access COMx` / `PermissionError`**
- Another program (Thonny, Arduino IDE, PuTTY, or another VS Code window) currently holds the serial port. Close it and click Connect again.

**`ImportError: no module named '...'` when running from Repository**
- Running a file directly from **Repository** executes it in RAM without copying sibling files. Drag the required helper `.py` file (or folder) into **On Board**, or install the library via **Install Package (`mip`)**.

**AI IDE / CLI agent cannot connect via HTTP `url` (e.g. older Cursor / Windsurf builds or stdio-only agents)**
- Run **`MPyFlow: Configure MCP Server for AI Agents`** and choose **Copy Stdio Proxy Config JSON** to connect via the bundled stdio-to-HTTP bridge instead.

---

<details>
<summary><strong>Settings Reference</strong></summary>

| Setting | Default | Description |
| :--- | :--- | :--- |
| `espMpremote.autoSetupEnv` | `true` | Automatically create isolated local `.venv` and install `mpremote` + MicroPython stubs. |
| `espMpremote.autoDownloadPython` | `true` | Auto-download standalone Python 3.12 via `uv` if no system Python 3 with `venv` is found. |
| `espMpremote.stubsPackage` | `"auto"` | Auto-detect connected board stubs or pin a specific stubs package. |
| `espMpremote.autoConfigureIntelliSense` | `true` | Automatically configure `.vscode/settings.json` for Pylance / Pyright. |
| `espMpremote.baudrate` | `115200` | Default serial baudrate. |
| `espMpremote.reconnectTimeoutMs` | `5000` | Delay before auto-reconnecting after an unexpected USB disconnect (`0` to disable). |
| `espMpremote.softResetBeforeRun` | `true` | Soft-reset VM before starting a new script run (cleans up leftover `Timer`/`BLE.irq`/`Pin.irq` jobs while keeping Friendly REPL open afterwards). |
| `espMpremote.autoUploadOnSave` | `false` | Automatically upload saved local workspace files (respecting `.mpyignore`) to the connected board on `Ctrl+S`. |
| `espMpremote.enableMockDevice` | `false` | Show virtual `mock://esp32-mvp` simulator for testing without hardware. |
| `espMpremote.mcp.enabled` | `true` | Run the embedded localhost MCP Streamable HTTP server for AI agents. |
| `espMpremote.mcp.port` | `27182` | Local TCP port on `127.0.0.1` for the MCP server (`0` = random port; falls back automatically if busy). |

</details>

<details>
<summary><strong>Architecture & Development</strong></summary>

```text
VS Code Extension (TypeScript)
  ├── EnvironmentManager (isolated .venv + uv standalone Python fallback + per-port stubs)
  ├── IntelliSenseConfigurator (.vscode/settings.json for Pylance / Pyright)
  ├── MpremoteBridge (NDJSON / JSON-RPC 2.0 over stdio)
  ├── DeviceFileSystemProvider (mpremote:/// virtual filesystem)
  ├── AutoUploadManager (optional Ctrl+S workspace auto-upload respecting .mpyignore)
  ├── ProjectSync (incremental sync + .mpyignore)
  ├── ReplTerminal (native vscode.Pseudoterminal — REPL + live script stdin/stdout)
  ├── PlotterPanel & PlotterParser (live Webview canvas plotter alongside REPL + CSV export)
  ├── FirmwareFlasher & flashCommands (esptool auto-detect/flash + RP2 BOOTSEL UF2 flashing)
  ├── McpController / McpHttpServer / McpTools (127.0.0.1 Streamable HTTP + stdio proxy for AI IDEs)
  ├── ExplorerTreeProvider (Project -> On Board / Repository + Devices, bidirectional DnD)
  └── MicroPython Snippets (snippets/micropython.json) & Starter Templates
          │
          ▼  stdio (NDJSON)
Python Sidecar (python/bridge.py)
  ├── RealSerialSession (mpremote.transport_serial.SerialTransport + mpremote.mip + device/stats)
  └── MockTransport (optional mock://esp32-mvp simulator)
```

```bash
# Install dev dependencies & compile TypeScript
npm install
npm run compile

# Run all automated tests (bridge + local venv/stubs + MCP + 16 user-flow tests)
npm test

# Run live hardware test suite on a connected board
node scripts/test-hardware.mjs COM3

# Package extension into .vsix
npx @vscode/vsce package
```

Press **`F5`** in VS Code to launch the Extension Development Host.

</details>

---

## License

[MIT](./LICENSE) © 2026 markpekar
