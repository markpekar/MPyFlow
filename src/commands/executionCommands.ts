import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { MpremoteBridge, resolveMountedSubdirPath } from "../bridge/MpremoteBridge";
import { ExecutionController, UartRecoveryCancelledError } from "../execution/ExecutionController";
import { BoardCacheManager } from "../fs/BoardCacheManager";
import { MPREMOTE_FS_SCHEME } from "../fs/DeviceFileSystemProvider";
import { DeviceFileTreeItem, LocalFileTreeItem } from "../views/ExplorerTreeProvider";

export interface ExecutionCommandDeps {
  bridge: MpremoteBridge;
  boardCache: BoardCacheManager;
  execution: ExecutionController;
}

export function registerExecutionCommands(deps: ExecutionCommandDeps): vscode.Disposable[] {
  const { bridge, boardCache, execution } = deps;

  return [
    vscode.commands.registerCommand("espMpremote.runActiveFile", async () => {
      if (!bridge.currentPort) {
        vscode.window.showWarningMessage("Connect a device first before running code.");
        return;
      }
      const editor =
        vscode.window.activeTextEditor ??
        vscode.window.visibleTextEditors?.find((e) => e.document.languageId === "python");
      if (!editor) {
        vscode.window.showWarningMessage("No active editor to run.");
        return;
      }

      const code = editor.document.getText();
      const uri = editor.document.uri;
      const cachedRemote =
        uri.scheme === "file" ? boardCache.getRemotePathForLocalFile(uri.fsPath) : undefined;
      const fileName = cachedRemote ?? path.basename(editor.document.fileName);
      const fileKey = cachedRemote
        ? `board:${cachedRemote}`
        : uri.scheme === MPREMOTE_FS_SCHEME
          ? `board:${uri.path}`
          : uri.scheme === "file"
            ? `local:${uri.fsPath}`
            : null;
      const sysPathPrepend =
        !cachedRemote && uri.scheme === "file" && bridge.mountState.mounted
          ? resolveMountedSubdirPath(
              uri.fsPath,
              bridge.mountState.localPath,
              bridge.mountState.mountPoint
            )
          : undefined;
      await execution.runCodeOnDevice(fileName, code, fileKey, false, undefined, sysPathPrepend);
    }),

    vscode.commands.registerCommand("espMpremote.runTreeFileDisabled", () => {
      // Intentionally disabled when no device is connected
    }),

    vscode.commands.registerCommand(
      "espMpremote.switchTreeFile",
      async (item?: DeviceFileTreeItem | LocalFileTreeItem) => {
        await vscode.commands.executeCommand("espMpremote.runTreeFile", item);
      }
    ),

    vscode.commands.registerCommand(
      "espMpremote.runTreeFile",
      async (item?: DeviceFileTreeItem | LocalFileTreeItem) => {
        if (!bridge.currentPort || !item) {
          return;
        }
        const runPort = bridge.currentPort;
        try {
          // Stop any running script FIRST so reading a board file never blocks on port_lock
          await execution.stopRunningTaskIfAny();

          let code: string;
          let label: string;
          let fileKey: string;
          let softResetOverride: boolean | undefined;
          let sysPathPrepend: string | undefined;
          if (item instanceof LocalFileTreeItem) {
            label = path.basename(item.fullPath);
            code = fs.readFileSync(item.fullPath, "utf-8");
            fileKey = `local:${item.fullPath}`;
            if (bridge.mountState.mounted) {
              sysPathPrepend = resolveMountedSubdirPath(
                item.fullPath,
                bridge.mountState.localPath,
                bridge.mountState.mountPoint
              );
            }
          } else {
            label = item.entry.path;
            const softResetBeforeRun = vscode.workspace
              .getConfiguration("espMpremote")
              .get<boolean>("softResetBeforeRun", true);
            if (softResetBeforeRun) {
              // Silence background timers/BLE before reading from flash so we don't soft-reset twice
              await bridge.softReset(true);
              const buf = await bridge.readFile(item.entry.path);
              code = buf.toString("utf-8");
            } else {
              const buf = await execution.runWithUartRecovery(
                `Reading '${item.entry.path}'`,
                () => bridge.readFile(item.entry.path)
              );
              code = buf.toString("utf-8");
            }
            softResetOverride = false;
            fileKey = `board:${item.entry.path}`;
          }
          await execution.runCodeOnDevice(
            label,
            code,
            fileKey,
            true,
            softResetOverride,
            sysPathPrepend
          );
        } catch (err) {
          if (err instanceof UartRecoveryCancelledError) {
            return;
          }
          execution.reportRunFailure(err, runPort);
        }
      }
    ),
  ];
}
