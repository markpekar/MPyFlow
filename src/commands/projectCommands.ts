import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { EnvController } from "../env/EnvController";
import { ExtensionLogger } from "../utils/ExtensionLogger";
import { ExplorerTreeProvider } from "../views/ExplorerTreeProvider";
import {
  PROJECT_TEMPLATES,
  ProjectTemplate,
  scaffoldMicroPythonProject,
} from "./projectTemplates";

export { PROJECT_TEMPLATES, ProjectTemplate, scaffoldMicroPythonProject };

export interface ProjectCommandDeps {
  envController: EnvController;
  explorerProvider: ExplorerTreeProvider;
  logger: ExtensionLogger;
}

export function registerProjectCommands(deps: ProjectCommandDeps): vscode.Disposable[] {
  const { envController, explorerProvider, logger } = deps;

  return [
    vscode.commands.registerCommand("espMpremote.initProject", async () => {
      const folders = vscode.workspace.workspaceFolders;
      if (!folders || folders.length === 0) {
        vscode.window.showWarningMessage(
          "Open a workspace folder first to initialize a MicroPython project."
        );
        return;
      }

      let targetFolder = folders[0];
      if (folders.length > 1) {
        const pickedFolder = await vscode.window.showQuickPick(
          folders.map((folder) => ({
            label: folder.name,
            description: folder.uri.fsPath,
            folder,
          })),
          { placeHolder: "Select workspace folder to initialize as a MicroPython project" }
        );
        if (!pickedFolder) {
          return;
        }
        targetFolder = pickedFolder.folder;
      }

      const pickedTemplate = await vscode.window.showQuickPick(
        PROJECT_TEMPLATES.map((t) => ({
          label: t.label,
          description: t.description,
          detail: t.detail,
          templateId: t.id,
        })),
        { placeHolder: "Choose a MicroPython starter template" }
      );
      if (!pickedTemplate) {
        return;
      }

      const mainPyPath = path.join(targetFolder.uri.fsPath, "main.py");
      let overwriteMain = false;
      if (fs.existsSync(mainPyPath)) {
        const choice = await vscode.window.showQuickPick(
          [
            {
              label: "Keep Existing main.py (Add Missing Only)",
              description: "Only create boot.py / .mpyignore if missing",
              overwrite: false,
            },
            {
              label: "Overwrite main.py",
              description: "Replace main.py with the selected template",
              overwrite: true,
            },
          ],
          { placeHolder: "main.py already exists in this folder" }
        );
        if (!choice) {
          return;
        }
        overwriteMain = choice.overwrite;
      }

      const { created, skipped } = scaffoldMicroPythonProject(
        targetFolder.uri.fsPath,
        pickedTemplate.templateId,
        overwriteMain
      );

      await envController.markMicroPythonWorkspace();
      const autoIntelliSense = vscode.workspace
        .getConfiguration("espMpremote")
        .get<boolean>("autoConfigureIntelliSense", true);
      if (envController.env && autoIntelliSense) {
        envController.applyIntelliSenseToWorkspaces(envController.env, false, [targetFolder]);
      }
      void envController.checkPythonExtension(true);

      explorerProvider.refreshViewOnly();

      if (fs.existsSync(mainPyPath)) {
        await vscode.window.showTextDocument(vscode.Uri.file(mainPyPath), { preview: false });
      }

      logger.log(
        `[project] Initialized '${targetFolder.name}' (${pickedTemplate.templateId}): created=[${created.join(", ")}], skipped=[${skipped.join(", ")}]`
      );
      const createdText = created.length > 0 ? `Created: ${created.join(", ")}` : "No new files created";
      const skippedText = skipped.length > 0 ? ` • Skipped existing: ${skipped.join(", ")}` : "";
      vscode.window.showInformationMessage(`${createdText}${skippedText}`);
    }),
  ];
}
