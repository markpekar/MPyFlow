import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { MpremoteBridge } from "../bridge/MpremoteBridge";
import { ManagedEnvironment } from "../env/EnvironmentManager";
import { UartRecoveryCancelledError } from "../execution/ExecutionController";

export function normalizeFsKey(fsPath: string): string {
  const resolved = path.resolve(fsPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export interface BoardCacheDeps {
  getCurrentEnv: () => ManagedEnvironment | undefined;
  isScriptRunning: () => boolean;
  confirmStopRunningScript: (actionDescription: string, confirmLabel?: string) => Promise<boolean>;
  onBoardFilesChanged: () => void;
  runWithUartRecovery?: <T>(actionDescription: string, operation: () => PromiseLike<T>) => Promise<T>;
}

/**
 * Manages the local file:// shadow cache of board files (`globalStorage/board-cache/<port>/...`)
 * so Pylance semantic highlighting & MicroPython IntelliSense work natively, and auto-uploads on Ctrl+S.
 */
export class BoardCacheManager {
  private readonly boardCacheRoot: string;
  private readonly boardCacheToRemote = new Map<string, string>();

  constructor(
    globalStoragePath: string,
    private readonly bridge: MpremoteBridge,
    private readonly deps: BoardCacheDeps
  ) {
    this.boardCacheRoot = path.join(globalStoragePath, "board-cache");
  }

  public writePyrightConfig(env: ManagedEnvironment): void {
    try {
      fs.mkdirSync(this.boardCacheRoot, { recursive: true });
      const normStubs = env.stubsDir.replace(/\\/g, "/");
      const pyrightCfg = {
        stubPath: normStubs,
        extraPaths: [normStubs],
        reportMissingModuleSource: "none",
      };
      fs.writeFileSync(
        path.join(this.boardCacheRoot, "pyrightconfig.json"),
        JSON.stringify(pyrightCfg, null, 2) + "\n",
        "utf-8"
      );
    } catch {
      // ignore if storage root is read-only
    }
  }

  private getPortDir(port: string): string {
    const safePortDir = port.replace(/[^a-zA-Z0-9._-]/g, "_");
    return path.join(this.boardCacheRoot, safePortDir);
  }

  public getCachePath(
    remotePath: string
  ): { cleanRemote: string; localCachePath: string } | null {
    if (!this.bridge.currentPort) {
      return null;
    }
    const cleanRemote = remotePath.startsWith("/") ? remotePath : `/${remotePath}`;
    const relSegments = cleanRemote.split("/").filter(Boolean);
    return {
      cleanRemote,
      localCachePath: path.join(this.getPortDir(this.bridge.currentPort), ...relSegments),
    };
  }

  public isFileCached(remotePath: string): boolean {
    const resolved = this.getCachePath(remotePath);
    if (!resolved) {
      return false;
    }
    try {
      return fs.existsSync(resolved.localCachePath) && fs.statSync(resolved.localCachePath).isFile();
    } catch {
      return false;
    }
  }

  public getRemotePathForLocalFile(fsPath: string): string | undefined {
    const normKey = normalizeFsKey(fsPath);
    const existing = this.boardCacheToRemote.get(normKey);
    if (existing) {
      return existing;
    }
    if (!this.bridge.currentPort) {
      return undefined;
    }
    const portDir = this.getPortDir(this.bridge.currentPort);
    const resolvedFile = path.resolve(fsPath);
    const relCheck =
      process.platform === "win32"
        ? path.relative(portDir.toLowerCase(), resolvedFile.toLowerCase())
        : path.relative(portDir, resolvedFile);
    if (!relCheck || relCheck === "." || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      return undefined;
    }
    const actualRel = path.relative(portDir, resolvedFile);
    const remotePath = "/" + actualRel.split(path.sep).join("/");
    this.boardCacheToRemote.set(normKey, remotePath);
    return remotePath;
  }

  private prepareCachePath(portDir: string, localCachePath: string): void {
    const rel = path.relative(portDir, localCachePath);
    const segments = rel.split(path.sep).filter(Boolean);
    let cur = portDir;
    for (let i = 0; i < segments.length - 1; i++) {
      cur = path.join(cur, segments[i]);
      if (fs.existsSync(cur) && !fs.statSync(cur).isDirectory()) {
        fs.unlinkSync(cur);
      }
    }
    if (fs.existsSync(localCachePath) && fs.statSync(localCachePath).isDirectory()) {
      fs.rmSync(localCachePath, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(localCachePath), { recursive: true });
  }

  public async openBoardFile(
    remotePath: string,
    content?: Buffer,
    preferCacheIfRunning = false
  ): Promise<void> {
    const resolved = this.getCachePath(remotePath);
    if (!resolved) {
      return;
    }
    const { cleanRemote, localCachePath } = resolved;
    const portDir = this.getPortDir(this.bridge.currentPort!);

    const currentEnv = this.deps.getCurrentEnv();
    if (currentEnv) {
      this.writePyrightConfig(currentEnv);
    }

    let openedFromCacheWhileRunning = false;
    if (content !== undefined) {
      this.prepareCachePath(portDir, localCachePath);
      fs.writeFileSync(localCachePath, content);
    } else if (
      preferCacheIfRunning &&
      this.deps.isScriptRunning() &&
      this.isFileCached(cleanRemote)
    ) {
      // Reuse existing shadow cache so viewing an already-opened file does not interrupt a running script
      openedFromCacheWhileRunning = true;
    } else {
      if (
        !(await this.deps.confirmStopRunningScript(
          `Opening '${cleanRemote}' from the board`,
          "Stop & Open"
        ))
      ) {
        return;
      }
      const readOp = () => this.bridge.readFile(cleanRemote);
      let data: Buffer;
      try {
        data = this.deps.runWithUartRecovery
          ? await this.deps.runWithUartRecovery(`Opening '${cleanRemote}'`, readOp)
          : await readOp();
      } catch (err) {
        if (err instanceof UartRecoveryCancelledError) {
          return;
        }
        throw err;
      }
      this.prepareCachePath(portDir, localCachePath);
      fs.writeFileSync(localCachePath, data);
    }

    this.boardCacheToRemote.set(normalizeFsKey(localCachePath), cleanRemote);

    const uri = vscode.Uri.file(localCachePath);
    await vscode.window.showTextDocument(uri, {
      preview: false,
      preserveFocus: false,
    });

    if (openedFromCacheWhileRunning) {
      vscode.window.setStatusBarMessage(
        `$(history) Opened cached ${cleanRemote} (script still running)`,
        4000
      );
    }
  }

  public clearPortCache(port?: string): void {
    const targetPort = port ?? this.bridge.currentPort;
    if (!targetPort) {
      return;
    }
    const portDir = this.getPortDir(targetPort);
    const normPortDir = normalizeFsKey(portDir);
    const normPrefix = normPortDir + path.sep;
    for (const key of Array.from(this.boardCacheToRemote.keys())) {
      if (key === normPortDir || key.startsWith(normPrefix)) {
        this.boardCacheToRemote.delete(key);
      }
    }
    try {
      fs.rmSync(portDir, { recursive: true, force: true });
    } catch {
      // ignore cache cleanup errors
    }
  }

  public removeCachedPath(remotePath: string): void {
    const cached = this.getCachePath(remotePath);
    if (!cached) {
      return;
    }
    try {
      fs.rmSync(cached.localCachePath, { recursive: true, force: true });
      this.boardCacheToRemote.delete(normalizeFsKey(cached.localCachePath));
      const cleanPrefix = cached.cleanRemote === "/" ? "/" : `${cached.cleanRemote}/`;
      for (const [key, remote] of this.boardCacheToRemote.entries()) {
        if (remote === cached.cleanRemote || remote.startsWith(cleanPrefix)) {
          this.boardCacheToRemote.delete(key);
        }
      }
    } catch {
      // ignore cache cleanup errors
    }
  }

  public registerSaveListener(): vscode.Disposable {
    return vscode.workspace.onDidSaveTextDocument(async (doc) => {
      if (doc.uri.scheme !== "file") {
        return;
      }
      const remotePath = this.getRemotePathForLocalFile(doc.uri.fsPath);
      if (!remotePath) {
        return;
      }
      if (!this.bridge.currentPort) {
        vscode.window.showWarningMessage(
          `Saved locally, but no MicroPython device is connected to upload '${remotePath}'.`
        );
        return;
      }
      try {
        if (this.deps.isScriptRunning()) {
          const proceed = await this.deps.confirmStopRunningScript(
            `Saving '${remotePath}' to the board`,
            "Stop & Save"
          );
          if (!proceed) {
            vscode.window.setStatusBarMessage(
              `Saved '${remotePath}' locally only (script still running)`,
              4000
            );
            return;
          }
        }
        const content = Buffer.from(doc.getText(), "utf-8");
        const writeOp = () => this.bridge.writeFile(remotePath, content);
        const res = this.deps.runWithUartRecovery
          ? await this.deps.runWithUartRecovery(`Saving '${remotePath}'`, writeOp)
          : await writeOp();
        this.deps.onBoardFilesChanged();
        vscode.window.setStatusBarMessage(
          `$(cloud-upload) Saved ${remotePath} to ${this.bridge.currentPort} (${res.bytes} B)`,
          3000
        );
      } catch (err) {
        if (err instanceof UartRecoveryCancelledError) {
          vscode.window.setStatusBarMessage(
            `Saved '${remotePath}' locally only (background jobs kept running)`,
            4000
          );
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Failed to save '${remotePath}' to board: ${msg}`);
      }
    });
  }
}
