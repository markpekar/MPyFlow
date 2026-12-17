<div align="center">

<img src="media/icon.png" alt="MPyFlow Icon" width="96" height="96" />

# MPyFlow

**The AI-Ready MicroPython IDE — let AI agents run, debug & iterate on real hardware.**

Give **Claude Code**, **OpenAI Codex**, **GitHub Copilot**, and **Gemini / Antigravity** direct access to your **ESP32, Pico, or STM32** via the built-in MCP server: agents live-mount your workspace (`/remote`), run code on the board, inspect tracebacks, install `mip` packages, and fix bugs while you watch the **live REPL** and **Serial Plotter** — with **zero COM-port conflicts**.

Zero manual Python setup · All `mpremote` boards · Live Workspace Mount (`/remote`) · Board-aware Pylance stubs · 1-Click Firmware Flasher  
Works in **VS Code**, **Antigravity**, **VSCodium**, **Cursor**, and **Windsurf** (via VS Code Marketplace & Open VSX).

[![VS Code Marketplace](https://badgen.net/vs-marketplace/v/markpekar.mpyflow?color=007ACC)](https://marketplace.visualstudio.com/items?itemName=markpekar.mpyflow)
[![Open VSX](https://img.shields.io/open-vsx/dt/markpekar/mpyflow?label=Open%20VSX&color=a855f7)](https://open-vsx.org/extension/markpekar/mpyflow)
[![GitHub Stars](https://img.shields.io/github/stars/markpekar/MPyFlow?style=flat&color=f59e0b)](https://github.com/markpekar/MPyFlow)
[![CI](https://github.com/markpekar/MPyFlow/actions/workflows/ci.yml/badge.svg)](https://github.com/markpekar/MPyFlow/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-3fb950.svg)](./LICENSE)
[![Boards](https://img.shields.io/badge/Boards-ESP32%20%7C%20RP2040%2FRP2350%20%7C%20STM32%20%7C%20ESP8266%20%7C%20SAMD-f59e0b.svg)](#supported-boards)

<br />

<img src="media/ai-demo.gif" alt="MPyFlow AI Agent MCP Demo (Live Mount, Traceback Auto-Fix, REPL & Serial Plotter)" width="760" />
<br />
<sub>AI Agent debugging an ESP32 live via built-in MCP — auto-mount <code>/remote</code>, inspect real traceback, fix bug &amp; stream live REPL + Serial Plotter with zero COM-port locks.</sub>

</div>

---

## Why MPyFlow?

- **Built-in MCP Server for AI Agents — Zero COM-Port Locks.** Let **Claude Code**, **OpenAI Codex**, **GitHub Copilot**, and **Gemini / Antigravity** (plus Cursor, Windsurf, and Cline) run code on your connected board, read tracebacks, install `mip` packages, and sync files — while you watch live output stream into your REPL terminal and Serial Plotter over the same persistent serial connection.
- **Live Workspace Mount (`/remote`) — Zero Flash Wear.** Mount your local project directly onto `/remote` from the sidebar or via MCP (`mpy_mount_workspace`). Run multi-file imports (`import ble_advertising`, sibling modules, `open(...)`) straight from your PC without copying to flash, with auto-remount across soft resets.
- **Works out of the box — even without Python installed.** MPyFlow creates its own isolated `.venv`, installs `mpremote`, and automatically downloads a standalone Python 3.12 via `uv` if no system Python is available.
- **No broken native serial bindings.** Uses MicroPython's official `mpremote` transport over a persistent sidecar — no C++ Node/Electron native addons that break after VS Code updates.
- **Board-aware autocomplete, 1-click firmware flasher & live telemetry.** Auto-installs matching Pylance/Pyright stubs (`esp32`, `rp2`, `stm32`, `esp8266`, `samd`), flashes official MicroPython firmware (`esptool` + Pico UF2), and displays live RAM, Flash, and CPU MHz telemetry.
- **Effortless run & switch controls.** Run any script with a single click (**▶** / `F5`), stop infinite loops instantly (**■** / `Shift+F5`), or jump straight to another script (**⏭**) without manually interrupting first.

---

## How MPyFlow Compares

| Feature | MPyFlow | Pymakr | MicroPico | Thonny |
| :--- | :---: | :---: | :---: | :---: |
| **Built-in MCP Server for AI Agents (Claude Code, Codex, Copilot)** | ✅ Native | ❌ | ❌ | ❌ |
| **Live Workspace Mount (`/remote`, no flash wear)** | ✅ UI + MCP | ❌ | ❌ | ❌ |
| **Supported boards** | All `mpremote` boards | ESP / Pycom | RP2040 / Pico only | All MicroPython |
| **Zero Python setup** (auto `.venv` + `uv`) | ✅ | ❌ | ❌ | Bundled |
| **No native serialport addons** (safe on updates) | ✅ | ❌ | ❌ | ✅ |
| **Single connection / no COM-port locks** | ✅ | ⚠️ | ✅ | ✅ |
| **Board-aware Pylance / Pyright stubs** | ✅ Auto | ❌ | ✅ Pico only | Basic |
| **Built-in `mip` package install over USB** | ✅ | ❌ | ❌ | ✅ |
| **Live Serial Plotter (alongside REPL)** | ✅ Built-in + CSV | ❌ | ❌ | ✅ Built-in |
| **1-Click Firmware Flasher (`esptool` + Pico UF2)** | ✅ | ❌ | ❌ | ✅ |
| **Full IDE** (VS Code, Antigravity, VSCodium, Cursor, Windsurf) | ✅ | ⚠️ VS Code only | ⚠️ VS Code only | ❌ Standalone |

---

## Quick Start

1. **Connect your board** via a USB data cable (if your board doesn't have MicroPython installed yet, click the flame icon in **Devices** or run **`MPyFlow: Flash MicroPython Firmware`**; you can also start from an empty folder with **Initialize MicroPython Project...** in **Repository**).
2. Open the **MPyFlow** icon in the VS Code Activity Bar and click your board under **Devices**.
3. Press **`F5`** (or click the green **▶**) next to any `.py` file to run it immediately — or click **Mount Workspace Live (`/remote`)** to run multi-file local imports without copying to flash.
4. **Connect your AI Agent in 5 seconds (optional):**
   ```bash
   # Claude Code
   claude mcp add --transport http mpyflow http://127.0.0.1:27182/mcp

   # OpenAI Codex
   codex mcp add mpyflow --url http://127.0.0.1:27182/mcp
   ```
   Or run **`MPyFlow: Configure MCP Server for AI Agents`** for 1-click setup of `.mcp.json`, `~/.codex/config.toml`, `.vscode/mcp.json`, or `~/.gemini/config/mcp_config.json`.

---

## Key Features

### Built-in MCP Server for AI Agents (Claude Code, Codex, Copilot, Gemini)
Let your AI coding agent test hardware code directly on the real microcontroller — **without closing REPL or fighting COM-port locks**:
- **Auto-registers** natively in **VS Code Copilot** (`vscode.lm` MCP provider) and **Cursor** (`vscode.cursor.mcp`), plus 1-click setup via **`MPyFlow: Configure MCP Server for AI Agents`** for **Claude Code** (`.mcp.json`), **OpenAI Codex** (`~/.codex/config.toml`), CLI one-liner copy (`claude mcp add` / `codex mcp add`) with restart guidance, `.vscode/mcp.json`, `~/.gemini/config/mcp_config.json`, `.cursor/mcp.json`, `~/.codeium/windsurf/mcp_config.json`, or stdio proxy fallback.
- **Works across top AI agents & LLMs**: **Claude Code**, **OpenAI Codex**, **GitHub Copilot**, **Gemini / Antigravity**, **Cursor**, **Windsurf**, and **Cline / Roo Code** over Streamable HTTP (`http://127.0.0.1:27182/mcp`) or the bundled stdio proxy.
- **16 Hardware Tools**: `mpy_status`, `mpy_list_ports`, `mpy_connect` (idempotent — preserves `/remote` mount when already connected), `mpy_disconnect`, `mpy_run_code` (inline, workspace file, or `board:/...` with timeout & Ctrl+C recovery), `mpy_read_repl`, `mpy_interrupt`, `mpy_reset`, `mpy_list_files`, `mpy_read_file`, `mpy_write_file`, `mpy_delete_file`, `mpy_sync_project`, `mpy_mount_workspace`, `mpy_unmount_workspace`, and `mpy_mip_install` (install missing MicroPython libraries over USB on `ImportError` without Wi-Fi).
- **Live Mirroring**: Scripts executed by the AI agent stream straight into your MPyFlow REPL terminal and Serial Plotter in real time.

### Unified Project & Board Explorer

<div align="center">
<img src="media/recording.gif" alt="MPyFlow Core IDE Demo (Connect, Stubs, Smart /remote Mount, Serial Plotter, Switch & Drag-and-Drop)" width="760" />
<br />
<sub>Core MicroPython workflow — 1-click connect &amp; RAM/Flash telemetry, board-aware ESP32 stubs, smart <code>/remote</code> mount on <code>ImportError</code>, live Serial Plotter + REPL, instant <code>⏭</code> switch &amp; drag-and-drop to board.</sub>
</div>

Everything lives in one clean sidebar:
- **Project → On Board**: Browse files and folders on your microcontroller. Click any file to open it directly (`mpremote:///...`) and press **`Ctrl+S`** to save straight back to flash.
- **Project → Repository**: Manage your local workspace files (supports single-root and multi-root workspaces) with **New File**, **New Folder**, **Rename**, and **Delete**.
- **Mount Workspace Live (`/remote`)**: Click **Mount Workspace Live** on **Repository** (or any folder) to attach your local workspace directly to `/remote` via `mpremote mount`. Run multi-file scripts (`import ble_advertising`, sibling modules, or `open(...)`) straight from your PC **without copying files to flash**, saving flash wear and auto-remounting across soft resets. On local `ImportError` or `ENOENT`, smart runtime hints offer 1-click **Mount Workspace & Re-run** or **Always Auto-Mount** (`espMpremote.autoMountOnRun` / `espMpremote.autoMountOnConnect`).
- **1-Click Deploy as `main.py`**: Right-click any `.py` file in **Repository**, **On Board**, **VS Code Explorer**, or the **Editor** → **Deploy as `main.py`** (with optional **Deploy & Soft Reset** to boot straight into `/main.py`).
- **Project Starter Templates**: Run **`MPyFlow: Initialize MicroPython Project`** (or click **Initialize MicroPython Project...** in an empty **Repository**) to scaffold `boot.py`, `main.py`, and `.mpyignore` from 5 templates (**Blank Project**, **LED Blink**, **Wi-Fi Station**, **I2C Bus Scanner**, **Asyncio Tasks**) with automatic Pylance configuration.
- **Auto-upload on `Ctrl+S`**: Toggle `espMpremote.autoUploadOnSave` right from the 1-click inline toggle icon on the **Repository** header (`espMpremote.toggleAutoUploadOnSave`) to push saved workspace files automatically (respecting `.mpyignore`, without interrupting a running script, and safely skipping while `/remote` is live-mounted).
- **Bidirectional Drag & Drop**: Drag single files, multi-selections, or entire folders from **Repository** (or VS Code Explorer) onto **On Board** to upload — or drag from **On Board** back to **Repository** to download.
- **Project Sync (`.mpyignore`)**: Preview exact file additions and updates in an interactive **sync preview** before uploading to the board or downloading back to your workspace.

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

**`ImportError: no module named '...'` or `OSError: [Errno 2] ENOENT` when running from Repository**
- Click **Mount Workspace Live (`/remote`)** on **Repository** (or click **Mount Workspace & Re-run** / **Always Auto-Mount** in the smart prompt, or enable `espMpremote.autoMountOnRun` / `espMpremote.autoMountOnConnect`) so MicroPython can import sibling `.py` modules and read local files directly from your workspace without copying to flash. Alternatively, drag the required helper `.py` file (or folder) into **On Board**, or install the library via **Install Package (`mip`)**.

**AI agent doesn't see `mpy_*` MCP tools yet**
- Confirm **`MPyFlow: Show MCP Server Status & Endpoint URL`** shows `http://127.0.0.1:27182/mcp`, run **`MPyFlow: Configure MCP Server for AI Agents`** for your agent, and **restart Claude Code / Codex / Antigravity** (or open a new chat session) while VS Code is open.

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
| `espMpremote.autoMountOnConnect` | `false` | Automatically live-mount the workspace folder at `/remote` (`mpremote mount`) on connect for zero-flash multi-file imports. |
| `espMpremote.autoMountOnRun` | `false` | Automatically live-mount the workspace folder at `/remote` (`mpremote mount`) before running a local Repository file if not already mounted. |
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
  ├── AutoUploadManager (optional Ctrl+S workspace auto-upload respecting .mpyignore + inline toggle)
  ├── MountHintHelper (smart ImportError / ENOENT /remote mount prompts)
  ├── ProjectSync (interactive sync preview + incremental sync + .mpyignore)
  ├── ReplTerminal (native vscode.Pseudoterminal — REPL + live script stdin/stdout)
  ├── PlotterPanel & PlotterParser (live Webview canvas plotter alongside REPL + CSV export)
  ├── FirmwareFlasher & flashCommands (esptool auto-detect/flash + RP2 BOOTSEL UF2 flashing)
  ├── McpController / McpHttpServer / McpTools / McpConfigWriter (127.0.0.1 Streamable HTTP, JSON + Codex TOML config & stdio proxy)
  ├── ExplorerTreeProvider (Project -> On Board / Repository + Devices, bidirectional DnD)
  └── MicroPython Snippets (snippets/micropython.json) & Starter Templates
          │
          ▼  stdio (NDJSON)
Python Sidecar (python/bridge.py)
  ├── RealSerialSession (mpremote.transport_serial.SerialTransport + mpremote mount + mpremote.mip + device/stats)
  └── MockTransport (optional mock://esp32-mvp simulator)
```

```bash
# Install dev dependencies & compile TypeScript
npm install
npm run compile

# Run all automated tests (bridge + local venv/stubs + MCP + 17 user-flow tests)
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
