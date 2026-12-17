import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { MpremoteBridge } from "../bridge/MpremoteBridge";
import { formatBytesShort } from "../connection/ConnectionController";
import { ExecutionController, UartRecoveryCancelledError } from "../execution/ExecutionController";
import { findContainingWorkspaceFolder } from "../fs/AutoUploadManager";
import { BoardCacheManager } from "../fs/BoardCacheManager";
import { MPREMOTE_FS_SCHEME } from "../fs/DeviceFileSystemProvider";
import {
  applySyncBoardToProject,
  applySyncProjectToBoard,
  planSyncBoardToProject,
  planSyncProjectToBoard,
  SyncFileChange,
  SyncPlan,
} from "../fs/ProjectSync";
import { ExtensionLogger } from "../utils/ExtensionLogger";
import {
  DeviceFileTreeItem,
  ExplorerTreeProvider,
  LocalFileTreeItem,
  SectionTreeItem,
} from "../views/ExplorerTreeProvider";

export interface FileCommandDeps {
  bridge: MpremoteBridge;
  logger: ExtensionLogger;
  explorerProvider: ExplorerTreeProvider;
  boardCache: BoardCacheManager;
  execution: ExecutionController;
  onBoardMutated?: () => void;
}

function isBoardTarget(item?: SectionTreeItem | DeviceFileTreeItem | LocalFileTreeItem): boolean {
  return (
    (item instanceof SectionTreeItem && item.sectionId === "board") ||
    item instanceof DeviceFileTreeItem
  );
}

function resolveRemoteChildPath(
  item: SectionTreeItem | DeviceFileTreeItem | undefined,
  cleanName: string
): string {
  const parentDir =
    item instanceof DeviceFileTreeItem
      ? item.entry.isDir
        ? item.entry.path
        : path.posix.dirname(item.entry.path)
      : "/";
  return parentDir === "/"
    ? `/${cleanName}`
    : `${parentDir.replace(/\/+$/, "")}/${cleanName}`;
}

function resolveLocalBaseDir(item?: SectionTreeItem | LocalFileTreeItem): string | undefined {
  const wsFolder = vscode.workspace.workspaceFolders?.[0];
  return item instanceof LocalFileTreeItem
    ? item.isDir
      ? item.fullPath
      : path.dirname(item.fullPath)
    : wsFolder?.uri.fsPath;
}

async function pickWorkspaceFolder(
  prompt: string
): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  if (folders.length === 1) {
    return folders[0];
  }
  const picked = await vscode.window.showQuickPick(
    folders.map((folder) => ({
      label: folder.name,
      description: folder.uri.fsPath,
      folder,
    })),
    { placeHolder: prompt }
  );
  return picked?.folder;
}

interface SyncPreviewQuickPickItem extends vscode.QuickPickItem {
  change?: SyncFileChange;
}

async function previewSyncPlan(
  plan: SyncPlan,
  port: string,
  workspaceName: string,
  logger: ExtensionLogger
): Promise<string[] | null> {
  const isUpload = plan.direction === "toBoard";
  const overwrites = plan.changes
    .filter((c) => c.action === "overwrite")
    .sort((a, b) => a.remotePath.localeCompare(b.remotePath));
  const creates = plan.changes
    .filter((c) => c.action === "create")
    .sort((a, b) => a.remotePath.localeCompare(b.remotePath));

  logger.log(
    `[sync] Dry-run preview (${isUpload ? `${workspaceName} -> ${port}` : `${port} -> ${workspaceName}`}): ${creates.length} new, ${overwrites.length} overwrite, ${plan.unchanged.length} unchanged`
  );
  for (const c of [...overwrites, ...creates]) {
    logger.log(`[sync]   ${c.action === "overwrite" ? "OVERWRITE" : "CREATE"} ${c.remotePath}`);
  }

  const items: SyncPreviewQuickPickItem[] = [];
  const separatorKind = vscode.QuickPickItemKind?.Separator;
  if (overwrites.length > 0) {
    if (separatorKind !== undefined) {
      items.push({ label: `Overwrite existing (${overwrites.length})`, kind: separatorKind });
    }
    for (const c of overwrites) {
      items.push({
        label: `$(diff-modified) ${c.remotePath}`,
        description:
          c.targetSize !== null
            ? `overwrite • ${formatBytesShort(c.targetSize)} -> ${formatBytesShort(c.sourceSize)}`
            : `overwrite • ${formatBytesShort(c.sourceSize)}`,
        picked: true,
        change: c,
      });
    }
  }
  if (creates.length > 0) {
    if (separatorKind !== undefined) {
      items.push({ label: `New files (${creates.length})`, kind: separatorKind });
    }
    for (const c of creates) {
      items.push({
        label: `$(diff-added) ${c.remotePath}`,
        description: `new • ${formatBytesShort(c.sourceSize)}`,
        picked: true,
        change: c,
      });
    }
  }

  const title = isUpload
    ? `Upload Preview: '${workspaceName}' -> ${port} (${creates.length} new, ${overwrites.length} overwrite, ${plan.unchanged.length} unchanged)`
    : `Download Preview: ${port} -> '${workspaceName}' (${creates.length} new, ${overwrites.length} overwrite, ${plan.unchanged.length} unchanged)`;
  const placeHolder = isUpload
    ? "Press Enter to upload selected files, uncheck files to skip, or Esc to cancel"
    : "Press Enter to download selected files (overwrites changed local files), uncheck to skip, or Esc to cancel";

  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    ignoreFocusOut: true,
    matchOnDescription: true,
    title,
    placeHolder,
  });
  if (!picked) {
    return null;
  }
  return picked.filter((item) => Boolean(item.change)).map((item) => item.change!.remotePath);
}

