import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as path from "node:path";
import * as readline from "node:readline";

export const UART_INTERFERENCE_RPC_CODE = -32010;

export class BridgeRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string
  ) {
    super(message);
    this.name = "BridgeRpcError";
  }
}

export interface SerialPortInfo {
  port: string;
  description: string;
  hwid: string;
  manufacturer: string;
  isMock: boolean;
}

export interface DeviceFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
}

export interface DeviceInfo {
  port: string;
  platform: string;
  version: string;
  isMock: boolean;
}

export interface DeviceStats {
  ramFree: number | null;
  ramAlloc: number | null;
  ramTotal: number | null;
  flashTotal: number | null;
  flashFree: number | null;
  flashUsed: number | null;
  freqMhz: number | null;
}

export interface MipInstallOptions {
  target?: string;
  index?: string;
  mpy?: boolean;
}

export interface MipInstallResult {
  ok: boolean;
  package: string;
  target: string;
}

export type DeviceConnectionState = "offline" | "idle" | "busy";

export interface DeviceStateEvent {
  state: DeviceConnectionState;
  port: string | null;
  unexpected?: boolean;
}

export interface MountState {
  mounted: boolean;
  localPath: string | null;
  mountPoint: string;
}

export function resolveMountedSubdirPath(
  localFilePath: string,
  mountedLocalPath: string | null,
  mountPoint = "/remote"
): string | undefined {
  if (!mountedLocalPath || !localFilePath) {
    return undefined;
  }
  const fileDir = path.dirname(path.resolve(localFilePath));
  const mountRoot = path.resolve(mountedLocalPath);
  const rel =
    process.platform === "win32"
      ? path.relative(mountRoot.toLowerCase(), fileDir.toLowerCase())
      : path.relative(mountRoot, fileDir);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  const relOriginal = path.relative(mountRoot, fileDir);
  const posixRel = relOriginal.split(path.sep).filter(Boolean).join("/");
  if (!posixRel) {
    return undefined;
  }
  const baseMount = mountPoint.replace(/\/+$/, "") || "/remote";
  return `${baseMount}/${posixRel}`;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout | null;
  method: string;
}

/**
 * Reusable TypeScript <-> Python mpremote Sidecar bridge over NDJSON / JSON-RPC 2.0.
 * Can be used both inside the VS Code extension and in standalone Node/TS CLI tools.
 */
