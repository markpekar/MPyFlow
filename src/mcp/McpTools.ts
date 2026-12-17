import * as fs from "node:fs";
import * as path from "node:path";
import {
  BridgeRpcError,
  DeviceFileEntry,
  DeviceInfo,
  DeviceStats,
  MipInstallOptions,
  MpremoteBridge,
  resolveMountedSubdirPath,
  UART_INTERFERENCE_RPC_CODE,
} from "../bridge/MpremoteBridge";
import { syncProjectToBoard } from "../fs/ProjectSync";
import { ReplOutputBuffer } from "./ReplOutputBuffer";

export const MAX_MCP_OUTPUT_CHARS = 131072;

export function capOutputTail(
  text: string,
  maxChars = MAX_MCP_OUTPUT_CHARS
): { text: string; truncated: boolean } {
  if (!text || text.length <= maxChars) {
    return { text: text || "", truncated: false };
  }
  let sliced = text.slice(text.length - maxChars);
  const firstNl = sliced.indexOf("\n");
  if (firstNl >= 0 && firstNl < 256 && firstNl + 1 < sliced.length) {
    sliced = sliced.slice(firstNl + 1);
  }
  return { text: sliced, truncated: true };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export interface McpRunSummary {
  label: string;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  timedOut: boolean;
  interrupted: boolean;
  stillRunning: boolean;
}

export interface McpToolDeps {
  bridge: MpremoteBridge;
  replBuffer: ReplOutputBuffer;
  getWorkspaceRoots: () => string[];
  isScriptRunning: () => boolean;
  stopRunningScript: () => Promise<void>;
  getDefaultBaudrate: () => number;
  getDefaultSoftReset: () => boolean;
  getIncludeMockDevice: () => boolean;
  onRunStart?: (label: string, port: string) => void;
  onRunOutput?: (chunk: string) => void;
  onRunEnd?: (summary: McpRunSummary) => void;
  onConnected?: (info: DeviceInfo) => Promise<void> | void;
  onDisconnected?: () => void;
  onBoardMutated?: () => void;
  onBoardPathRemoved?: (remotePath: string) => void;
  onMountChanged?: () => void;
  log?: (msg: string) => void;
}

function resolveRealOrResolved(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent && parent !== resolved) {
      try {
        return path.join(fs.realpathSync(parent), path.basename(resolved));
      } catch {
        return resolved;
      }
    }
    return resolved;
  }
}

export function isPathInsideRoot(candidatePath: string, rootDir: string): boolean {
  const resolvedCandidate = resolveRealOrResolved(candidatePath);
  const resolvedRoot = resolveRealOrResolved(rootDir);
  const a = process.platform === "win32" ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const b = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const rel = path.relative(b, a);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isDisallowedLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  if (/^127\./.test(host) || /^10\./.test(host) || /^169\.254\./.test(host) || /^192\.168\./.test(host)) {
    return true;
  }
  const m172 = /^172\.(\d+)\./.exec(host);
  if (m172) {
    const octet = Number(m172[1]);
    if (octet >= 16 && octet <= 31) {
      return true;
    }
  }
  return host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:");
}

function validateSafeMipUrl(rawUrl: string, fieldName: "package" | "index"): string | null {
  if (!/^https:\/\//i.test(rawUrl)) {
    return `Unsafe mip '${fieldName}': only https:// URLs are permitted.`;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `Invalid URL for mip '${fieldName}': ${rawUrl}`;
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    return `Unsafe mip '${fieldName}': only https:// URLs are permitted.`;
  }
  if (isDisallowedLocalOrPrivateHost(parsed.hostname)) {
    return `Unsafe mip '${fieldName}': local or private network hosts are not permitted (${parsed.hostname}).`;
  }
  return null;
}

function isSameSerialPort(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function normalizeBoardPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/\\/g, "/");
  if (!cleaned || cleaned === "/") {
    return "/";
  }
  const normalized = path.posix.normalize(cleaned.startsWith("/") ? cleaned : `/${cleaned}`);
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jsonResult(payload: unknown, isError = false): McpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Exposes MPyFlow board operations as MCP tools without modal UI dialogs.
 */
