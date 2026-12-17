import * as path from "node:path";
import * as vscode from "vscode";
import { MpremoteBridge } from "../bridge/MpremoteBridge";
import { ExecutionController, UartRecoveryCancelledError } from "../execution/ExecutionController";
import { ExtensionLogger } from "../utils/ExtensionLogger";
import { ExplorerTreeProvider } from "../views/ExplorerTreeProvider";
import { BoardCacheManager } from "./BoardCacheManager";
import { loadIgnorePatterns, shouldIgnorePath } from "./ProjectSync";

export function findContainingWorkspaceFolder(fsPath: string): vscode.WorkspaceFolder | undefined {
  if (typeof vscode.workspace.getWorkspaceFolder === "function") {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath));
    if (folder) {
      return folder;
    }
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  const resolvedFile = path.resolve(fsPath);
  for (const folder of folders) {
    const resolvedRoot = path.resolve(folder.uri.fsPath);
    const rel =
      process.platform === "win32"
        ? path.relative(resolvedRoot.toLowerCase(), resolvedFile.toLowerCase())
        : path.relative(resolvedRoot, resolvedFile);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return folder;
    }
  }
  return undefined;
}

export interface AutoUploadDeps {
  bridge: MpremoteBridge;
  boardCache: BoardCacheManager;
  execution: ExecutionController;
  explorerProvider: ExplorerTreeProvider;
  logger: ExtensionLogger;
  onBoardMutated?: () => void;
}

/**
 * Automatically uploads saved local workspace files (respecting `.mpyignore`)
 * to the connected MicroPython board on `Ctrl+S` when `espMpremote.autoUploadOnSave` is enabled.
 */
export class AutoUploadManager {
  constructor(private readonly deps: AutoUploadDeps) {}

  public isEnabled(): boolean {
    return vscode.workspace
      .getConfiguration("espMpremote")
      .get<boolean>("autoUploadOnSave", false);
  }

  public syncContext(): void {
    void vscode.commands.executeCommand("setContext", "espMpremote.autoUploadOnSave", this.isEnabled());
  }

  public async setEnabled(enabled: boolean): Promise<boolean> {
    const config = vscode.workspace.getConfiguration("espMpremote");
    const inspected =
      typeof config.inspect === "function"
        ? config.inspect<boolean>("autoUploadOnSave")
        : undefined;
    const target =
      inspected?.workspaceValue !== undefined && vscode.ConfigurationTarget?.Workspace !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    await config.update("autoUploadOnSave", enabled, target);
    this.syncContext();
    this.deps.explorerProvider.refreshViewOnly();
    this.deps.logger.log(`[auto-upload] Auto-upload on Save ${enabled ? "enabled" : "disabled"}`);
    if (enabled) {
      vscode.window.setStatusBarMessage(
        "$(sync) Auto-upload on Save: ON (Ctrl+S uploads workspace files to board)",
        4000
      );
    } else {
      vscode.window.setStatusBarMessage("$(sync-ignored) Auto-upload on Save: OFF", 3000);
    }
    return enabled;
  }

  public async toggle(): Promise<boolean> {
    return this.setEnabled(!this.isEnabled());
  }

  public registerConfigListener(): vscode.Disposable {
    return vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("espMpremote.autoUploadOnSave")) {
        this.syncContext();
        this.deps.explorerProvider.refreshViewOnly();
      }
    });
  }

  public registerCommands(): vscode.Disposable[] {
    return [
      vscode.commands.registerCommand("espMpremote.enableAutoUploadOnSave", () =>
        this.setEnabled(true)
      ),
      vscode.commands.registerCommand("espMpremote.disableAutoUploadOnSave", () =>
        this.setEnabled(false)
      ),
      vscode.commands.registerCommand("espMpremote.toggleAutoUploadOnSave", () => this.toggle()),
    ];
  }

  public registerSaveListener(): vscode.Disposable {
    return vscode.workspace.onDidSaveTextDocument(async (doc) => {
      const enabled = vscode.workspace
        .getConfiguration("espMpremote")
        .get<boolean>("autoUploadOnSave", false);
      if (!enabled || doc.uri.scheme !== "file") {
        return;
      }

      const { bridge, boardCache, execution, explorerProvider, logger } = this.deps;

      // Board shadow-cache files are already auto-saved to the board by BoardCacheManager
      if (boardCache.getRemotePathForLocalFile(doc.uri.fsPath)) {
        return;
      }

      const wsFolder = findContainingWorkspaceFolder(doc.uri.fsPath);
      if (!wsFolder) {
        return;
      }

      const relPosix = path
        .relative(path.resolve(wsFolder.uri.fsPath), path.resolve(doc.uri.fsPath))
        .split(path.sep)
        .join("/")
        .replace(/^\/+/, "");
      if (!relPosix) {
        return;
      }

      const ignorePatterns = loadIgnorePatterns(wsFolder.uri.fsPath);
      if (shouldIgnorePath(relPosix, ignorePatterns)) {
        return;
      }

      if (!bridge.currentPort) {
        return;
      }

      if (bridge.mountState.mounted && bridge.mountState.localPath) {
        const resolvedFile = path.resolve(doc.uri.fsPath);
        const resolvedMount = path.resolve(bridge.mountState.localPath);
        const relMount =
          process.platform === "win32"
            ? path.relative(resolvedMount.toLowerCase(), resolvedFile.toLowerCase())
            : path.relative(resolvedMount, resolvedFile);
        if (relMount === "" || (!relMount.startsWith("..") && !path.isAbsolute(relMount))) {
          vscode.window.setStatusBarMessage(
            `$(remote) Saved locally (live-mounted at ${bridge.mountState.mountPoint} — flash write skipped)`,
            2500
          );
          return;
        }
      }

      const remotePath = `/${relPosix}`;
      if (execution.isRunning) {
        logger.log(
          `[auto-upload] Skipped ${remotePath}: a script is currently running on ${bridge.currentPort}`
        );
        vscode.window.setStatusBarMessage(
          `$(warning) Saved locally — auto-upload skipped for ${remotePath} while script is running`,
          4000
        );
        return;
      }

      const uploadPort = bridge.currentPort;
      try {
        const content = Buffer.from(doc.getText(), "utf-8");
        const res = await execution.runWithUartRecovery(`Auto-uploading '${remotePath}'`, () =>
          bridge.writeFile(remotePath, content)
        );
        boardCache.removeCachedPath(remotePath);
        explorerProvider.refreshBoardFiles();
        this.deps.onBoardMutated?.();
        vscode.window.setStatusBarMessage(
          `$(cloud-upload) Auto-uploaded ${remotePath} to ${uploadPort} (${res.bytes} B)`,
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
        logger.log(`[auto-upload] Failed to upload ${remotePath}: ${msg}`);
        vscode.window.showErrorMessage(`Auto-upload failed for '${remotePath}': ${msg}`);
      }
    });
  }
}
