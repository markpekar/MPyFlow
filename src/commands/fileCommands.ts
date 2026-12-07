import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { MpremoteBridge } from "../bridge/MpremoteBridge";
import { ExecutionController, UartRecoveryCancelledError } from "../execution/ExecutionController";
import { BoardCacheManager } from "../fs/BoardCacheManager";
import { MPREMOTE_FS_SCHEME } from "../fs/DeviceFileSystemProvider";
import { syncBoardToProject, syncProjectToBoard } from "../fs/ProjectSync";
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

function findContainingWorkspaceFolder(fsPath: string): vscode.WorkspaceFolder | undefined {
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

export function registerFileCommands(deps: FileCommandDeps): vscode.Disposable[] {
  const { bridge, logger, explorerProvider, boardCache, execution } = deps;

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
          `Uploading '${wsFolder.name}' to the board`
        ))
      ) {
        return;
      }
      await execution.stopRunningTaskIfAny();
      logger.show(true);
      logger.log(`--- Syncing project '${wsFolder.name}' -> ${bridge.currentPort} ---`);
      const start = Date.now();

      try {
        const stats = await execution.runWithUartRecovery(
          `Uploading '${wsFolder.name}' to the board`,
          () =>
            vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `Uploading '${wsFolder.name}' to ${bridge.currentPort}...`,
                cancellable: false,
              },
              async (progress) =>
                syncProjectToBoard(bridge, wsFolder.uri.fsPath, (msg) => {
                  logger.log(`[sync] ${msg}`);
                  progress.report({ message: msg });
                })
            )
        );

        const elapsed = Date.now() - start;
        boardCache.clearPortCache();
        explorerProvider.refreshBoardFiles();
        const summary = `Uploaded ${stats.transferred} file(s), ${stats.skipped} unchanged (${elapsed} ms)`;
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

      const stopNote = execution.isRunning
        ? "\n\nThis will also stop the currently running script."
        : "";
      const confirm = await vscode.window.showWarningMessage(
        `Download files from ${bridge.currentPort} into '${wsFolder.name}'? Changed local files with matching names will be overwritten.${stopNote}`,
        { modal: true },
        "Download"
      );
      if (confirm !== "Download") {
        return;
      }

      await execution.stopRunningTaskIfAny();
      logger.show(true);
      logger.log(`--- Syncing ${bridge.currentPort} -> project '${wsFolder.name}' ---`);
      const start = Date.now();

      try {
        const stats = await execution.runWithUartRecovery(
          `Downloading from ${bridge.currentPort}`,
          () =>
            vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `Downloading from ${bridge.currentPort} to '${wsFolder.name}'...`,
                cancellable: false,
              },
              async (progress) =>
                syncBoardToProject(bridge, wsFolder.uri.fsPath, (msg) => {
                  logger.log(`[sync] ${msg}`);
                  progress.report({ message: msg });
                })
            )
        );

        const elapsed = Date.now() - start;
        explorerProvider.refreshViewOnly();
        const summary = `Downloaded ${stats.transferred} file(s), ${stats.skipped} unchanged (${elapsed} ms)`;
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
  ];
}