type DeployMainSource =
  | { kind: "local"; sourceLabel: string; readContent: () => Buffer }
  | { kind: "board"; remotePath: string; sourceLabel: string }
  | { alreadyMain: true }
  | { error: string };

function getOpenLocalDocumentContent(fsPath: string): Buffer | undefined {
  const resolved = path.resolve(fsPath);
  const openDoc = vscode.workspace.textDocuments?.find(
    (d) => d.uri.scheme === "file" && path.resolve(d.uri.fsPath) === resolved
  );
  return openDoc ? Buffer.from(openDoc.getText(), "utf-8") : undefined;
}

function getLocalSourceLabel(fsPath: string): string {
  const wsFolder = findContainingWorkspaceFolder(fsPath);
  if (!wsFolder) {
    return path.basename(fsPath);
  }
  const relPosix = path
    .relative(path.resolve(wsFolder.uri.fsPath), path.resolve(fsPath))
    .split(path.sep)
    .join("/")
    .replace(/^\/+/, "");
  return relPosix || path.basename(fsPath);
}

function resolveDeployAsMainSource(
  target: LocalFileTreeItem | DeviceFileTreeItem | vscode.Uri | undefined,
  boardCache: BoardCacheManager
): DeployMainSource {
  if (target instanceof LocalFileTreeItem) {
    if (target.isDir || !target.fullPath.toLowerCase().endsWith(".py")) {
      return { error: "Select a Python (.py) file to deploy as main.py." };
    }
    const cachedRemote = boardCache.getRemotePathForLocalFile(target.fullPath);
    if (cachedRemote === "/main.py") {
      return { alreadyMain: true };
    }
    const fullPath = target.fullPath;
    return {
      kind: "local",
      sourceLabel: getLocalSourceLabel(fullPath),
      readContent: () => getOpenLocalDocumentContent(fullPath) ?? fs.readFileSync(fullPath),
    };
  }

  if (target instanceof DeviceFileTreeItem) {
    if (target.entry.isDir || !target.entry.name.toLowerCase().endsWith(".py")) {
      return { error: "Select a Python (.py) file to deploy as main.py." };
    }
    if (target.entry.path === "/main.py") {
      return { alreadyMain: true };
    }
    return {
      kind: "board",
      remotePath: target.entry.path,
      sourceLabel: target.entry.path,
    };
  }

  if (target && typeof target === "object" && "scheme" in target) {
    if (target.scheme === "file") {
      const cachedRemote = boardCache.getRemotePathForLocalFile(target.fsPath);
      if (cachedRemote === "/main.py") {
        return { alreadyMain: true };
      }
      if (
        !target.fsPath.toLowerCase().endsWith(".py") ||
        (fs.existsSync(target.fsPath) && fs.statSync(target.fsPath).isDirectory())
      ) {
        return { error: "Select a Python (.py) file to deploy as main.py." };
      }
      const fsPath = target.fsPath;
      return {
        kind: "local",
        sourceLabel: cachedRemote ?? getLocalSourceLabel(fsPath),
        readContent: () => getOpenLocalDocumentContent(fsPath) ?? fs.readFileSync(fsPath),
      };
    }

    if (target.scheme === MPREMOTE_FS_SCHEME) {
      const remotePath = target.path.startsWith("/") ? target.path : `/${target.path}`;
      if (remotePath === "/main.py") {
        return { alreadyMain: true };
      }
      if (!remotePath.toLowerCase().endsWith(".py")) {
        return { error: "Select a Python (.py) file to deploy as main.py." };
      }
      return {
        kind: "board",
        remotePath,
        sourceLabel: remotePath,
      };
    }
  }

  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return { error: "Open a Python (.py) file first to deploy as main.py." };
  }
  const uri = editor.document.uri;
  const isPython =
    editor.document.languageId === "python" ||
    editor.document.fileName.toLowerCase().endsWith(".py");
  if (!isPython) {
    return { error: "Active file must be a Python (.py) script to deploy as main.py." };
  }
  if (uri.scheme === "file") {
    const cachedRemote = boardCache.getRemotePathForLocalFile(uri.fsPath);
    if (cachedRemote === "/main.py") {
      return { alreadyMain: true };
    }
    return {
      kind: "local",
      sourceLabel: cachedRemote ?? getLocalSourceLabel(uri.fsPath),
      readContent: () => Buffer.from(editor.document.getText(), "utf-8"),
    };
  }
  if (uri.scheme === MPREMOTE_FS_SCHEME) {
    const remotePath = uri.path.startsWith("/") ? uri.path : `/${uri.path}`;
    if (remotePath === "/main.py") {
      return { alreadyMain: true };
    }
    return {
      kind: "local",
      sourceLabel: remotePath,
      readContent: () => Buffer.from(editor.document.getText(), "utf-8"),
    };
  }
  return {
    kind: "local",
    sourceLabel: path.basename(editor.document.fileName),
    readContent: () => Buffer.from(editor.document.getText(), "utf-8"),
  };
}

