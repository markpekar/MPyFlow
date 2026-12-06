import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { MpremoteBridge } from "../bridge/MpremoteBridge";
import { ExecutionController } from "../execution/ExecutionController";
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
      const editor = vscode.window.activeTextEditor;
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
      await execution.runCodeOnDevice(fileName, code, fileKey);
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
          if (item instanceof LocalFileTreeItem) {
            label = path.basename(item.fullPath);
            code = fs.readFileSync(item.fullPath, "utf-8");
            fileKey = `local:${item.fullPath}`;
          } else {
            label = item.entry.path;
            const buf = await bridge.readFile(item.entry.path);
            code = buf.toString("utf-8");
            fileKey = `board:${item.entry.path}`;
          }
          await execution.runCodeOnDevice(label, code, fileKey, true);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          execution.reportRunFailure(msg, runPort);
        }
      }
    ),
  ];
}
