import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { MpremoteBridge } from "../bridge/MpremoteBridge";
import { BoardCacheManager } from "../fs/BoardCacheManager";
import { ExtensionLogger } from "../utils/ExtensionLogger";
import { ExplorerTreeProvider } from "../views/ExplorerTreeProvider";
import {
  ensureManagedEnvironment,
  ensureStubsPackage,
  getExistingManagedEnvironment,
  getInstalledMpremoteVersion,
  isMpremoteVersionTested,
  ManagedEnvironment,
  MPREMOTE_PIP_SPEC,
  resolveStubsPackageForPlatform,
  SUPPORTED_STUBS_PACKAGES,
} from "./EnvironmentManager";
import {
  configureWorkspaceMicroPythonIntelliSense,
  isMicroPythonWorkspaceFolder,
} from "./IntelliSenseConfigurator";

/**
 * Manages the isolated Python `.venv`, `mpremote` version checks, MicroPython stub packages,
 * and workspace IntelliSense settings.
 */
export class EnvController {
  public static readonly WORKSPACE_MARKER_KEY = "mpyflow.isMicroPythonWorkspace";
  private currentEnv: ManagedEnvironment | undefined;
  private versionPromptOpen = false;
  private pythonPromptOpen = false;
  private pythonPromptChecked = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly bridge: MpremoteBridge,
    private readonly logger: ExtensionLogger,
    private readonly boardCache: BoardCacheManager,
    private readonly explorerProvider: ExplorerTreeProvider,
    private readonly updateStatusBar: (customText?: string) => void
  ) {}

  public get env(): ManagedEnvironment | undefined {
    return this.currentEnv;
  }

  private getTypingsRootDir(): string {
    return path.join(this.context.globalStorageUri.fsPath, "typings");
  }

  public hasWorkspaceMarker(): boolean {
    return (
      this.context.workspaceState?.get<boolean>(EnvController.WORKSPACE_MARKER_KEY, false) === true
    );
  }

  public async markMicroPythonWorkspace(): Promise<void> {
    if (this.context.workspaceState?.update) {
      await this.context.workspaceState.update(EnvController.WORKSPACE_MARKER_KEY, true);
    }
  }

  public getRecognizedWorkspaceFolders(typingsRootDir?: string): vscode.WorkspaceFolder[] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      return [];
    }
    if (this.hasWorkspaceMarker()) {
      return [...folders];
    }
    const rootDir = typingsRootDir ?? this.getTypingsRootDir();
    return folders.filter((folder) => isMicroPythonWorkspaceFolder(folder.uri.fsPath, rootDir));
  }

  public isMicroPythonWorkspace(typingsRootDir?: string): boolean {
    if (this.hasWorkspaceMarker()) {
      return true;
    }
    return this.getRecognizedWorkspaceFolders(typingsRootDir).length > 0;
  }

  public applyIntelliSenseToWorkspaces(
    env: ManagedEnvironment,
    notify = false,
    targetFolders?: readonly vscode.WorkspaceFolder[]
  ): void {
    this.boardCache.writePyrightConfig(env);
    const folders = targetFolders ?? vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      if (notify) {
        vscode.window.showWarningMessage(
          "Open a workspace folder first to configure MicroPython IntelliSense."
        );
      }
      return;
    }
    let skippedWarning: string | undefined;
    for (const folder of folders) {
      const res = configureWorkspaceMicroPythonIntelliSense(
        folder.uri.fsPath,
        env.pythonPath,
        env.stubsDir,
        env.typingsRootDir
      );
      if (res.skipped) {
        skippedWarning = res.warning;
        this.logger.log(`[intellisense] Skipped ${res.settingsPath}: ${res.warning}`);
      } else {
        this.logger.log(
          `[intellisense] Configured ${res.settingsPath} (stubs: ${res.stubsDir})`
        );
      }
    }
    if (notify) {
      if (skippedWarning) {
        vscode.window.showWarningMessage(
          `MicroPython IntelliSense did not modify workspace settings.json: ${skippedWarning}`
        );
      } else {
        vscode.window.showInformationMessage(
          `MicroPython IntelliSense configured (${env.stubsPackage}).`
        );
      }
    }
  }

  public async checkPythonExtension(force = false): Promise<void> {
    if (this.pythonPromptChecked) {
      return;
    }
    if (!force && !this.isMicroPythonWorkspace()) {
      return;
    }
    const cfg = vscode.workspace.getConfiguration("espMpremote");
    if (!cfg.get<boolean>("autoConfigureIntelliSense", true)) {
      return;
    }
    if (vscode.extensions.getExtension("ms-python.python")) {
      return;
    }
    if (this.context.globalState.get<boolean>("dismissedPythonExtPrompt", false)) {
      return;
    }
    if (this.pythonPromptOpen) {
      return;
    }
    this.pythonPromptOpen = true;
    this.pythonPromptChecked = true;
    try {
      const choice = await vscode.window.showInformationMessage(
        "Install the Python extension (Pylance) to enable MicroPython autocomplete and type hints.",
        "Install Python Extension",
        "Don't Show Again"
      );
      if (choice === "Install Python Extension") {
        await vscode.commands.executeCommand(
          "workbench.extensions.installExtension",
          "ms-python.python"
        );
      } else if (choice === "Don't Show Again") {
        await this.context.globalState.update("dismissedPythonExtPrompt", true);
      }
    } finally {
      this.pythonPromptOpen = false;
    }
  }

  public async checkMpremoteVersion(pythonPath: string): Promise<void> {
    const version = await getInstalledMpremoteVersion(pythonPath);
    if (!version) {
      this.logger.log("[env] mpremote is not installed in the active Python environment.");
      return;
    }
    const tested = isMpremoteVersionTested(version);
    this.logger.log(
      `[env] mpremote ${version}, tested range: ${MPREMOTE_PIP_SPEC}` +
        (tested ? "" : " — UNTESTED VERSION")
    );

    const ignoreKey = "mpremoteUntestedIgnoredVersion";
    if (
      tested ||
      this.versionPromptOpen ||
      this.context.globalState.get<string>(ignoreKey) === version
    ) {
      return;
    }

    const installTested = "Install Tested Version";
    const ignore = "Ignore for This Version";
    this.versionPromptOpen = true;
    try {
      const action = await vscode.window.showWarningMessage(
        `mpremote ${version} has not been tested with MPyFlow (tested: ${MPREMOTE_PIP_SPEC}). ` +
          "Some features may not work.",
        ...(this.currentEnv ? [installTested] : []),
        ignore
      );
      if (action === installTested) {
        await this.setupLocalEnvAndStartBridge(false, true);
      } else if (action === ignore) {
        await this.context.globalState.update(ignoreKey, version);
      }
    } finally {
      this.versionPromptOpen = false;
    }
  }

  public async startBridgeAndCheckDevices(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration("espMpremote");
    const autoIntelliSense = cfg.get<boolean>("autoConfigureIntelliSense", true);
    const preferredPython = cfg.get<string>("pythonPath", "python");
    const stubsPackage = cfg.get<string>("stubsPackage", "auto");

    const storageRoot = this.context.globalStorageUri.fsPath;
    const venvDir = path.join(storageRoot, "venv");
    const typingsRootDir = path.join(storageRoot, "typings");

    this.explorerProvider.setInitializing(true, "Checking connected devices...");
    this.updateStatusBar("$(sync~spin) MPyFlow: Checking devices...");
    try {
      let startupStubsPkg = stubsPackage;
      if (stubsPackage === "auto") {
        const savedAuto = this.context.globalState.get<string>("lastAutoStubsPackage");
        if (
          typeof savedAuto === "string" &&
          savedAuto.length > 0 &&
          fs.existsSync(path.join(typingsRootDir, savedAuto))
        ) {
          startupStubsPkg = savedAuto;
        }
      }
      const existingEnv = getExistingManagedEnvironment(venvDir, typingsRootDir, startupStubsPkg);
      if (existingEnv) {
        this.currentEnv = existingEnv;
        this.bridge.restart(existingEnv.pythonPath);
        this.boardCache.writePyrightConfig(existingEnv);
        if (autoIntelliSense && fs.existsSync(existingEnv.stubsDir)) {
          const recognizedFolders = this.getRecognizedWorkspaceFolders(existingEnv.typingsRootDir);
          if (recognizedFolders.length > 0) {
            this.applyIntelliSenseToWorkspaces(existingEnv, false, recognizedFolders);
          }
        }
      } else {
        this.bridge.restart(preferredPython);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.log(`[ext] Startup device check warning: ${msg}`);
    } finally {
      this.explorerProvider.setInitializing(false);
      await this.explorerProvider.refreshDevices();
      this.updateStatusBar();
    }
    void this.checkMpremoteVersion(this.currentEnv?.pythonPath ?? preferredPython);
  }

  public async setupLocalEnvAndStartBridge(force = false, explicit = false): Promise<void> {
    const cfg = vscode.workspace.getConfiguration("espMpremote");
    const autoSetup = cfg.get<boolean>("autoSetupEnv", true);
    const autoDownloadPython = cfg.get<boolean>("autoDownloadPython", true);
    const autoIntelliSense = cfg.get<boolean>("autoConfigureIntelliSense", true);
    const preferredPython = cfg.get<string>("pythonPath", "python");
    const stubsPackage = cfg.get<string>("stubsPackage", "auto");

    if (!autoSetup && !force && !explicit) {
      this.bridge.restart(preferredPython);
      this.explorerProvider.setInitializing(false);
      await this.explorerProvider.refreshDevices();
      return;
    }

    const storageRoot = this.context.globalStorageUri.fsPath;
    const venvDir = path.join(storageRoot, "venv");
    const typingsRootDir = path.join(storageRoot, "typings");

    this.explorerProvider.setInitializing(true, "Setting up local Python & MicroPython...");
    this.updateStatusBar("$(sync~spin) MPyFlow: Setting up Python & MicroPython...");
    try {
      const env = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: force
            ? "Reinstalling local Python, mpremote & MicroPython stubs..."
            : "Setting up local Python, mpremote & MicroPython stubs...",
          cancellable: false,
        },
        async (progress) => {
          return ensureManagedEnvironment({
            basePython: preferredPython,
            venvDir,
            typingsRootDir,
            stubsPackage,
            autoDownloadPython,
            force,
            onLog: (line) => {
              this.logger.log(line);
              if (line.includes("Downloading standalone bootstrapper")) {
                progress.report({ message: "Downloading standalone Python bootstrapper (uv)..." });
              } else if (line.includes("Creating standalone Python")) {
                progress.report({ message: "Downloading standalone Python 3.12..." });
              } else if (line.includes("Creating local Python")) {
                progress.report({ message: "Creating local venv..." });
              } else if (line.includes("Installing mpremote")) {
                progress.report({ message: "Installing mpremote..." });
              } else if (line.includes("Installing MicroPython stubs")) {
                progress.report({ message: "Installing MicroPython stubs..." });
              }
            },
          });
        }
      );

      this.currentEnv = env;
      this.bridge.restart(env.pythonPath);
      void this.checkMpremoteVersion(env.pythonPath);

      if (autoIntelliSense || force) {
        const targetFolders = force
          ? undefined
          : this.getRecognizedWorkspaceFolders(env.typingsRootDir);
        if (force || (targetFolders && targetFolders.length > 0)) {
          this.applyIntelliSenseToWorkspaces(env, false, targetFolders);
        }
      }

      if (env.createdNow) {
        vscode.window.showInformationMessage(
          `MPyFlow ready: local Python venv, mpremote & ${env.stubsPackage} installed.`
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.log(`[env] Setup failed: ${msg}`);
      vscode.window.showErrorMessage(
        `Failed to set up local Python / MicroPython environment: ${msg}`
      );
      // Fallback to configured Python so user can still test if mpremote is global
      this.bridge.restart(preferredPython);
    } finally {
      this.explorerProvider.setInitializing(false);
      this.updateStatusBar();
      await this.explorerProvider.refreshDevices();
    }
  }

  public async syncStubsForConnectedPlatform(platform: string): Promise<void> {
    await this.markMicroPythonWorkspace();
    const cfg = vscode.workspace.getConfiguration("espMpremote");
    const configuredStubs = cfg.get<string>("stubsPackage", "auto");
    const autoIntelliSense = cfg.get<boolean>("autoConfigureIntelliSense", true);
    if (!this.currentEnv) {
      void this.checkPythonExtension(true);
      return;
    }
    if (configuredStubs === "auto") {
      const detectedPkg = resolveStubsPackageForPlatform(platform);
      if (detectedPkg !== this.currentEnv.stubsPackage) {
        this.logger.log(
          `[env] Auto-detected platform '${platform}' -> switching stubs to '${detectedPkg}'`
        );
        const stubs = await ensureStubsPackage(
          this.currentEnv.pythonPath,
          this.currentEnv.typingsRootDir,
          detectedPkg,
          false,
          (line) => this.logger.log(line)
        );
        this.currentEnv = {
          ...this.currentEnv,
          stubsDir: stubs.stubsDir,
          stubsPackage: stubs.stubsPackage,
        };
        await this.context.globalState.update("lastAutoStubsPackage", stubs.stubsPackage);
      }
    }
    if (autoIntelliSense) {
      this.applyIntelliSenseToWorkspaces(this.currentEnv, false);
    }
    void this.checkPythonExtension(true);
  }

  public async selectBoardStubs(): Promise<void> {
    const picked = await vscode.window.showQuickPick(
      SUPPORTED_STUBS_PACKAGES.map((pkg) => ({
        label: pkg,
        description:
          pkg === "auto"
            ? "Auto-detect connected board (ESP32, RP2, STM32, ESP8266, SAMD...)"
            : pkg === this.currentEnv?.stubsPackage
              ? "Active"
              : "",
      })),
      { placeHolder: "Select MicroPython stubs package for IntelliSense" }
    );
    if (!picked) {
      return;
    }

    await vscode.workspace
      .getConfiguration("espMpremote")
      .update("stubsPackage", picked.label, vscode.ConfigurationTarget.Global);
    await this.markMicroPythonWorkspace();

    if (!this.currentEnv) {
      await this.setupLocalEnvAndStartBridge(false);
      void this.checkPythonExtension(true);
      return;
    }

    let targetStubsPkg: string = picked.label;
    if (
      targetStubsPkg === "auto" &&
      this.bridge.currentPort &&
      this.bridge.connectionState !== "busy"
    ) {
      try {
        const info = await this.bridge.getDeviceInfo();
        targetStubsPkg = resolveStubsPackageForPlatform(info.platform);
        await this.context.globalState.update("lastAutoStubsPackage", targetStubsPkg);
      } catch {
        // Fall back to universal stdlib stubs if querying the board fails
      }
    }

    const stubs = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Switching MicroPython stubs to ${targetStubsPkg}...`,
      },
      () =>
        ensureStubsPackage(
          this.currentEnv!.pythonPath,
          this.currentEnv!.typingsRootDir,
          targetStubsPkg,
          false,
          (line) => this.logger.log(line)
        )
    );
    this.currentEnv = {
      ...this.currentEnv,
      stubsDir: stubs.stubsDir,
      stubsPackage: stubs.stubsPackage,
    };
    this.applyIntelliSenseToWorkspaces(this.currentEnv, true);
    void this.checkPythonExtension(true);
  }
}