export function registerFileCommands(deps: FileCommandDeps): vscode.Disposable[] {
  const { bridge, logger, explorerProvider, boardCache, execution, onBoardMutated } = deps;

  return [
    vscode.commands.registerCommand("espMpremote.refreshFiles", async () => {
      if (execution.isRunning) {
        const proceed = await execution.confirmStopRunningScript("Refreshing board files");
        if (!proceed) {
          return;
        }
      }
      explorerProvider.refreshBoardFiles();
    }),

    vscode.commands.registerCommand("espMpremote.refreshRepo", () => {
      explorerProvider.refreshViewOnly();
    }),

    vscode.commands.registerCommand(
      "espMpremote.newFile",
      async (item?: SectionTreeItem | DeviceFileTreeItem | LocalFileTreeItem) => {
        const name = await vscode.window.showInputBox({
          prompt: "Enter new file name",
          placeHolder: "e.g. main.py",
          validateInput: (val) => (!val.trim() ? "File name cannot be empty" : null),
        });
        if (!name) {
          return;
        }
        const cleanName = name.trim().replace(/^\/+/, "");

        if (isBoardTarget(item)) {
          if (!bridge.currentPort) {
            vscode.window.showWarningMessage("Connect a device first.");
            return;
          }
          const remotePath = resolveRemoteChildPath(
            item as SectionTreeItem | DeviceFileTreeItem | undefined,
            cleanName
          );
          try {
            if (!(await execution.confirmStopRunningScript(`Creating '${remotePath}' on the board`))) {
              return;
            }
            await execution.runWithUartRecovery(`Creating '${remotePath}' on the board`, () =>
              bridge.writeFile(remotePath, Buffer.alloc(0))
            );
            explorerProvider.refreshBoardFiles();
            await boardCache.openBoardFile(remotePath, Buffer.alloc(0));
          } catch (err) {
            if (err instanceof UartRecoveryCancelledError) {
              return;
            }
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(`Failed to create '${remotePath}' on board: ${msg}`);
          }
          return;
        }

        const baseDir = resolveLocalBaseDir(
          item as SectionTreeItem | LocalFileTreeItem | undefined
        );
        if (!baseDir) {
          vscode.window.showWarningMessage("No workspace folder is open.");
          return;
        }
        const localPath = path.join(baseDir, cleanName);
        try {
          fs.mkdirSync(path.dirname(localPath), { recursive: true });
          if (!fs.existsSync(localPath)) {
            fs.writeFileSync(localPath, "", "utf-8");
          }
          explorerProvider.refreshViewOnly();
          await vscode.window.showTextDocument(vscode.Uri.file(localPath), { preview: false });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`Failed to create local file: ${msg}`);
        }
      }
    ),

    vscode.commands.registerCommand(
      "espMpremote.newFolder",
      async (item?: SectionTreeItem | DeviceFileTreeItem | LocalFileTreeItem) => {
        const name = await vscode.window.showInputBox({
          prompt: "Enter new folder name",
          placeHolder: "e.g. lib",
          validateInput: (val) => (!val.trim() ? "Folder name cannot be empty" : null),
        });
        if (!name) {
          return;
        }
        const cleanName = name.trim().replace(/^\/+/, "");

        if (isBoardTarget(item)) {
          if (!bridge.currentPort) {
            vscode.window.showWarningMessage("Connect a device first.");
            return;
          }
          const remotePath = resolveRemoteChildPath(
            item as SectionTreeItem | DeviceFileTreeItem | undefined,
            cleanName
          );
          try {
            if (
              !(await execution.confirmStopRunningScript(
                `Creating folder '${remotePath}' on the board`
              ))
            ) {
              return;
            }
            await execution.runWithUartRecovery(
              `Creating folder '${remotePath}' on the board`,
              () => bridge.mkdir(remotePath)
            );
            explorerProvider.refreshBoardFiles();
          } catch (err) {
            if (err instanceof UartRecoveryCancelledError) {
              return;
            }
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(
              `Failed to create folder '${remotePath}' on board: ${msg}`
            );
          }
          return;
        }

        const baseDir = resolveLocalBaseDir(
          item as SectionTreeItem | LocalFileTreeItem | undefined
        );
        if (!baseDir) {
          vscode.window.showWarningMessage("No workspace folder is open.");
          return;
        }
        const localDir = path.join(baseDir, cleanName);
        try {
          fs.mkdirSync(localDir, { recursive: true });
          explorerProvider.refreshViewOnly();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`Failed to create local folder: ${msg}`);
        }
      }
    ),

    vscode.commands.registerCommand(
      "espMpremote.deleteLocalFile",
      async (item?: LocalFileTreeItem) => {
        if (!item) {
          return;
        }
        const label = path.basename(item.fullPath);
        const confirm = await vscode.window.showWarningMessage(
          `Move '${label}' to Trash?`,
          { modal: true },
          "Delete"
        );
        if (confirm !== "Delete") {
          return;
        }
        try {
          await vscode.workspace.fs.delete(vscode.Uri.file(item.fullPath), {
            recursive: true,
            useTrash: true,
          });
          explorerProvider.refreshViewOnly();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`Delete failed: ${msg}`);
        }
      }
    ),

    vscode.commands.registerCommand(
      "espMpremote.openDeviceFile",
      async (item?: DeviceFileTreeItem) => {
        if (!bridge.currentPort || !item) {
          return;
        }
        try {
          // Opens via local file:// shadow cache so Pylance semantic highlighting & MicroPython IntelliSense work fully; Ctrl+S auto-uploads to board.
          // If a script is running and a cached copy already exists, open it without interrupting the script; otherwise stop and read from board.
          await boardCache.openBoardFile(item.entry.path, undefined, true);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`Failed to read ${item.entry.path}: ${msg}`);
        }
      }
    ),

    vscode.commands.registerCommand(
      "espMpremote.deleteDeviceFile",
      async (item?: DeviceFileTreeItem) => {
        if (!bridge.currentPort || !item) {
          return;
        }
        const stopNote = execution.isRunning
          ? "\n\nThis will also stop the currently running script."
          : "";
        const confirm = await vscode.window.showWarningMessage(
          `Delete '${item.entry.path}' from ${bridge.currentPort}?${stopNote}`,
          { modal: true },
          "Delete"
        );
        if (confirm !== "Delete") {
          return;
        }
        try {
          if (execution.isRunning) {
            await execution.stopRunningTaskIfAny();
          }
          await execution.runWithUartRecovery(`Deleting '${item.entry.path}'`, () =>
            bridge.removeFile(item.entry.path)
          );
          boardCache.removeCachedPath(item.entry.path);
          explorerProvider.refreshBoardFiles();
          onBoardMutated?.();
        } catch (err) {
          if (err instanceof UartRecoveryCancelledError) {
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`Delete failed: ${msg}`);
        }
      }
    ),

    vscode.commands.registerCommand(
      "espMpremote.renameItem",
      async (item?: DeviceFileTreeItem | LocalFileTreeItem) => {
        if (!item) {
          return;
        }
        if (item instanceof DeviceFileTreeItem) {
          if (!bridge.currentPort) {
            return;
          }
          const currentName = item.entry.name;
          const nextName = await vscode.window.showInputBox({
            prompt: `Rename '${item.entry.path}' on board`,
            value: currentName,
            validateInput: (v) =>
              !v.trim() || v.includes("/") ? "Enter a valid name without '/'" : null,
          });
          if (!nextName || nextName.trim() === currentName) {
            return;
          }
          const parent = path.posix.dirname(item.entry.path);
          const newPath =
            parent === "/" ? `/${nextName.trim()}` : `${parent}/${nextName.trim()}`;
          try {
            if (
              !(await execution.confirmStopRunningScript(
                `Renaming '${item.entry.path}' on the board`
              ))
            ) {
              return;
            }
            await execution.runWithUartRecovery(
              `Renaming '${item.entry.path}' on the board`,
              () => bridge.renameFile(item.entry.path, newPath)
            );
            boardCache.removeCachedPath(item.entry.path);
            explorerProvider.refreshBoardFiles();
          } catch (err) {
            if (err instanceof UartRecoveryCancelledError) {
              return;
            }
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(`Rename failed: ${msg}`);
          }
          return;
        }

        const currentName = path.basename(item.fullPath);
        const nextName = await vscode.window.showInputBox({
          prompt: `Rename '${currentName}' in repository`,
          value: currentName,
          validateInput: (v) =>
            !v.trim() || v.includes("/") || v.includes("\\")
              ? "Enter a valid file or folder name"
              : null,
        });
        if (!nextName || nextName.trim() === currentName) {
          return;
        }
        const targetPath = path.join(path.dirname(item.fullPath), nextName.trim());
        try {
          await vscode.workspace.fs.rename(
            vscode.Uri.file(item.fullPath),
            vscode.Uri.file(targetPath),
            { overwrite: false }
          );
          explorerProvider.refreshViewOnly();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`Rename failed: ${msg}`);
        }
      }
    ),

    vscode.commands.registerCommand("espMpremote.uploadActiveFile", async () => {
      if (!bridge.currentPort) {
        vscode.window.showWarningMessage("Connect a device first before uploading.");
        return;
      }
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage("No active file to upload.");
        return;
      }

      const uri = editor.document.uri;
      let remotePath: string;
      if (uri.scheme === "file") {
        const cachedRemote = boardCache.getRemotePathForLocalFile(uri.fsPath);
        if (cachedRemote) {
          remotePath = cachedRemote;
        } else {
          const wsFolder = findContainingWorkspaceFolder(uri.fsPath);
          if (wsFolder) {
            const relPosix = path
              .relative(path.resolve(wsFolder.uri.fsPath), path.resolve(uri.fsPath))
              .split(path.sep)
              .join("/");
            remotePath = `/${relPosix.replace(/^\/+/, "")}`;
          } else {
            remotePath = `/${path.basename(editor.document.fileName)}`;
          }
        }
      } else if (uri.scheme === MPREMOTE_FS_SCHEME) {
        remotePath = uri.path.startsWith("/") ? uri.path : `/${uri.path}`;
      } else {
        remotePath = `/${path.basename(editor.document.fileName)}`;
      }
      const content = Buffer.from(editor.document.getText(), "utf-8");

      const start = Date.now();
      try {
        if (!(await execution.confirmStopRunningScript(`Uploading '${remotePath}' to the board`))) {
          return;
        }
        const res = await execution.runWithUartRecovery(`Uploading '${remotePath}'`, () =>
          bridge.writeFile(remotePath, content)
        );
        boardCache.removeCachedPath(remotePath);
        const elapsed = Date.now() - start;
        explorerProvider.refreshBoardFiles();
        onBoardMutated?.();
        vscode.window.showInformationMessage(
          `Uploaded ${remotePath} (${res.bytes} bytes) in ${elapsed} ms`
        );
      } catch (err) {
        if (err instanceof UartRecoveryCancelledError) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Upload failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand("espMpremote.syncToBoard", async () => {
      if (!bridge.currentPort) {
        vscode.window.showWarningMessage("Connect a device first before syncing.");
        return;
      }
      const folders = vscode.workspace.workspaceFolders;
      if (!folders || folders.length === 0) {
        vscode.window.showWarningMessage("Open a workspace folder first to upload to board.");
        return;
      }
      const wsFolder = await pickWorkspaceFolder("Select workspace folder to upload to board");
      if (!wsFolder) {
        return;
      }

      if (
        !(await execution.confirmStopRunningScript(
          `Scanning board for upload preview ('${wsFolder.name}')`
        ))
      ) {
        return;
      }
      await execution.stopRunningTaskIfAny();
      logger.show(true);
      logger.log(`--- Planning upload '${wsFolder.name}' -> ${bridge.currentPort} ---`);

      let plan: SyncPlan;
      try {
        plan = await execution.runWithUartRecovery(
          `Scanning board for upload preview ('${wsFolder.name}')`,
          () =>
            vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `Scanning ${bridge.currentPort} for upload preview...`,
                cancellable: false,
              },
              async (progress) =>
                planSyncProjectToBoard(bridge, wsFolder.uri.fsPath, (msg) => {
                  logger.log(`[sync] ${msg}`);
                  progress.report({ message: msg });
                })
            )
        );
      } catch (err) {
        if (err instanceof UartRecoveryCancelledError) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        logger.log(`[sync] Upload preview failed: ${msg}`);
        vscode.window.showErrorMessage(`Upload preview failed: ${msg}`);
        return;
      }

      if (plan.changes.length === 0) {
        const msg = `Already in sync: '${wsFolder.name}' matches ${bridge.currentPort} (${plan.unchanged.length} file(s) unchanged).`;
        logger.log(`--- ${msg} ---`);
        vscode.window.showInformationMessage(msg);
        return;
      }

      const selected = await previewSyncPlan(plan, bridge.currentPort, wsFolder.name, logger);
      if (selected === null) {
        logger.log("--- Upload cancelled from preview ---");
        return;
      }
      if (selected.length === 0) {
        logger.log("--- Upload cancelled (no files selected) ---");
        vscode.window.showInformationMessage("Upload cancelled (no files selected).");
        return;
      }
      if (!bridge.currentPort) {
        vscode.window.showWarningMessage("Device disconnected before upload could start.");
        return;
      }
      if (
        execution.isRunning &&
        !(await execution.confirmStopRunningScript(`Uploading '${wsFolder.name}' to the board`))
      ) {
        return;
      }
      await execution.stopRunningTaskIfAny();

      const start = Date.now();
      try {
        const stats = await execution.runWithUartRecovery(
          `Uploading '${wsFolder.name}' to the board`,
          () =>
            vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `Uploading ${selected.length} file(s) to ${bridge.currentPort}...`,
                cancellable: false,
              },
              async (progress) =>
                applySyncProjectToBoard(bridge, plan, selected, (msg) => {
                  logger.log(`[sync] ${msg}`);
                  progress.report({ message: msg });
                })
            )
        );

        const elapsed = Date.now() - start;
        boardCache.clearPortCache();
        explorerProvider.refreshBoardFiles();
        onBoardMutated?.();
        const summary = `Uploaded ${stats.transferred} file(s), ${stats.skipped} skipped/unchanged (${elapsed} ms)`;
        logger.log(`--- ${summary} ---`);
        vscode.window.showInformationMessage(summary);
      } catch (err) {
        if (err instanceof UartRecoveryCancelledError) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        logger.log(`[sync] Upload failed: ${msg}`);
        vscode.window.showErrorMessage(`Upload project to board failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand("espMpremote.syncFromBoard", async () => {
      if (!bridge.currentPort) {
        vscode.window.showWarningMessage("Connect a device first before downloading.");
        return;
      }
      const folders = vscode.workspace.workspaceFolders;
      if (!folders || folders.length === 0) {
        vscode.window.showWarningMessage("Open a workspace folder first to download from board.");
        return;
      }
      const wsFolder = await pickWorkspaceFolder("Select workspace folder to download into");
      if (!wsFolder) {
        return;
      }

      if (
        !(await execution.confirmStopRunningScript(
          `Scanning ${bridge.currentPort} for download preview`
        ))
      ) {
        return;
      }
      await execution.stopRunningTaskIfAny();
      logger.show(true);
      logger.log(`--- Planning download ${bridge.currentPort} -> '${wsFolder.name}' ---`);

      let plan: SyncPlan;
      try {
        plan = await execution.runWithUartRecovery(
          `Scanning ${bridge.currentPort} for download preview`,
          () =>
            vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `Scanning ${bridge.currentPort} for download preview...`,
                cancellable: false,
              },
              async (progress) =>
                planSyncBoardToProject(bridge, wsFolder.uri.fsPath, (msg) => {
                  logger.log(`[sync] ${msg}`);
                  progress.report({ message: msg });
                })
            )
        );
      } catch (err) {
        if (err instanceof UartRecoveryCancelledError) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        logger.log(`[sync] Download preview failed: ${msg}`);
        vscode.window.showErrorMessage(`Download preview failed: ${msg}`);
        return;
      }

      if (plan.changes.length === 0) {
        const msg = `Already in sync: '${wsFolder.name}' matches ${bridge.currentPort} (${plan.unchanged.length} file(s) unchanged).`;
        logger.log(`--- ${msg} ---`);
        vscode.window.showInformationMessage(msg);
        return;
      }

      const selected = await previewSyncPlan(plan, bridge.currentPort, wsFolder.name, logger);
      if (selected === null) {
        logger.log("--- Download cancelled from preview ---");
        return;
      }
      if (selected.length === 0) {
        logger.log("--- Download cancelled (no files selected) ---");
        vscode.window.showInformationMessage("Download cancelled (no files selected).");
        return;
      }
      if (!bridge.currentPort) {
        vscode.window.showWarningMessage("Device disconnected before download could start.");
        return;
      }
      if (
        execution.isRunning &&
        !(await execution.confirmStopRunningScript(`Downloading from ${bridge.currentPort}`))
      ) {
        return;
      }
      await execution.stopRunningTaskIfAny();

      const start = Date.now();
      try {
        const stats = await execution.runWithUartRecovery(
          `Downloading from ${bridge.currentPort}`,
          () =>
            vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `Downloading ${selected.length} file(s) from ${bridge.currentPort}...`,
                cancellable: false,
              },
              async (progress) =>
                applySyncBoardToProject(bridge, plan, selected, (msg) => {
                  logger.log(`[sync] ${msg}`);
                  progress.report({ message: msg });
                })
            )
        );

        const elapsed = Date.now() - start;
        explorerProvider.refreshViewOnly();
        const summary = `Downloaded ${stats.transferred} file(s), ${stats.skipped} skipped/unchanged (${elapsed} ms)`;
        logger.log(`--- ${summary} ---`);
        vscode.window.showInformationMessage(summary);
      } catch (err) {
        if (err instanceof UartRecoveryCancelledError) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        logger.log(`[sync] Download failed: ${msg}`);
        vscode.window.showErrorMessage(`Download from board failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand(
      "espMpremote.mipInstall",
      async (item?: SectionTreeItem | DeviceFileTreeItem) => {
        if (!bridge.currentPort) {
          vscode.window.showWarningMessage(
            "Connect a MicroPython device first before installing packages."
          );
          return;
        }

        const targetDir =
          item instanceof DeviceFileTreeItem && item.entry.isDir ? item.entry.path : undefined;

        const pkgInput = await vscode.window.showInputBox({
          prompt: targetDir
            ? `Install MicroPython package via mip into '${targetDir}'`
            : "Install MicroPython package via mip (installs into board /lib)",
          placeHolder: "e.g. umqtt.simple, ssd1306, pkg@1.0.0, or github:org/repo/path",
          validateInput: (val) => (!val.trim() ? "Package name or URL cannot be empty" : null),
        });
        if (!pkgInput) {
          return;
        }
        const pkg = pkgInput.trim();

        if (!(await execution.confirmStopRunningScript(`Installing '${pkg}' via mip`))) {
          return;
        }
        await execution.stopRunningTaskIfAny();

        logger.show(true);
        logger.log(
          `--- mip install ${pkg}${targetDir ? ` -> ${targetDir}` : ""} on ${bridge.currentPort} ---`
        );

        try {
          const res = await execution.runWithUartRecovery(
            `Installing '${pkg}' via mip`,
            () =>
              vscode.window.withProgress(
                {
                  location: vscode.ProgressLocation.Notification,
                  title: `Installing '${pkg}' via mip...`,
                  cancellable: false,
                },
                async (progress) => {
                  const onMipOutput = (line: string) => {
                    logger.log(`[mip] ${line}`);
                    progress.report({ message: line });
                  };
                  bridge.on("mipOutput", onMipOutput);
                  try {
                    return await bridge.mipInstall(pkg, { target: targetDir });
                  } finally {
                    bridge.off("mipOutput", onMipOutput);
                  }
                }
              )
          );

          boardCache.removeCachedPath(res.target);
          explorerProvider.refreshBoardFiles();
          onBoardMutated?.();
          logger.log(`--- mip install done (${res.package} -> ${res.target}) ---`);
          vscode.window.showInformationMessage(
            `Installed '${res.package}' to ${bridge.currentPort}:${res.target}`
          );
        } catch (err) {
          if (err instanceof UartRecoveryCancelledError) {
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          logger.log(`[mip] Install failed: ${msg}`);
          vscode.window.showErrorMessage(`mip install failed for '${pkg}': ${msg}`);
        }
      }
    ),

    vscode.commands.registerCommand(
      "espMpremote.mountWorkspace",
      async (item?: SectionTreeItem | LocalFileTreeItem) => {
        if (!bridge.currentPort) {
          vscode.window.showWarningMessage(
            "Connect a MicroPython device first before mounting a workspace."
          );
          return;
        }
        let targetDir: string | undefined;
        if (item instanceof LocalFileTreeItem && item.isDir) {
          targetDir = item.fullPath;
        } else {
          const folders = vscode.workspace.workspaceFolders;
          if (!folders || folders.length === 0) {
            vscode.window.showWarningMessage("Open a workspace folder first to mount live.");
            return;
          }
          const wsFolder = await pickWorkspaceFolder(
            "Select workspace folder to live-mount at /remote"
          );
          targetDir = wsFolder?.uri.fsPath;
        }
        if (!targetDir) {
          return;
        }

        if (
          !(await execution.confirmStopRunningScript(
            `Mounting '${path.basename(targetDir)}' live at /remote`
          ))
        ) {
          return;
        }
        await execution.stopRunningTaskIfAny();

        try {
          const mountState = await execution.runWithUartRecovery(
            `Mounting '${path.basename(targetDir)}' at /remote`,
            () => bridge.mountWorkspace(targetDir!)
          );
          logger.log(
            `[mount] Live-mounted '${mountState.localPath}' at ${mountState.mountPoint} on ${bridge.currentPort}`
          );
          explorerProvider.refreshViewOnly();
          vscode.window.showInformationMessage(
            `Mounted '${path.basename(targetDir)}' live at ${mountState.mountPoint} — local imports run without copying to flash.`
          );
        } catch (err) {
          if (err instanceof UartRecoveryCancelledError) {
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          logger.log(`[mount] Failed to mount '${targetDir}': ${msg}`);
          vscode.window.showErrorMessage(`Failed to mount workspace at /remote: ${msg}`);
        }
      }
    ),

    vscode.commands.registerCommand("espMpremote.unmountWorkspace", async () => {
      if (!bridge.currentPort) {
        return;
      }
      if (!bridge.mountState.mounted) {
        vscode.window.showInformationMessage("No workspace is currently mounted on the board.");
        return;
      }
      if (!(await execution.confirmStopRunningScript("Unmounting /remote"))) {
        return;
      }
      await execution.stopRunningTaskIfAny();

      try {
        await execution.runWithUartRecovery("Unmounting /remote", () =>
          bridge.unmountWorkspace()
        );
        logger.log(`[mount] Unmounted /remote on ${bridge.currentPort}`);
        explorerProvider.refreshViewOnly();
        vscode.window.showInformationMessage("Unmounted /remote — board CWD restored to '/'.");
      } catch (err) {
        if (err instanceof UartRecoveryCancelledError) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        logger.log(`[mount] Failed to unmount /remote: ${msg}`);
        vscode.window.showErrorMessage(`Failed to unmount /remote: ${msg}`);
      }
    }),

    vscode.commands.registerCommand(
      "espMpremote.deployAsMain",
      async (target?: LocalFileTreeItem | DeviceFileTreeItem | vscode.Uri) => {
        if (!bridge.currentPort) {
          vscode.window.showWarningMessage(
            "Connect a MicroPython device first before deploying as main.py."
          );
          return;
        }

        const source = resolveDeployAsMainSource(target, boardCache);
        if ("alreadyMain" in source) {
          vscode.window.showInformationMessage("'/main.py' is already the board's main.py.");
          return;
        }
        if ("error" in source) {
          vscode.window.showWarningMessage(source.error);
          return;
        }

        const stopNote = execution.isRunning
          ? "\n\nThis will also stop the currently running script."
          : "";
        const choice = await vscode.window.showWarningMessage(
          `Deploy '${source.sourceLabel}' as /main.py on ${bridge.currentPort}? Any existing /main.py on the board will be overwritten.${stopNote}`,
          { modal: true },
          "Deploy as main.py",
          "Deploy & Soft Reset"
        );
        if (choice !== "Deploy as main.py" && choice !== "Deploy & Soft Reset") {
          return;
        }

        const port = bridge.currentPort;
        if (execution.isRunning) {
          await execution.stopRunningTaskIfAny();
        }

        try {
          const res = await execution.runWithUartRecovery(
            `Deploying '${source.sourceLabel}' as /main.py`,
            async () => {
              const content =
                source.kind === "board"
                  ? await bridge.readFile(source.remotePath)
                  : source.readContent();
              return bridge.writeFile("/main.py", content);
            }
          );
          boardCache.removeCachedPath("/main.py");
          explorerProvider.refreshBoardFiles();
          onBoardMutated?.();

          if (choice === "Deploy & Soft Reset") {
            execution.ensureReplTerminal(true);
            await bridge.softReset(false);
            logger.log(
              `[deploy] Deployed '${source.sourceLabel}' -> /main.py (${res.bytes} B) and soft-reset ${port}`
            );
            vscode.window.showInformationMessage(
              `Deployed '${source.sourceLabel}' as /main.py (${res.bytes} bytes) and soft-reset ${port}.`
            );
          } else {
            logger.log(
              `[deploy] Deployed '${source.sourceLabel}' -> /main.py (${res.bytes} B) on ${port}`
            );
            vscode.window.showInformationMessage(
              `Deployed '${source.sourceLabel}' as /main.py (${res.bytes} bytes) on ${port}.`
            );
          }
        } catch (err) {
          if (err instanceof UartRecoveryCancelledError) {
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          logger.log(`[deploy] Deploy as main.py failed: ${msg}`);
          vscode.window.showErrorMessage(`Deploy as main.py failed: ${msg}`);
        }
      }
    ),
  ];
}