export class MpremoteBridge extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private state: DeviceConnectionState = "offline";
  private connectedPort: string | null = null;
  private _mountState: MountState = {
    mounted: false,
    localPath: null,
    mountPoint: "/remote",
  };

  private pythonPath: string;
  private readonly bridgeScriptPath: string;

  constructor(pythonPath: string, bridgeScriptPath: string) {
    super();
    this.pythonPath = pythonPath;
    this.bridgeScriptPath = bridgeScriptPath;
  }

  public setPythonPath(pythonPath: string): void {
    this.pythonPath = pythonPath;
  }

  public restart(newPythonPath?: string, reason?: string): void {
    if (newPythonPath) {
      this.pythonPath = newPythonPath;
    }
    this.dispose(reason);
    this.start();
  }

  public get connectionState(): DeviceConnectionState {
    return this.state;
  }

  public get currentPort(): string | null {
    return this.connectedPort;
  }

  public get mountState(): MountState {
    return { ...this._mountState };
  }

  private resetMountStateIfMounted(): void {
    if (this._mountState.mounted || this._mountState.localPath !== null) {
      this._mountState = {
        mounted: false,
        localPath: null,
        mountPoint: "/remote",
      };
      this.emit("mountState", this.mountState);
    }
  }

  public get isRunning(): boolean {
    return this.proc !== null && !this.proc.killed;
  }

  public start(): void {
    if (this.proc) {
      return;
    }

    const proc = spawn(this.pythonPath, ["-u", this.bridgeScriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = proc;

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => this.handleLine(line));

    proc.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8").trimEnd();
      if (text) {
        this.emit("log", text);
      }
    });

    proc.on("error", (err) => {
      if (this.proc !== proc) {
        return;
      }
      this.emit("log", `[bridge] Process error: ${err.message}`);
      this.rejectAllPending(err);
    });

    proc.on("exit", (code, signal) => {
      // Ignore exit events from an older process that was already replaced/disposed
      if (this.proc !== proc) {
        return;
      }
      this.emit("log", `[bridge] Sidecar exited (code=${code}, signal=${signal})`);
      this.proc = null;
      this.state = "offline";
      this.connectedPort = null;
      this.resetMountStateIfMounted();
      this.emit("deviceState", { state: "offline", port: null } satisfies DeviceStateEvent);
      this.rejectAllPending(new Error(`Python sidecar exited unexpectedly (code=${code})`));
      this.emit("exit", { code, signal });
    });
  }

  private ensureStarted(): void {
    if (!this.proc) {
      this.start();
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let msg: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { code?: number; message?: string };
    };

    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.emit("log", `[bridge] Non-JSON stdout ignored: ${trimmed}`);
      return;
    }

    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (!entry) {
        return;
      }
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      this.pending.delete(msg.id);

      if (msg.error) {
        const code = msg.error.code ?? -32000;
        entry.reject(new BridgeRpcError(code, msg.error.message || `RPC error ${code}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.method === "repl/data" && msg.params && typeof msg.params.data === "string") {
      this.emit("replData", msg.params.data);
      return;
    }

    if (msg.method === "exec/output" && msg.params && typeof msg.params.data === "string") {
      this.emit("execOutput", msg.params.data);
      return;
    }

    if (msg.method === "mip/output" && msg.params && typeof msg.params.data === "string") {
      this.emit("mipOutput", msg.params.data);
      return;
    }

    if (msg.method === "device/state" && msg.params) {
      const nextState = (msg.params.state as DeviceConnectionState) || "offline";
      const nextPort = (msg.params.port as string | null) ?? null;
      const unexpected = Boolean(msg.params.unexpected);
      const prevState = this.state;
      const prevPort = this.connectedPort;
      this.state = nextState;
      this.connectedPort = nextState === "offline" ? null : nextPort;
      if (nextState === "offline") {
        this.resetMountStateIfMounted();
      }
      if (prevState !== this.state || prevPort !== this.connectedPort || unexpected) {
        this.emit("deviceState", {
          state: this.state,
          port: nextPort,
          unexpected,
        } satisfies DeviceStateEvent);
      }
      return;
    }

    if (msg.method === "mount/state" && msg.params) {
      this._mountState = {
        mounted: Boolean(msg.params.mounted),
        localPath: (msg.params.localPath as string | null) ?? null,
        mountPoint:
          typeof msg.params.mountPoint === "string" ? msg.params.mountPoint : "/remote",
      };
      this.emit("mountState", this.mountState);
    }
  }

  public request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15000
  ): Promise<T> {
    this.ensureStarted();
    const proc = this.proc;
    if (!proc || !proc.stdin.writable) {
      return Promise.reject(new Error("Sidecar process stdin is not writable."));
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`RPC timeout (${timeoutMs}ms) calling '${method}'`));
            }, timeoutMs)
          : null;

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        method,
      });

      const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      proc.stdin.write(frame, (err) => {
        if (err) {
          if (timer) {
            clearTimeout(timer);
          }
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  public notify(method: string, params: Record<string, unknown> = {}): void {
    this.ensureStarted();
    if (!this.proc || !this.proc.stdin.writable) {
      return;
    }
    const frame = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    this.proc.stdin.write(frame);
  }

  // Typed convenience methods
  public async listPorts(includeMock = true): Promise<SerialPortInfo[]> {
    const res = await this.request<{ ports: SerialPortInfo[] }>("ports/list", { includeMock });
    return res.ports;
  }

  public async connect(port: string, baudrate = 115200): Promise<{ connected: boolean; port: string }> {
    const res = await this.request<{ connected: boolean; port: string }>("device/connect", {
      port,
      baudrate,
    });
    this.connectedPort = res.port;
    return res;
  }

  public async disconnect(timeoutMs = 5000): Promise<void> {
    if (!this.proc) {
      const wasConnected = this.connectedPort !== null || this.state !== "offline";
      this.connectedPort = null;
      this.state = "offline";
      this.resetMountStateIfMounted();
      if (wasConnected) {
        this.emit("deviceState", { state: "offline", port: null } satisfies DeviceStateEvent);
      }
      return;
    }
    try {
      const res = await this.request<{ disconnected?: boolean; workerStuck?: boolean }>(
        "device/disconnect",
        {},
        timeoutMs
      );
      const wasConnected = this.connectedPort !== null || this.state !== "offline";
      this.connectedPort = null;
      this.state = "offline";
      this.resetMountStateIfMounted();
      if (wasConnected) {
        this.emit("deviceState", { state: "offline", port: null } satisfies DeviceStateEvent);
      }
      if (res?.workerStuck) {
        this.emit(
          "log",
          "[bridge] Sidecar worker remained stuck after disconnect; restarting sidecar to release serial port."
        );
        this.restart(undefined, "Disconnected (restarted sidecar to recover stuck serial worker)");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emit(
        "log",
        `[bridge] Graceful disconnect failed (${msg}); force-restarting sidecar to release serial port.`
      );
      this.restart(undefined, "Disconnected (restarted sidecar after disconnect timeout)");
    }
  }

  public getDeviceInfo(): Promise<DeviceInfo> {
    return this.request<DeviceInfo>("device/info");
  }

  public getDeviceStats(): Promise<DeviceStats> {
    return this.request<DeviceStats>("device/stats");
  }

  public async listDir(path = "/"): Promise<DeviceFileEntry[]> {
    const res = await this.request<{ entries: DeviceFileEntry[] }>("fs/ls", { path });
    return res.entries;
  }

  public async readFile(path: string, timeoutMs = 30000): Promise<Buffer> {
    const res = await this.request<{ contentBase64: string }>("fs/read", { path }, timeoutMs);
    return Buffer.from(res.contentBase64, "base64");
  }

  public async writeFile(
    path: string,
    content: Buffer,
    timeoutMs = 30000
  ): Promise<{ ok: boolean; bytes: number }> {
    return this.request<{ ok: boolean; bytes: number }>(
      "fs/write",
      {
        path,
        contentBase64: content.toString("base64"),
      },
      timeoutMs
    );
  }

  public async removeFile(path: string): Promise<void> {
    await this.request("fs/rm", { path });
  }

  public async renameFile(oldPath: string, newPath: string): Promise<void> {
    await this.request("fs/rename", { oldPath, newPath });
  }

  public async mkdir(path: string): Promise<void> {
    await this.request("fs/mkdir", { path });
  }

  public async hashFile(path: string): Promise<{ exists: boolean; sha256: string | null }> {
    return this.request<{ exists: boolean; sha256: string | null }>("fs/hash", { path });
  }

  public execCode(
    code: string,
    timeoutMs = 0,
    softReset = false,
    sysPathPrepend?: string
  ): Promise<{ stdout: string; stderr: string }> {
    const params: Record<string, unknown> = { code, softReset };
    if (sysPathPrepend) {
      params.sysPathPrepend = sysPathPrepend;
    }
    return this.request<{ stdout: string; stderr: string }>("exec/run", params, timeoutMs);
  }

  public async mountWorkspace(
    localPath: string,
    unsafeLinks = false,
    timeoutMs = 20000
  ): Promise<MountState> {
    const res = await this.request<MountState>(
      "mount/start",
      { path: localPath, unsafeLinks },
      timeoutMs
    );
    this._mountState = {
      mounted: Boolean(res.mounted),
      localPath: res.localPath ?? null,
      mountPoint: res.mountPoint || "/remote",
    };
    return this.mountState;
  }

  public async unmountWorkspace(timeoutMs = 15000): Promise<MountState> {
    const res = await this.request<MountState>("mount/stop", {}, timeoutMs);
    this._mountState = {
      mounted: Boolean(res.mounted),
      localPath: res.localPath ?? null,
      mountPoint: res.mountPoint || "/remote",
    };
    return this.mountState;
  }

  public async getMountStatus(): Promise<MountState> {
    const res = await this.request<MountState>("mount/status");
    this._mountState = {
      mounted: Boolean(res.mounted),
      localPath: res.localPath ?? null,
      mountPoint: res.mountPoint || "/remote",
    };
    return this.mountState;
  }

  public mipInstall(
    pkg: string,
    options: MipInstallOptions = {},
    timeoutMs = 120000
  ): Promise<MipInstallResult> {
    const params: Record<string, unknown> = { package: pkg };
    if (options.target) {
      params.target = options.target;
    }
    if (options.index) {
      params.index = options.index;
    }
    if (typeof options.mpy === "boolean") {
      params.mpy = options.mpy;
    }
    return this.request<MipInstallResult>("mip/install", params, timeoutMs);
  }

  public softReset(skipMain = false): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>("device/softReset", { skipMain });
  }

  public hardReset(): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>("device/hardReset");
  }

  public interrupt(): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>("device/interrupt", {}, 5000);
  }

  public writeRepl(data: string): void {
    this.notify("repl/write", { data });
  }

  public dispose(reason = "Bridge disposed"): void {
    const proc = this.proc;
    const wasConnected = this.connectedPort !== null || this.state !== "offline";
    this.proc = null;
    this.state = "offline";
    this.connectedPort = null;
    this.resetMountStateIfMounted();
    if (wasConnected) {
      this.emit("deviceState", { state: "offline", port: null } satisfies DeviceStateEvent);
    }
    this.rejectAllPending(new Error(reason));
    if (proc) {
      try {
        proc.stdin.end();
        proc.kill();
      } catch {
        // ignore
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      entry.reject(err);
    }
    this.pending.clear();
  }
}