export class McpToolRegistry {
  private mcpExecPromise: Promise<unknown> | null = null;
  private boardOpChain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: McpToolDeps) {}

  private withBoardOpLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.boardOpChain;
    let release!: () => void;
    this.boardOpChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(fn).finally(() => release());
  }

  public get isExecRunning(): boolean {
    return Boolean(this.mcpExecPromise);
  }

  public async stopMcpExec(): Promise<void> {
    const prev = this.mcpExecPromise;
    if (!prev) {
      return;
    }
    try {
      await this.deps.bridge.interrupt();
    } catch {
      // ignore interrupt errors
    }
    await Promise.race([prev.catch(() => {}), sleep(2500)]);
    if (this.mcpExecPromise === prev) {
      this.mcpExecPromise = null;
    }
  }

  public listTools(): McpToolDefinition[] {
    return [
      {
        name: "mpy_status",
        description:
          "Inspect the current MicroPython board connection status, active port, running state, workspace roots, mount state, device info, and RAM/Flash telemetry. Call this first instead of probing serial ports from shell.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: "mpy_list_ports",
        description:
          "List available USB/serial ports and optional virtual mock MicroPython devices.",
        inputSchema: {
          type: "object",
          properties: {
            includeMock: {
              type: "boolean",
              description: "Include the built-in virtual mock://esp32-mvp board.",
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "mpy_connect",
        description:
          "Connect MPyFlow's persistent serial bridge to a MicroPython board (or auto-select when exactly one real USB serial board is present). Reuses the existing connection without resetting or unmounting /remote if already connected to the same port.",
        inputSchema: {
          type: "object",
          properties: {
            port: {
              type: "string",
              description: "Serial port (e.g. COM3, /dev/ttyUSB0, or mock://esp32-mvp).",
            },
            baudrate: {
              type: "number",
              description: "Serial baudrate (defaults to workspace setting, usually 115200).",
            },
            forceStop: {
              type: "boolean",
              description: "Stop any currently running script before switching connections (default true).",
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "mpy_disconnect",
        description: "Disconnect the active MicroPython board and release its serial port.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: "mpy_run_code",
        description:
          "Execute MicroPython code or a workspace/board file on the connected device and return stdout, stderr/traceback, elapsed time, and timeout status. ALWAYS use this instead of shell mpremote/pyserial (which fail while MPyFlow holds the COM port); output mirrors live into the user's REPL terminal and Serial Plotter.",
        inputSchema: {
          type: "object",
          properties: {
            code: {
              type: "string",
              description: "Inline MicroPython source code to execute (mutually exclusive with filePath).",
            },
            filePath: {
              type: "string",
              description:
                "Workspace file path (relative or absolute inside workspace) or 'board:/path.py' to execute (mutually exclusive with code).",
            },
            timeoutMs: {
              type: "number",
              description: "Execution timeout in milliseconds (500..120000, default 15000).",
            },
            softReset: {
              type: "boolean",
              description: "Soft-reset the VM before executing (cleans up leftover timers/IRQs).",
            },
            interruptOnTimeout: {
              type: "boolean",
              description:
                "Send Ctrl+C if the script exceeds timeoutMs (default true). Set false for intentional background/infinite-loop scripts.",
            },
            forceStop: {
              type: "boolean",
              description: "Interrupt any currently running script before starting (default true).",
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "mpy_read_repl",
        description:
          "Read recent cleaned output from the shared REPL / execution / mip buffer (supports optional waitMs to collect live IRQ/Timer prints).",
        inputSchema: {
          type: "object",
          properties: {
            maxLines: {
              type: "number",
              description: "Maximum number of trailing lines to return (1..1000, default 100).",
            },
            waitMs: {
              type: "number",
              description: "Optional wait in milliseconds (0..10000) before reading output.",
            },
            clear: {
              type: "boolean",
              description: "Clear the REPL capture buffer after reading (default false).",
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "mpy_interrupt",
        description: "Send Ctrl+C to interrupt the currently running foreground script on the board.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: "mpy_reset",
        description:
          "Soft-reset (Ctrl+D) or hard-reset (machine.reset) the connected MicroPython board. Note: 'hard' reboots USB-CDC and may briefly drop the serial port (wait and call mpy_connect if not auto-reconnected).",
        inputSchema: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: ["soft", "hard"],
              description: "Reset mode: 'soft' (default) or 'hard'.",
            },
            skipMain: {
              type: "boolean",
              description: "Skip boot.py/main.py on soft reset (default true).",
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "mpy_list_files",
        description: "List files and directories stored on the connected MicroPython board flash.",
        inputSchema: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Board directory path (default '/').",
            },
            recursive: {
              type: "boolean",
              description: "Recursively list subdirectories (default false).",
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "mpy_read_file",
        description: "Read a UTF-8 text file from the connected MicroPython board.",
        inputSchema: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Absolute or relative path on board (e.g. '/main.py').",
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
      {
        name: "mpy_write_file",
        description:
          "Write a UTF-8 file to the connected MicroPython board flash (automatically creating parent directories).",
        inputSchema: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Target path on board (e.g. '/main.py' or '/lib/sensor.py').",
            },
            content: {
              type: "string",
              description: "File content to write.",
            },
          },
          required: ["path", "content"],
          additionalProperties: false,
        },
      },
      {
        name: "mpy_delete_file",
        description:
          "Delete a file or directory on the connected MicroPython board flash (cannot delete '/'; pass recursive=true to delete a directory).",
        inputSchema: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Target file or directory path on board (e.g. '/test.py' or '/old_dir').",
            },
            recursive: {
              type: "boolean",
              description: "Required true when deleting a directory and all its contents (default false).",
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
      {
        name: "mpy_sync_project",
        description:
          "Incrementally upload changed local workspace files to the connected board (respecting .mpyignore).",
        inputSchema: {
          type: "object",
          properties: {
            workspacePath: {
              type: "string",
              description: "Optional workspace directory path (defaults to the first open workspace folder).",
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "mpy_mount_workspace",
        description:
          "Live-mount a local workspace directory onto /remote (mpremote mount) so MicroPython can import sibling modules and read local files without copying to flash. ALWAYS use this instead of shell 'mpremote mount' so the shared serial connection stays unlocked.",
        inputSchema: {
          type: "object",
          properties: {
            workspacePath: {
              type: "string",
              description: "Optional directory inside an open workspace folder (defaults to the first workspace root).",
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "mpy_unmount_workspace",
        description:
          "Unmount the live-mounted local workspace (/remote) from the connected MicroPython board and restore CWD to '/'.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: "mpy_mip_install",
        description:
          "Install a MicroPython package or driver over USB into /lib (or a custom target directory) via mpremote mip — e.g. 'ssd1306', 'umqtt.simple', or 'github:user/repo/package.json'. No Wi-Fi required on the board. Use after ImportError to install missing libraries.",
        inputSchema: {
          type: "object",
          properties: {
            package: {
              type: "string",
              description:
                "Package name, pkg@version, or github:... URL (e.g. 'ssd1306', 'umqtt.simple').",
            },
            target: {
              type: "string",
              description: "Destination directory on board (defaults to '/lib').",
            },
            index: {
              type: "string",
              description: "Optional custom mip package index URL.",
            },
            mpy: {
              type: "boolean",
              description: "Prefer precompiled .mpy bytecode when available (default true).",
            },
            timeoutMs: {
              type: "number",
              description: "Installation timeout in milliseconds (5000..300000, default 120000).",
            },
            forceStop: {
              type: "boolean",
              description: "Interrupt any currently running script before installing (default false).",
            },
          },
          required: ["package"],
          additionalProperties: false,
        },
      },
    ];
  }

  public async callTool(name: string, rawArgs: Record<string, unknown> = {}): Promise<McpToolResult> {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    try {
      switch (name) {
        case "mpy_status":
          return await this.handleStatus();
        case "mpy_list_ports":
          return await this.handleListPorts(args);
        case "mpy_connect":
          return await this.withBoardOpLock(() => this.handleConnect(args));
        case "mpy_disconnect":
          return await this.handleDisconnect();
        case "mpy_run_code":
          return await this.withBoardOpLock(() => this.handleRunCode(args));
        case "mpy_read_repl":
          return await this.handleReadRepl(args);
        case "mpy_interrupt":
          return await this.handleInterrupt();
        case "mpy_reset":
          return await this.withBoardOpLock(() => this.handleReset(args));
        case "mpy_list_files":
          return await this.withBoardOpLock(() => this.handleListFiles(args));
        case "mpy_read_file":
          return await this.withBoardOpLock(() => this.handleReadFile(args));
        case "mpy_write_file":
          return await this.withBoardOpLock(() => this.handleWriteFile(args));
        case "mpy_delete_file":
          return await this.withBoardOpLock(() => this.handleDeleteFile(args));
        case "mpy_sync_project":
          return await this.withBoardOpLock(() => this.handleSyncProject(args));
        case "mpy_mount_workspace":
          return await this.withBoardOpLock(() => this.handleMountWorkspace(args));
        case "mpy_unmount_workspace":
          return await this.withBoardOpLock(() => this.handleUnmountWorkspace());
        case "mpy_mip_install":
          return await this.withBoardOpLock(() => this.handleMipInstall(args));
        default:
          return jsonResult({ error: `Unknown MCP tool '${name}'.` }, true);
      }
    } catch (err) {
      return jsonResult({ error: errorMessage(err) }, true);
    }
  }

  private isAnyScriptRunning(): boolean {
    return this.deps.isScriptRunning() || this.isExecRunning;
  }

  private async ensureAllScriptsStopped(forceStop: boolean, action: string): Promise<McpToolResult | null> {
    if (!this.isAnyScriptRunning()) {
      return null;
    }
    if (!forceStop) {
      return jsonResult(
        {
          error: `A script is currently running on ${this.deps.bridge.currentPort ?? "the board"} (${action} blocked). Call mpy_interrupt first or pass forceStop=true.`,
        },
        true
      );
    }
    await this.stopMcpExec();
    await this.deps.stopRunningScript();
    return null;
  }

  private ensureConnectedIdle(action: string): McpToolResult | null {
    const port = this.deps.bridge.currentPort;
    if (!port || this.deps.bridge.connectionState === "offline") {
      return jsonResult(
        {
          error: `No MicroPython board is connected (${action} failed). Call mpy_list_ports and mpy_connect first.`,
        },
        true
      );
    }
    if (this.isAnyScriptRunning()) {
      return jsonResult(
        {
          error: `A script is currently running on ${port}. Call mpy_interrupt before ${action}.`,
        },
        true
      );
    }
    return null;
  }

  private async handleStatus(): Promise<McpToolResult> {
    const bridge = this.deps.bridge;
    const port = bridge.currentPort;
    const state = bridge.connectionState;
    const connected = Boolean(port && state !== "offline");
    const running = this.isAnyScriptRunning();

    let deviceInfo: DeviceInfo | null = null;
    let stats: DeviceStats | null = null;

    if (connected && state === "idle" && !running) {
      try {
        deviceInfo = await bridge.getDeviceInfo();
      } catch {
        // non-fatal if busy/transient
      }
      try {
        stats = await bridge.getDeviceStats();
      } catch {
        // non-fatal
      }
    }

    return jsonResult({
      connected,
      state,
      port,
      isScriptRunning: running,
      workspaceRoots: this.deps.getWorkspaceRoots(),
      mount: bridge.mountState ?? { mounted: false, localPath: null, mountPoint: "/remote" },
      ...(deviceInfo ? { deviceInfo } : {}),
      ...(stats ? { stats } : {}),
    });
  }

  private async handleListPorts(args: Record<string, unknown>): Promise<McpToolResult> {
    const includeMock =
      typeof args.includeMock === "boolean" ? args.includeMock : this.deps.getIncludeMockDevice();
    const ports = await this.deps.bridge.listPorts(includeMock);
    return jsonResult({ ports });
  }

  private async handleConnect(args: Record<string, unknown>): Promise<McpToolResult> {
    const forceStop = typeof args.forceStop === "boolean" ? args.forceStop : true;
    const hasExplicitBaudrate =
      typeof args.baudrate === "number" && Number.isFinite(args.baudrate) && args.baudrate > 0;
    let targetPort = typeof args.port === "string" ? args.port.trim() : "";

    if (
      !targetPort &&
      this.deps.bridge.currentPort &&
      this.deps.bridge.connectionState !== "offline"
    ) {
      targetPort = this.deps.bridge.currentPort;
    }

    if (!targetPort) {
      const ports = await this.deps.bridge.listPorts(this.deps.getIncludeMockDevice());
      const realPorts = ports.filter((p) => !p.isMock);
      if (realPorts.length === 1) {
        targetPort = realPorts[0].port;
      } else if (ports.length === 1) {
        targetPort = ports[0].port;
      } else if (ports.length === 0) {
        return jsonResult(
          { error: "No MicroPython serial ports detected. Check USB cable/drivers or enable mock device." },
          true
        );
      } else {
        return jsonResult(
          {
            error: "Multiple ports available; specify 'port' explicitly.",
            ports,
          },
          true
        );
      }
    }

    if (
      this.deps.bridge.currentPort &&
      this.deps.bridge.connectionState !== "offline" &&
      isSameSerialPort(this.deps.bridge.currentPort, targetPort) &&
      !hasExplicitBaudrate
    ) {
      const blocked = await this.ensureAllScriptsStopped(forceStop, "reusing device connection");
      if (blocked) {
        return blocked;
      }
      const info = await this.deps.bridge.getDeviceInfo();
      return jsonResult({
        connected: true,
        alreadyConnected: true,
        info,
        mount: this.deps.bridge.mountState ?? { mounted: false, localPath: null, mountPoint: "/remote" },
      });
    }

    if (this.deps.bridge.currentPort) {
      const blocked = await this.ensureAllScriptsStopped(forceStop, "switching device connection");
      if (blocked) {
        return blocked;
      }
    }

    const baudrate = hasExplicitBaudrate
      ? Math.floor(args.baudrate as number)
      : this.deps.getDefaultBaudrate();

    await this.deps.bridge.connect(targetPort, baudrate);
    const info = await this.deps.bridge.getDeviceInfo();
    await this.deps.onConnected?.(info);
    return jsonResult({ connected: true, info });
  }

  private async handleDisconnect(): Promise<McpToolResult> {
    const prevPort = this.deps.bridge.currentPort;
    if (this.isAnyScriptRunning()) {
      await this.stopMcpExec();
      await this.deps.stopRunningScript();
    }
    await this.deps.bridge.disconnect();
    this.mcpExecPromise = null;
    this.deps.onDisconnected?.();
    return jsonResult({ disconnected: true, previousPort: prevPort });
  }

  private resolveRunSource(args: Record<string, unknown>): {
    code?: string;
    filePath?: string;
    error?: McpToolResult;
  } {
    const hasCode = typeof args.code === "string";
    const hasFile = typeof args.filePath === "string" && args.filePath.trim().length > 0;
    if (hasCode === hasFile) {
      return {
        error: jsonResult(
          { error: "Provide exactly one of 'code' or 'filePath'." },
          true
        ),
      };
    }
    return {
      code: hasCode ? (args.code as string) : undefined,
      filePath: hasFile ? (args.filePath as string).trim() : undefined,
    };
  }

  private async loadSourceForRun(
    codeArg: string | undefined,
    filePathArg: string | undefined
  ): Promise<{ label: string; source: string; localFilePath?: string } | { error: McpToolResult }> {
    if (typeof codeArg === "string") {
      return { label: "<mcp-inline>", source: codeArg };
    }
    const rawFile = filePathArg!;
    if (rawFile.startsWith("board:")) {
      const boardPath = normalizeBoardPath(rawFile.slice("board:".length));
      const buf = await this.deps.bridge.readFile(boardPath);
      return { label: `board:${boardPath}`, source: buf.toString("utf-8") };
    }

    const roots = this.deps.getWorkspaceRoots();
    const resolved = path.isAbsolute(rawFile)
      ? path.resolve(rawFile)
      : roots.length > 0
        ? path.resolve(roots[0], rawFile)
        : path.resolve(rawFile);

    if (roots.length > 0 && !roots.some((r) => isPathInsideRoot(resolved, r))) {
      return {
        error: jsonResult(
          {
            error: `Access denied: '${rawFile}' resolves outside open workspace folders.`,
            workspaceRoots: roots,
          },
          true
        ),
      };
    }

    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return {
        error: jsonResult({ error: `Workspace file not found: ${resolved}` }, true),
      };
    }

    const source = fs.readFileSync(resolved, "utf-8");
    return { label: path.basename(resolved), source, localFilePath: resolved };
  }

  private async handleRunCode(args: Record<string, unknown>): Promise<McpToolResult> {
    const bridge = this.deps.bridge;
    if (!bridge.currentPort || bridge.connectionState === "offline") {
      return jsonResult(
        {
          error: "No MicroPython board is connected. Call mpy_list_ports and mpy_connect first.",
        },
        true
      );
    }

    const parsed = this.resolveRunSource(args);
    if (parsed.error) {
      return parsed.error;
    }

    const forceStop = typeof args.forceStop === "boolean" ? args.forceStop : true;
    const blocked = await this.ensureAllScriptsStopped(forceStop, "running code");
    if (blocked) {
      return blocked;
    }

    const loaded = await this.loadSourceForRun(parsed.code, parsed.filePath);
    if ("error" in loaded) {
      return loaded.error;
    }

    const rawTimeout =
      typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
        ? Math.floor(args.timeoutMs)
        : 15000;
    const timeoutMs = Math.min(120000, Math.max(500, rawTimeout));
    const softReset =
      typeof args.softReset === "boolean" ? args.softReset : this.deps.getDefaultSoftReset();
    const interruptOnTimeout =
      typeof args.interruptOnTimeout === "boolean" ? args.interruptOnTimeout : true;

    const runPort = bridge.currentPort;
    if (!runPort) {
      return jsonResult({ error: "Device disconnected before execution started." }, true);
    }

    const sysPathPrepend =
      loaded.localFilePath && bridge.mountState?.mounted
        ? resolveMountedSubdirPath(
            loaded.localFilePath,
            bridge.mountState.localPath,
            bridge.mountState.mountPoint
          )
        : undefined;

    const executeAttempt = async (useSoftReset: boolean): Promise<McpToolResult> => {
      let streamedStdout = "";
      let streamedTruncated = false;
      let finished = false;
      const start = Date.now();

      const onExecOutput = (chunk: string): void => {
        streamedStdout += chunk;
        if (streamedStdout.length > MAX_MCP_OUTPUT_CHARS) {
          streamedStdout = capOutputTail(streamedStdout).text;
          streamedTruncated = true;
        }
        this.deps.onRunOutput?.(chunk);
      };

      this.deps.onRunStart?.(loaded.label, runPort);
      bridge.on("execOutput", onExecOutput);

      const execPromise = bridge.execCode(loaded.source, 0, useSoftReset, sysPathPrepend);
      this.mcpExecPromise = execPromise;

      const cleanup = (): void => {
        if (!finished) {
          finished = true;
          bridge.off("execOutput", onExecOutput);
        }
        if (this.mcpExecPromise === execPromise) {
          this.mcpExecPromise = null;
        }
      };

      const raceResult = await Promise.race([
        execPromise.then(
          (res) => ({ kind: "done" as const, res }),
          (err) => ({ kind: "error" as const, err })
        ),
        sleep(timeoutMs).then(() => ({ kind: "timeout" as const })),
      ]);

      if (raceResult.kind === "done") {
        cleanup();
        const elapsedMs = Date.now() - start;
        const cappedOut = capOutputTail(raceResult.res.stdout || streamedStdout);
        const cappedErr = capOutputTail(raceResult.res.stderr || "");
        const stdoutTruncated = cappedOut.truncated || (!raceResult.res.stdout && streamedTruncated);
        const stderrTruncated = cappedErr.truncated;
        const hasTraceback = Boolean(cappedErr.text.trim());
        this.deps.onRunEnd?.({
          label: loaded.label,
          stdout: cappedOut.text,
          stderr: cappedErr.text,
          elapsedMs,
          timedOut: false,
          interrupted: false,
          stillRunning: false,
        });
        return jsonResult({
          ok: !hasTraceback,
          port: runPort,
          label: loaded.label,
          elapsedMs,
          timedOut: false,
          interrupted: false,
          stillRunning: false,
          hasTraceback,
          stdout: cappedOut.text,
          stderr: cappedErr.text,
          ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
          ...(stderrTruncated ? { stderrTruncated: true } : {}),
        });
      }

      if (raceResult.kind === "error") {
        cleanup();
        const elapsedMs = Date.now() - start;
        const cappedOut = capOutputTail(streamedStdout);
        this.deps.onRunEnd?.({
          label: loaded.label,
          stdout: cappedOut.text,
          stderr: errorMessage(raceResult.err),
          elapsedMs,
          timedOut: false,
          interrupted: false,
          stillRunning: false,
        });
        throw raceResult.err;
      }

      // Timed out
      if (interruptOnTimeout) {
        try {
          await bridge.interrupt();
        } catch {
          // ignore interrupt error while settling
        }
        const settled = await Promise.race([
          execPromise.then(
            (res) => ({ kind: "done" as const, res }),
            (err) => ({ kind: "error" as const, err })
          ),
          sleep(2500).then(() => ({ kind: "stuck" as const })),
        ]);
        const elapsedMs = Date.now() - start;
        if (settled.kind === "stuck") {
          if (!finished) {
            finished = true;
            bridge.off("execOutput", onExecOutput);
          }
          // Keep mcpExecPromise set until the underlying execPromise actually settles,
          // because the Python serial worker is still blocked inside exec/run.
          void execPromise.then(
            (res) => {
              if (this.mcpExecPromise === execPromise) {
                this.mcpExecPromise = null;
              }
              const doneOut = capOutputTail(res.stdout || streamedStdout);
              const doneErr = capOutputTail(res.stderr || "");
              this.deps.onRunEnd?.({
                label: loaded.label,
                stdout: doneOut.text,
                stderr: doneErr.text,
                elapsedMs: Date.now() - start,
                timedOut: false,
                interrupted: true,
                stillRunning: false,
              });
            },
            () => {
              if (this.mcpExecPromise === execPromise) {
                this.mcpExecPromise = null;
              }
              const doneOut = capOutputTail(streamedStdout);
              this.deps.onRunEnd?.({
                label: loaded.label,
                stdout: doneOut.text,
                stderr: "",
                elapsedMs: Date.now() - start,
                timedOut: false,
                interrupted: true,
                stillRunning: false,
              });
            }
          );
          const cappedOut = capOutputTail(streamedStdout);
          this.deps.onRunEnd?.({
            label: loaded.label,
            stdout: cappedOut.text,
            stderr: "",
            elapsedMs,
            timedOut: true,
            interrupted: false,
            stillRunning: true,
          });
          return jsonResult({
            ok: false,
            port: runPort,
            label: loaded.label,
            elapsedMs,
            timedOut: true,
            interrupted: false,
            stillRunning: true,
            hasTraceback: false,
            stdout: cappedOut.text,
            stderr: "",
            ...(cappedOut.truncated || streamedTruncated ? { stdoutTruncated: true } : {}),
            note: "Ctrl+C did not stop the board within 2500ms; the serial worker is still busy. Call mpy_disconnect to force-recover the connection.",
          });
        }
        cleanup();
        const rawOut =
          settled.kind === "done" ? settled.res.stdout || streamedStdout : streamedStdout;
        const rawErr = settled.kind === "done" ? settled.res.stderr || "" : "";
        const cappedOut = capOutputTail(rawOut);
        const cappedErr = capOutputTail(rawErr);
        const stdoutTruncated =
          cappedOut.truncated ||
          ((settled.kind !== "done" || !settled.res.stdout) && streamedTruncated);
        this.deps.onRunEnd?.({
          label: loaded.label,
          stdout: cappedOut.text,
          stderr: cappedErr.text,
          elapsedMs,
          timedOut: true,
          interrupted: true,
          stillRunning: false,
        });
        return jsonResult({
          ok: false,
          port: runPort,
          label: loaded.label,
          elapsedMs,
          timedOut: true,
          interrupted: true,
          stillRunning: false,
          hasTraceback: Boolean(cappedErr.text.trim()),
          stdout: cappedOut.text,
          stderr: cappedErr.text,
          ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
          ...(cappedErr.truncated ? { stderrTruncated: true } : {}),
          note: "Script exceeded timeoutMs and was interrupted with Ctrl+C.",
        });
      }

      // Leave running in background (interruptOnTimeout: false)
      void execPromise.then(
        (res) => {
          cleanup();
          const cappedOut = capOutputTail(res.stdout || streamedStdout);
          const cappedErr = capOutputTail(res.stderr || "");
          this.deps.onRunEnd?.({
            label: loaded.label,
            stdout: cappedOut.text,
            stderr: cappedErr.text,
            elapsedMs: Date.now() - start,
            timedOut: false,
            interrupted: false,
            stillRunning: false,
          });
        },
        () => {
          cleanup();
          const cappedOut = capOutputTail(streamedStdout);
          this.deps.onRunEnd?.({
            label: loaded.label,
            stdout: cappedOut.text,
            stderr: "",
            elapsedMs: Date.now() - start,
            timedOut: false,
            interrupted: true,
            stillRunning: false,
          });
        }
      );

      const cappedBgOut = capOutputTail(streamedStdout);
      return jsonResult({
        ok: true,
        port: runPort,
        label: loaded.label,
        elapsedMs: Date.now() - start,
        timedOut: true,
        interrupted: false,
        stillRunning: true,
        hasTraceback: false,
        stdout: cappedBgOut.text,
        stderr: "",
        ...(cappedBgOut.truncated || streamedTruncated ? { stdoutTruncated: true } : {}),
        note: "Script is still running on the board. Call mpy_read_repl to inspect live output or mpy_interrupt to stop it.",
      });
    };

    try {
      return await executeAttempt(softReset);
    } catch (err) {
      if (
        !softReset &&
        err instanceof BridgeRpcError &&
        err.code === UART_INTERFERENCE_RPC_CODE
      ) {
        this.deps.log?.("[mcp] UART interference detected; retrying mpy_run_code with softReset=true");
        return await executeAttempt(true);
      }
      throw err;
    }
  }

  private async handleReadRepl(args: Record<string, unknown>): Promise<McpToolResult> {
    const rawWait =
      typeof args.waitMs === "number" && Number.isFinite(args.waitMs) ? Math.floor(args.waitMs) : 0;
    const waitMs = Math.min(10000, Math.max(0, rawWait));
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    const maxLines =
      typeof args.maxLines === "number" && Number.isFinite(args.maxLines)
        ? Math.floor(args.maxLines)
        : 100;
    const recent = this.deps.replBuffer.getRecent({ maxLines });
    if (args.clear === true) {
      this.deps.replBuffer.clear();
    }
    return jsonResult({
      port: this.deps.bridge.currentPort,
      isScriptRunning: this.isAnyScriptRunning(),
      output: recent.text,
      totalLines: recent.totalLines,
      truncated: recent.truncated,
    });
  }

  private async handleInterrupt(): Promise<McpToolResult> {
    const port = this.deps.bridge.currentPort;
    if (!port || this.deps.bridge.connectionState === "offline") {
      return jsonResult({ error: "No MicroPython board is connected." }, true);
    }
    await this.deps.bridge.interrupt();
    await this.stopMcpExec();
    await this.deps.stopRunningScript();
    return jsonResult({ ok: true, port });
  }

  private async handleReset(args: Record<string, unknown>): Promise<McpToolResult> {
    const port = this.deps.bridge.currentPort;
    if (!port || this.deps.bridge.connectionState === "offline") {
      return jsonResult({ error: "No MicroPython board is connected." }, true);
    }
    if (this.isAnyScriptRunning()) {
      await this.stopMcpExec();
      await this.deps.stopRunningScript();
    }
    const mode = args.mode === "hard" ? "hard" : "soft";
    const skipMain = typeof args.skipMain === "boolean" ? args.skipMain : true;
    if (mode === "hard") {
      await this.deps.bridge.hardReset();
    } else {
      await this.deps.bridge.softReset(skipMain);
    }
    return jsonResult({ ok: true, mode, skipMain: mode === "soft" ? skipMain : false, port });
  }

  private async handleListFiles(args: Record<string, unknown>): Promise<McpToolResult> {
    const blocked = this.ensureConnectedIdle("listing board files");
    if (blocked) {
      return blocked;
    }
    const rootPath = normalizeBoardPath(typeof args.path === "string" ? args.path : "/");
    const recursive = args.recursive === true;

    if (!recursive) {
      const entries = await this.deps.bridge.listDir(rootPath);
      return jsonResult({ path: rootPath, entries });
    }

    const collected: DeviceFileEntry[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 10) {
        return;
      }
      const entries = await this.deps.bridge.listDir(dir);
      for (const entry of entries) {
        collected.push(entry);
        if (entry.isDir) {
          await walk(entry.path, depth + 1);
        }
      }
    };
    await walk(rootPath, 0);
    return jsonResult({ path: rootPath, recursive: true, entries: collected });
  }

  private async handleReadFile(args: Record<string, unknown>): Promise<McpToolResult> {
    const blocked = this.ensureConnectedIdle("reading a board file");
    if (blocked) {
      return blocked;
    }
    if (typeof args.path !== "string" || !args.path.trim()) {
      return jsonResult({ error: "'path' is required." }, true);
    }
    const boardPath = normalizeBoardPath(args.path);
    const buf = await this.deps.bridge.readFile(boardPath);
    return jsonResult({
      path: boardPath,
      size: buf.length,
      content: buf.toString("utf-8"),
    });
  }

  private async handleWriteFile(args: Record<string, unknown>): Promise<McpToolResult> {
    const blocked = this.ensureConnectedIdle("writing a board file");
    if (blocked) {
      return blocked;
    }
    if (typeof args.path !== "string" || !args.path.trim()) {
      return jsonResult({ error: "'path' is required." }, true);
    }
    if (typeof args.content !== "string") {
      return jsonResult({ error: "'content' must be a string." }, true);
    }
    const boardPath = normalizeBoardPath(args.path);
    if (boardPath === "/") {
      return jsonResult({ error: "Cannot write directly to '/'." }, true);
    }

    const parentDir = path.posix.dirname(boardPath);
    if (parentDir && parentDir !== "/") {
      const parts = parentDir.split("/").filter(Boolean);
      let cur = "";
      for (const part of parts) {
        cur += `/${part}`;
        try {
          await this.deps.bridge.mkdir(cur);
        } catch {
          // ignore if directory already exists
        }
      }
    }

    const buf = Buffer.from(args.content, "utf-8");
    const res = await this.deps.bridge.writeFile(boardPath, buf);
    this.deps.onBoardMutated?.();
    return jsonResult({ ok: res.ok, path: boardPath, bytes: res.bytes });
  }

  private async handleDeleteFile(args: Record<string, unknown>): Promise<McpToolResult> {
    const blocked = this.ensureConnectedIdle("deleting a board path");
    if (blocked) {
      return blocked;
    }
    if (typeof args.path !== "string" || !args.path.trim()) {
      return jsonResult({ error: "'path' is required." }, true);
    }
    const boardPath = normalizeBoardPath(args.path);
    if (boardPath === "/") {
      return jsonResult({ error: "Cannot delete root directory '/'." }, true);
    }

    const parentDir = path.posix.dirname(boardPath) || "/";
    const entries = await this.deps.bridge.listDir(parentDir);
    const entry = entries.find((e) => e.path === boardPath);
    if (!entry) {
      return jsonResult({ error: `Path not found on board: ${boardPath}` }, true);
    }
    if (entry.isDir && args.recursive !== true) {
      return jsonResult(
        {
          error: `'${boardPath}' is a directory. Pass recursive=true to delete it and all its contents.`,
        },
        true
      );
    }

    await this.deps.bridge.removeFile(boardPath);
    this.deps.onBoardPathRemoved?.(boardPath);
    this.deps.onBoardMutated?.();
    return jsonResult({ ok: true, path: boardPath, wasDir: entry.isDir });
  }

  private async handleSyncProject(args: Record<string, unknown>): Promise<McpToolResult> {
    const blocked = this.ensureConnectedIdle("syncing project to board");
    if (blocked) {
      return blocked;
    }
    const roots = this.deps.getWorkspaceRoots();
    if (roots.length === 0) {
      return jsonResult({ error: "No local workspace folder is open." }, true);
    }

    let targetRoot = roots[0];
    if (typeof args.workspacePath === "string" && args.workspacePath.trim()) {
      const requested = path.resolve(args.workspacePath.trim());
      if (!roots.some((r) => isPathInsideRoot(requested, r))) {
        return jsonResult(
          {
            error: `Access denied: '${args.workspacePath}' is outside open workspace folders.`,
            workspaceRoots: roots,
          },
          true
        );
      }
      if (!fs.existsSync(requested) || !fs.statSync(requested).isDirectory()) {
        return jsonResult({ error: `Workspace directory not found: ${requested}` }, true);
      }
      targetRoot = requested;
    }

    const stats = await syncProjectToBoard(this.deps.bridge, targetRoot);
    this.deps.onBoardMutated?.();
    return jsonResult({
      ok: true,
      workspacePath: targetRoot,
      transferred: stats.transferred,
      skipped: stats.skipped,
    });
  }

  private async handleMountWorkspace(args: Record<string, unknown>): Promise<McpToolResult> {
    const blocked = this.ensureConnectedIdle("mounting workspace");
    if (blocked) {
      return blocked;
    }
    const roots = this.deps.getWorkspaceRoots();
    if (roots.length === 0) {
      return jsonResult({ error: "No local workspace folder is open." }, true);
    }

    let targetRoot = roots[0];
    if (typeof args.workspacePath === "string" && args.workspacePath.trim()) {
      const requested = path.resolve(args.workspacePath.trim());
      if (!roots.some((r) => isPathInsideRoot(requested, r))) {
        return jsonResult(
          {
            error: `Access denied: '${args.workspacePath}' is outside open workspace folders.`,
            workspaceRoots: roots,
          },
          true
        );
      }
      if (!fs.existsSync(requested) || !fs.statSync(requested).isDirectory()) {
        return jsonResult({ error: `Workspace directory not found: ${requested}` }, true);
      }
      targetRoot = requested;
    }

    const mountState = await this.deps.bridge.mountWorkspace(targetRoot);
    this.deps.onMountChanged?.();
    return jsonResult({ ok: true, ...mountState });
  }

  private async handleUnmountWorkspace(): Promise<McpToolResult> {
    const blocked = this.ensureConnectedIdle("unmounting workspace");
    if (blocked) {
      return blocked;
    }
    const mountState = await this.deps.bridge.unmountWorkspace();
    this.deps.onMountChanged?.();
    return jsonResult({ ok: true, ...mountState });
  }

  private async handleMipInstall(args: Record<string, unknown>): Promise<McpToolResult> {
    const forceStop = args.forceStop === true;
    if (forceStop && this.deps.bridge.currentPort) {
      const stopErr = await this.ensureAllScriptsStopped(true, "installing a mip package");
      if (stopErr) {
        return stopErr;
      }
    }

    const blocked = this.ensureConnectedIdle("installing a mip package");
    if (blocked) {
      return blocked;
    }

    if (typeof args.package !== "string" || !args.package.trim()) {
      return jsonResult({ error: "'package' is required." }, true);
    }
    const pkg = args.package.trim();
    if (pkg.includes("://") || /^(?!github:|gitlab:)[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(pkg)) {
      const pkgErr = validateSafeMipUrl(pkg, "package");
      if (pkgErr) {
        return jsonResult({ error: pkgErr }, true);
      }
    }

    const options: MipInstallOptions = {};
    if (typeof args.target === "string" && args.target.trim()) {
      options.target = normalizeBoardPath(args.target);
    }
    if (typeof args.index === "string" && args.index.trim()) {
      const idx = args.index.trim();
      const idxErr = validateSafeMipUrl(idx, "index");
      if (idxErr) {
        return jsonResult({ error: idxErr }, true);
      }
      options.index = idx;
    }
    if (typeof args.mpy === "boolean") {
      options.mpy = args.mpy;
    }

    const rawTimeout =
      typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
        ? Math.floor(args.timeoutMs)
        : 120000;
    const timeoutMs = Math.min(300000, Math.max(5000, rawTimeout));

    const outputLines: string[] = [];
    const onMipOutput = (line: string): void => {
      if (outputLines.length < 200) {
        outputLines.push(line);
      }
      this.deps.log?.(`[mcp mip] ${line}`);
    };

    this.deps.bridge.on("mipOutput", onMipOutput);
    try {
      const res = await this.deps.bridge.mipInstall(pkg, options, timeoutMs);
      this.deps.onBoardMutated?.();
      return jsonResult({
        ok: res.ok,
        package: res.package,
        target: res.target,
        output: outputLines,
      });
    } finally {
      this.deps.bridge.off("mipOutput", onMipOutput);
    }
  }
}
