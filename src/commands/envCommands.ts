import * as vscode from "vscode";
import { EnvController } from "../env/EnvController";

export function registerEnvCommands(envController: EnvController): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand("espMpremote.setupEnvironment", async () => {
      await envController.setupLocalEnvAndStartBridge(true);
    }),

    vscode.commands.registerCommand("espMpremote.configureIntelliSense", async () => {
      await envController.markMicroPythonWorkspace();
      if (!envController.env) {
        await envController.setupLocalEnvAndStartBridge(false);
      }
      if (envController.env) {
        envController.applyIntelliSenseToWorkspaces(envController.env, true);
      }
      void envController.checkPythonExtension(true);
    }),

    vscode.commands.registerCommand("espMpremote.selectBoardStubs", async () => {
      await envController.selectBoardStubs();
    }),
  ];
}
