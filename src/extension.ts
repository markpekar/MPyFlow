import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { DeviceStateEvent, MpremoteBridge } from "./bridge/MpremoteBridge";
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
} from "./env/EnvironmentManager";
import { configureWorkspaceMicroPythonIntelliSense } from "./env/IntelliSenseConfigurator";
import { DeviceFileSystemProvider, MPREMOTE_FS_SCHEME } from "./fs/DeviceFileSystemProvider";
import { syncBoardToProject, syncProjectToBoard } from "./fs/ProjectSync";
import { ReplTerminal } from "./terminal/ReplTerminal";
import {
  DeviceFileTreeItem,
  DeviceTreeItem,
  ExplorerTreeProvider,
  LocalFileTreeItem,
  SectionTreeItem,
} from "./views/ExplorerTreeProvider";

let bridge: MpremoteBridge | undefined;
let replTerminalInstance: vscode.Terminal | undefined;
let replPty: ReplTerminal | undefined;
let currentEnv: ManagedEnvironment | undefined;
let reconnectTimer: NodeJS.Timeout | undefined;
let activeExecPromise: Promise<void> | null = null;
const boardCacheToRemote = new Map<string, string>();

function normalizeFsKey(fsPath: string): string {
  const resolved = path.resolve(fsPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("MPyFlow");
  let outputDisposed = false;
  const safeLog = (line: string) => {
    if (outputDisposed) {
      return;
    }
    try {
      output.appendLine(line);
    } catch {
      outputDisposed = true;
    }
  };
  context.subscriptions.push({
    dispose: () => {
      outputDisposed = true;
      output.dispose();
    },
  });

  const config = vscode.workspace.getConfiguration("espMpremote");
  const basePython = config.get<string>("pythonPath", "python");
  const bridgeScriptPath = path.join(context.extensionPath, "python", "bridge.py");

  bridge = new MpremoteBridge(basePython, bridgeScriptPath);
  bridge.on("log", (line: string) => safeLog(line));

  context.subscriptions.push({
    dispose: () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      bridge?.dispose();
    },
  });

  const boardCacheRoot = path.join(context.globalStorageUri.fsPath, "board-cache");

  const writeBoardCachePyrightConfig = (env: ManagedEnvironment) => {
    try {
      fs.mkdirSync(boardCacheRoot, { recursive: true });
      const normStubs = env.stubsDir.replace(/\\/g, "/");
      const pyrightCfg = {
        stubPath: normStubs,
        extraPaths: [normStubs],
        reportMissingModuleSource: "none",
      };
      fs.writeFileSync(
        path.join(boardCacheRoot, "pyrightconfig.json"),
        JSON.stringify(pyrightCfg, null, 2) + "\n",
        "utf-8"
      );
    } catch {
      // ignore if storage root is read-only
    }
  };

  const getBoardCachePath = (
    remotePath: string
  ): { cleanRemote: string; localCachePath: string } | null => {
    if (!bridge?.currentPort) {
      return null;
    }
    const cleanRemote = remotePath.startsWith("/") ? remotePath : `/${remotePath}`;
    const safePortDir = bridge.currentPort.replace(/[^a-zA-Z0-9._-]/g, "_");
    const relSegments = cleanRemote.split("/").filter(Boolean);
    return {
      cleanRemote,
      localCachePath: path.join(boardCacheRoot, safePortDir, ...relSegments),
    };
  };

  const isBoardFileCached = (remotePath: string): boolean => {
    const resolved = getBoardCachePath(remotePath);
    if (!resolved) {
      return false;
    }
    try {
      return fs.existsSync(resolved.localCachePath) && fs.statSync(resolved.localCachePath).isFile();
    } catch {
      return false;
    }
  };

  const confirmStopRunningScript = async (
    actionDescription: string,
    confirmLabel = "Stop & Continue"
  ): Promise<boolean> => {
    if (!activeExecPromise) {
      return true;
    }
    const choice = await vscode.window.showWarningMessage(
      `${actionDescription} will stop the currently running script.`,
      { modal: true },
      confirmLabel
    );
    if (choice !== confirmLabel) {
      return false;
    }
    await stopRunningTaskIfAny();
    return true;
  };

  const openBoardFileInCache = async (
    remotePath: string,
    content?: Buffer,
    preferCacheIfRunning = false
  ): Promise<void> => {
    const resolved = getBoardCachePath(remotePath);
    if (!resolved) {
      return;
    }
    const { cleanRemote, localCachePath } = resolved;

    if (currentEnv) {
      writeBoardCachePyrightConfig(currentEnv);
    }

    let openedFromCacheWhileRunning = false;
    if (content !== undefined) {
      fs.mkdirSync(path.dirname(localCachePath), { recursive: true });
      fs.writeFileSync(localCachePath, content);
    } else if (preferCacheIfRunning && activeExecPromise && isBoardFileCached(cleanRemote)) {
      // Reuse existing shadow cache so viewing an already-opened file does not interrupt a running script
      openedFromCacheWhileRunning = true;
    } else {
      if (
        !(await confirmStopRunningScript(
          `Opening '${cleanRemote}' from the board`,
          "Stop & Open"
        ))
      ) {
        return;
      }
      const data = await bridge!.readFile(cleanRemote);
      fs.mkdirSync(path.dirname(localCachePath), { recursive: true });
      fs.writeFileSync(localCachePath, data);
    }

    boardCacheToRemote.set(normalizeFsKey(localCachePath), cleanRemote);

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
  };

  // Auto-upload cached board files back to the connected board on Ctrl+S
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async (doc) => {
      if (doc.uri.scheme !== "file") {
        return;
      }
      const remotePath = boardCacheToRemote.get(normalizeFsKey(doc.uri.fsPath));
      if (!remotePath) {
        return;
      }
      if (!bridge?.currentPort) {
        vscode.window.showWarningMessage(
          `Saved locally, but no MicroPython device is connected to upload '${remotePath}'.`
        );
        return;
      }
      try {
        if (activeExecPromise) {
          const proceed = await confirmStopRunningScript(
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
        const res = await bridge.writeFile(remotePath, content);
        explorerProvider.refreshBoardFiles();
        vscode.window.setStatusBarMessage(
          `$(cloud-upload) Saved ${remotePath} to ${bridge.currentPort} (${res.bytes} B)`,
          3000
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Failed to save '${remotePath}' to board: ${msg}`);
      }
    })
  );

  // Virtual FileSystemProvider for mpremote:/// URIs
  const deviceFsProvider = new DeviceFileSystemProvider(bridge);
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(MPREMOTE_FS_SCHEME, deviceFsProvider, {
      isCaseSensitive: true,
    })
  );

  // Unified Explorer Tree View with Drag & Drop (Repository -> On Board)
  const explorerProvider = new ExplorerTreeProvider(
    bridge,
    isBoardFileCached,
    confirmStopRunningScript
  );
  const explorerTreeView = vscode.window.createTreeView("espMpremote.explorer", {
    treeDataProvider: explorerProvider,
    dragAndDropController: explorerProvider,
    canSelectMany: true,
    showCollapseAll: true,
  });

  context.subscriptions.push(explorerTreeView);

  // Status Bar & Context Keys
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = "espMpremote.connectDevice";
  const setScriptRunning = (running: boolean, fileKey: string | null = null) => {
    void vscode.commands.executeCommand("setContext", "espMpremote.isScriptRunning", running);
    explorerProvider.setRunningFile(running ? fileKey : null);
  };
  setScriptRunning(false);
  const syncConnectedContext = () => {
    const isConnected = Boolean(bridge?.currentPort && bridge?.connectionState !== "offline");
    void vscode.commands.executeCommand("setContext", "espMpremote.hasConnectedDevice", isConnected);
    if (!isConnected) {
      setScriptRunning(false);
    }
  };
  const updateStatusBar = (customText?: string) => {
    syncConnectedContext();
    if (customText) {
      statusBar.text = customText;
      return;
    }
    const port = bridge?.currentPort;
    const state = bridge?.connectionState ?? "offline";
    if (!port || state === "offline") {
      statusBar.text = "$(circuit-board) MPyFlow: Disconnected";
      statusBar.tooltip = "Click to connect to a MicroPython device";
    } else if (state === "busy") {
      statusBar.text = `$(sync~spin) MPyFlow: ${port} (busy)`;
      statusBar.tooltip = "Running operation on device";
    } else {
      statusBar.text = `$(plug) MPyFlow: ${port}`;
      statusBar.tooltip = "Connected — click to switch device";
    }
  };
  const cancelReconnect = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const scheduleReconnect = (port: string) => {
    cancelReconnect();
    const timeoutMs = vscode.workspace
      .getConfiguration("espMpremote")
      .get<number>("reconnectTimeoutMs", 5000);
    if (!timeoutMs || timeoutMs <= 0) {
      return;
    }
    output.appendLine(
      `[ext] Connection to ${port} lost unexpectedly. Will attempt reconnect in ${timeoutMs} ms...`
    );
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = undefined;
      if (!bridge || bridge.currentPort) {
        return;
      }
      const baudrate = vscode.workspace
        .getConfiguration("espMpremote")
        .get<number>("baudrate", 115200);
      try {
        await bridge.connect(port, baudrate);
        output.appendLine(`[ext] Reconnected to ${port}`);
        explorerProvider.refreshViewOnly();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        output.appendLine(`[ext] Reconnect to ${port} failed: ${msg}`);
      }
    }, timeoutMs);
  };

  bridge.on("deviceState", (ev: DeviceStateEvent) => {
    updateStatusBar();
    if (ev.state === "offline" && ev.unexpected && ev.port) {
      scheduleReconnect(ev.port);
    } else if (ev.state !== "offline") {
      cancelReconnect();
    }
  });
  updateStatusBar();
  statusBar.show();
  context.subscriptions.push(statusBar);

  const applyIntelliSenseToWorkspaces = (env: ManagedEnvironment, notify = false) => {
    writeBoardCachePyrightConfig(env);
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      if (notify) {
        vscode.window.showWarningMessage(
          "Open a workspace folder first to configure MicroPython IntelliSense."
        );
      }
      return;
    }
    for (const folder of folders) {
      const res = configureWorkspaceMicroPythonIntelliSense(
        folder.uri.fsPath,
        env.pythonPath,
        env.stubsDir,
        env.typingsRootDir
      );
      output.appendLine(
        `[intellisense] Configured ${res.settingsPath} (stubs: ${res.stubsDir})`
      );
    }
    if (notify) {
      vscode.window.showInformationMessage(
        `MicroPython IntelliSense configured (${env.stubsPackage}).`
      );
    }
  };

  const checkPythonExtension = async () => {
    const cfg = vscode.workspace.getConfiguration("espMpremote");
    if (!cfg.get<boolean>("autoConfigureIntelliSense", true)) {
      return;
    }
    if (vscode.extensions.getExtension("ms-python.python")) {
      return;
    }
    if (context.globalState.get<boolean>("dismissedPythonExtPrompt", false)) {
      return;
    }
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
      await context.globalState.update("dismissedPythonExtPrompt", true);
    }
  };

  let versionPromptOpen = false;
  /**
   * Logs the mpremote version used by the sidecar and shows a notification if it is
   * outside the tested range (e.g. user manually upgraded to a newer/preview release).
   */
  const checkMpremoteVersion = async (pythonPath: string): Promise<void> => {
    const version = await getInstalledMpremoteVersion(pythonPath);
    if (!version) {
      safeLog("[env] mpremote is not installed in the active Python environment.");
      return;
    }
    const tested = isMpremoteVersionTested(version);
    safeLog(
      `[env] mpremote ${version}, tested range: ${MPREMOTE_PIP_SPEC}` +
        (tested ? "" : " — UNTESTED VERSION")
    );

    const ignoreKey = "mpremoteUntestedIgnoredVersion";
    if (tested || versionPromptOpen || context.globalState.get<string>(ignoreKey) === version) {
      return;
    }

    const installTested = "Install Tested Version";
    const ignore = "Ignore for This Version";
    versionPromptOpen = true;
    try {
      const action = await vscode.window.showWarningMessage(
        `mpremote ${version} has not been tested with MPyFlow (tested: ${MPREMOTE_PIP_SPEC}). ` +
          "Some features may not work.",
        ...(currentEnv ? [installTested] : []),
        ignore
      );
      if (action === installTested) {
        await setupLocalEnvAndStartBridge(false, true);
      } else if (action === ignore) {
        await context.globalState.update(ignoreKey, version);
      }
    } finally {
      versionPromptOpen = false;
    }
  };

  const startBridgeAndCheckDevices = async (): Promise<void> => {
    const cfg = vscode.workspace.getConfiguration("espMpremote");
    const autoIntelliSense = cfg.get<boolean>("autoConfigureIntelliSense", true);
    const preferredPython = cfg.get<string>("pythonPath", "python");
    const stubsPackage = cfg.get<string>("stubsPackage", "auto");

    const storageRoot = context.globalStorageUri.fsPath;
    const venvDir = path.join(storageRoot, "venv");
    const typingsRootDir = path.join(storageRoot, "typings");

    explorerProvider.setInitializing(true, "Checking connected devices...");
    updateStatusBar("$(sync~spin) ESP: Checking devices...");
    try {
      const existingEnv = getExistingManagedEnvironment(venvDir, typingsRootDir, stubsPackage);
      if (existingEnv) {
        currentEnv = existingEnv;
        bridge?.restart(existingEnv.pythonPath);
        if (autoIntelliSense && fs.existsSync(existingEnv.stubsDir)) {
          applyIntelliSenseToWorkspaces(existingEnv, false);
        }
      } else {
        bridge?.restart(preferredPython);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      safeLog(`[ext] Startup device check warning: ${msg}`);
    } finally {
      explorerProvider.setInitializing(false);
      await explorerProvider.refreshDevices();
      updateStatusBar();
    }
    void checkMpremoteVersion(currentEnv?.pythonPath ?? preferredPython);
  };

  const setupLocalEnvAndStartBridge = async (force = false, explicit = false): Promise<void> => {
    const cfg = vscode.workspace.getConfiguration("espMpremote");
    const autoSetup = cfg.get<boolean>("autoSetupEnv", true);
    const autoDownloadPython = cfg.get<boolean>("autoDownloadPython", true);
    const autoIntelliSense = cfg.get<boolean>("autoConfigureIntelliSense", true);
    const preferredPython = cfg.get<string>("pythonPath", "python");
    const stubsPackage = cfg.get<string>("stubsPackage", "auto");

    if (!autoSetup && !force && !explicit) {
      bridge?.restart(preferredPython);
      explorerProvider.setInitializing(false);
      await explorerProvider.refreshDevices();
      return;
    }

    const storageRoot = context.globalStorageUri.fsPath;
    const venvDir = path.join(storageRoot, "venv");
    const typingsRootDir = path.join(storageRoot, "typings");

    explorerProvider.setInitializing(true, "Setting up local Python & MicroPython...");
    updateStatusBar("$(sync~spin) MPyFlow: Setting up Python & MicroPython...");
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
              safeLog(line);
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

      currentEnv = env;
      bridge?.restart(env.pythonPath);
      void checkMpremoteVersion(env.pythonPath);

      if (autoIntelliSense || force) {
        applyIntelliSenseToWorkspaces(env, false);
      }

      if (env.createdNow) {
        vscode.window.showInformationMessage(
          `ESP MicroPython ready: local Python venv, mpremote & ${env.stubsPackage} installed.`
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      output.appendLine(`[env] Setup failed: ${msg}`);
      vscode.window.showErrorMessage(
        `Failed to set up local Python / MicroPython environment: ${msg}`
      );
      // Fallback to configured Python so user can still test if mpremote is global
      bridge?.restart(preferredPython);
    } finally {
      explorerProvider.setInitializing(false);
      updateStatusBar();
      await explorerProvider.refreshDevices();
    }
  };

  // Clean up reference if user closes the REPL terminal tab
  context.subscriptions.push(
    vscode.window.onDidCloseTerminal((term) => {
      if (term === replTerminalInstance) {
        replTerminalInstance = undefined;
        replPty = undefined;
      }
    })
  );

  const ensureReplTerminal = (preserveFocus = false): ReplTerminal => {
    if (!replTerminalInstance || !replPty) {
      replPty = new ReplTerminal(bridge!);
      replTerminalInstance = vscode.window.createTerminal({
        name: `MPyFlow Terminal (${bridge?.currentPort ?? "offline"})`,
        pty: replPty,
      });
    }
    replTerminalInstance.show(preserveFocus);
    return replPty;
  };

  const isSerialPortDisconnectError = (msg: string): boolean => {
    return (
      /ClearCommError|WriteFile failed|GetOverlappedResult failed|PermissionError\(13|Access is denied|Отказано в доступе|Device disconnected|Serial port .* is closed|The device does not recognize the command/i.test(
        msg
      )
    );
  };

  const reportRunFailure = (msg: string, port: string | null, term?: ReplTerminal) => {
    if (isSerialPortDisconnectError(msg)) {
      const target = port ?? "device";
      const summary =
        `Connection to ${target} was lost while running the script. ` +
        `The board may have reset/browned out, been unplugged, or another app accessed the port.`;
      term?.writeError(`\n${summary}\n(${msg})\n`);
      safeLog(`[ext] Serial disconnect during run on ${target}: ${msg}`);
      void vscode.window
        .showErrorMessage(summary, "Reconnect", "Driver Help")
        .then(async (choice) => {
          if (choice === "Reconnect") {
            if (port && bridge && !bridge.currentPort) {
              const baudrate = vscode.workspace
                .getConfiguration("espMpremote")
                .get<number>("baudrate", 115200);
              try {
                await bridge.connect(port, baudrate);
                explorerProvider.refreshViewOnly();
                vscode.window.setStatusBarMessage(`$(plug) Reconnected to ${port}`, 3000);
                return;
              } catch {
                // Fall back to device picker if direct reconnect fails
              }
            }
            await vscode.commands.executeCommand("espMpremote.connectDevice");
          } else if (choice === "Driver Help") {
            await vscode.commands.executeCommand("espMpremote.showDriverHelp");
          }
        });
      return;
    }
    term?.writeError(`\nRun failed: ${msg}\n`);
    vscode.window.showErrorMessage(`Run failed: ${msg}`);
  };

  const stopRunningTaskIfAny = async (): Promise<void> => {
    if (!bridge?.currentPort) {
      return;
    }
    const prev = activeExecPromise;
    if (prev) {
      safeLog("[ext] Stopping currently running script before starting new task...");
      try {
        await bridge.interrupt();
      } catch {
        // ignore interrupt errors
      }
      await Promise.race([
        prev.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 2500)),
      ]);
      if (activeExecPromise === prev) {
        activeExecPromise = null;
        setScriptRunning(false);
      }
    }
  };

  const runCodeOnDevice = async (
    label: string,
    code: string,
    fileKey: string | null = null,
    skipPreStop = false
  ) => {
    if (!bridge?.currentPort) {
      return;
    }

    // Always cancel any currently running task before starting a new script
    if (!skipPreStop) {
      await stopRunningTaskIfAny();
    }

    const runPort = bridge.currentPort;
    const term = ensureReplTerminal(false);
    term.writeBanner(`--- Running ${label} on ${runPort} ---`);
    safeLog(`--- Running ${label} on ${runPort} ---`);
    setScriptRunning(true, fileKey);
    let streamedAny = false;
    const onExecOutput = (chunk: string) => {
      streamedAny = true;
      term.writeOutput(chunk);
      if (outputDisposed) {
        return;
      }
      try {
        output.append(chunk);
      } catch {
        outputDisposed = true;
      }
    };
    bridge.on("execOutput", onExecOutput);
    const start = Date.now();

    let runPromise!: Promise<void>;
    runPromise = (async () => {
      try {
        const { stdout, stderr } = await bridge!.execCode(code, 0);
        const elapsed = Date.now() - start;
        if (stdout && !streamedAny) {
          term.writeOutput(stdout);
          try {
            output.append(stdout);
          } catch {
            // ignore if disposed
          }
        }
        const isUserInterrupt = Boolean(
          stderr && /KeyboardInterrupt:?\s*$/.test(stderr.trim())
        );
        if (isUserInterrupt) {
          term.writeOutput(`\n\x1b[33m--- Stopped (${elapsed} ms) ---\x1b[0m\n`);
          safeLog(`--- Stopped (${elapsed} ms) ---`);
        } else {
          if (stderr) {
            term.writeError(stderr);
            safeLog(`[stderr]\n${stderr}`);
            const missingMod = stderr.match(/ImportError:\s+no module named ['"]([^'"]+)['"]/i);
            if (missingMod) {
              term.writeDim(
                `Tip: Module '${missingMod[1]}' was not found on the board. ` +
                  `Drag '${missingMod[1]}.py' into On Board or run 'MicroPython: Install Package (mip)'.`
              );
            }
          }
          term.writeDim(`--- Done in ${elapsed} ms ---`);
          safeLog(`--- Done in ${elapsed} ms ---`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        reportRunFailure(msg, runPort, term);
      } finally {
        bridge?.off("execOutput", onExecOutput);
        if (activeExecPromise === runPromise) {
          activeExecPromise = null;
          setScriptRunning(false);
        }
      }
    })();

    activeExecPromise = runPromise;
    await runPromise;
  };

  // Commands
  context.subscriptions.push(
    vscode.commands.registerCommand("espMpremote.setupEnvironment", async () => {
      await setupLocalEnvAndStartBridge(true);
    }),

    vscode.commands.registerCommand("espMpremote.showDriverHelp", async () => {
      const picked = await vscode.window.showQuickPick(
        [
          {
            label: "$(link-external) Silicon Labs CP210x USB-to-UART Drivers",
            description: "Most ESP32 DevKit boards",
            url: "https://www.silabs.com/developers/usb-to-uart-bridge-vcp-drivers",
          },
          {
            label: "$(link-external) WCH CH340 / CH341 USB-Serial Drivers",
            description: "Budget ESP32 / ESP8266 / NodeMCU boards",
            url: "https://www.wch-ic.com/downloads/CH341SER_EXE.html",
          },
          {
            label: "$(link-external) FTDI VCP Drivers",
            description: "FT232 / FT2232 boards",
            url: "https://ftdichip.com/drivers/vcp-drivers/",
          },
          {
            label: "$(info) Cable & Boot Checklist",
            description: "Ensure USB cable has data lines (not charge-only) and close other serial monitors",
            url: "",
          },
        ],
        {
          placeHolder:
            "Select a USB-UART driver download page (or check your USB data cable / other serial monitors)",
        }
      );
      if (picked?.url) {
        await vscode.env.openExternal(vscode.Uri.parse(picked.url));
      }
    }),

    vscode.commands.registerCommand("espMpremote.configureIntelliSense", async () => {
      if (!currentEnv) {
        await setupLocalEnvAndStartBridge(false);
      }
      if (currentEnv) {
        applyIntelliSenseToWorkspaces(currentEnv, true);
      }
    }),

    vscode.commands.registerCommand("espMpremote.selectBoardStubs", async () => {
      const picked = await vscode.window.showQuickPick(
        SUPPORTED_STUBS_PACKAGES.map((pkg) => ({
          label: pkg,
          description:
            pkg === "auto"
              ? "Auto-detect connected board (ESP32, RP2, STM32, ESP8266, SAMD...)"
              : pkg === currentEnv?.stubsPackage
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

      if (!currentEnv) {
        await setupLocalEnvAndStartBridge(false);
        return;
      }

      const stubs = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Switching MicroPython stubs to ${picked.label}...`,
        },
        () =>
          ensureStubsPackage(
            currentEnv!.pythonPath,
            currentEnv!.typingsRootDir,
            picked.label,
            false,
            (line) => output.appendLine(line)
          )
      );
      currentEnv = {
        ...currentEnv,
        stubsDir: stubs.stubsDir,
        stubsPackage: stubs.stubsPackage,
      };
      applyIntelliSenseToWorkspaces(currentEnv, true);
    }),

    vscode.commands.registerCommand("espMpremote.refreshDevices", async () => {
      await explorerProvider.refreshDevices();
    }),

    vscode.commands.registerCommand("espMpremote.refreshFiles", async () => {
      if (activeExecPromise) {
        const proceed = await confirmStopRunningScript("Refreshing board files");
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

        // Board target
        if (
          (item instanceof SectionTreeItem && item.sectionId === "board") ||
          item instanceof DeviceFileTreeItem
        ) {
          if (!bridge?.currentPort) {
            vscode.window.showWarningMessage("Connect a device first.");
            return;
          }
          const parentDir =
            item instanceof DeviceFileTreeItem
              ? item.entry.isDir
                ? item.entry.path
                : path.posix.dirname(item.entry.path)
              : "/";
          const remotePath =
            parentDir === "/"
              ? `/${cleanName}`
              : `${parentDir.replace(/\/+$/, "")}/${cleanName}`;
          try {
            if (!(await confirmStopRunningScript(`Creating '${remotePath}' on the board`))) {
              return;
            }
            await bridge.writeFile(remotePath, Buffer.alloc(0));
            explorerProvider.refreshBoardFiles();
            await openBoardFileInCache(remotePath, Buffer.alloc(0));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(`Failed to create '${remotePath}' on board: ${msg}`);
          }
          return;
        }

        // Local repository target
        const wsFolder = vscode.workspace.workspaceFolders?.[0];
        const baseDir =
          item instanceof LocalFileTreeItem
            ? item.isDir
              ? item.fullPath
              : path.dirname(item.fullPath)
            : wsFolder?.uri.fsPath;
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

        // Board target
        if (
          (item instanceof SectionTreeItem && item.sectionId === "board") ||
          item instanceof DeviceFileTreeItem
        ) {
          if (!bridge?.currentPort) {
            vscode.window.showWarningMessage("Connect a device first.");
            return;
          }
          const parentDir =
            item instanceof DeviceFileTreeItem
              ? item.entry.isDir
                ? item.entry.path
                : path.posix.dirname(item.entry.path)
              : "/";
          const remotePath =
            parentDir === "/"
              ? `/${cleanName}`
              : `${parentDir.replace(/\/+$/, "")}/${cleanName}`;
          try {
            if (!(await confirmStopRunningScript(`Creating folder '${remotePath}' on the board`))) {
              return;
            }
            await bridge.mkdir(remotePath);
            explorerProvider.refreshBoardFiles();
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(`Failed to create folder '${remotePath}' on board: ${msg}`);
          }
          return;
        }

        // Local repository target
        const wsFolder = vscode.workspace.workspaceFolders?.[0];
        const baseDir =
          item instanceof LocalFileTreeItem
            ? item.isDir
              ? item.fullPath
              : path.dirname(item.fullPath)
            : wsFolder?.uri.fsPath;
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
      "espMpremote.connectDevice",
      async (item?: DeviceTreeItem) => {
        if (!bridge) {
          return;
        }
        let targetPort = item?.portInfo.port;
        if (!targetPort) {
          const includeMock = vscode.workspace
            .getConfiguration("espMpremote")
            .get<boolean>("enableMockDevice", false);
          const ports = await bridge.listPorts(includeMock);
          if (ports.length === 0) {
            vscode.window.showWarningMessage("No MicroPython serial devices found.");
            return;
          }
          const picked = await vscode.window.showQuickPick(
            ports.map((p) => ({
              label: p.port,
              description: p.description,
              detail: p.isMock ? "Virtual simulator (no hardware needed)" : p.hwid,
              port: p.port,
            })),
            { placeHolder: "Select ESP32 / MicroPython device to connect" }
          );
          if (!picked) {
            return;
          }
          targetPort = picked.port;
        }

        const baudrate = vscode.workspace
          .getConfiguration("espMpremote")
          .get<number>("baudrate", 115200);

        try {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Connecting to ${targetPort}...`,
            },
            async () => {
              await bridge!.connect(targetPort!, baudrate);
              const info = await bridge!.getDeviceInfo();
              safeLog(
                `[ext] Connected to ${info.port} (${info.platform}, ${info.version})`
              );

              // Auto-switch MicroPython IntelliSense stubs to match the connected board's platform
              const cfg = vscode.workspace.getConfiguration("espMpremote");
              const configuredStubs = cfg.get<string>("stubsPackage", "auto");
              const autoIntelliSense = cfg.get<boolean>("autoConfigureIntelliSense", true);
              if (configuredStubs === "auto" && currentEnv) {
                const detectedPkg = resolveStubsPackageForPlatform(info.platform);
                if (detectedPkg !== currentEnv.stubsPackage) {
                  safeLog(
                    `[env] Auto-detected platform '${info.platform}' -> switching stubs to '${detectedPkg}'`
                  );
                  const stubs = await ensureStubsPackage(
                    currentEnv.pythonPath,
                    currentEnv.typingsRootDir,
                    detectedPkg,
                    false,
                    (line) => safeLog(line)
                  );
                  currentEnv = {
                    ...currentEnv,
                    stubsDir: stubs.stubsDir,
                    stubsPackage: stubs.stubsPackage,
                  };
                  if (autoIntelliSense) {
                    applyIntelliSenseToWorkspaces(currentEnv, false);
                  }
                }
              }

              vscode.window.showInformationMessage(
                `Connected to ${info.port} (${info.platform})`
              );
            }
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          safeLog(`[ext] Failed to connect to ${targetPort}: ${msg}`);
          // Clean up half-open connection if device/connect succeeded but device/info failed
          if (bridge.currentPort === targetPort) {
            try {
              await bridge.disconnect();
            } catch {
              // ignore cleanup errors
            }
          }
          const needsSetup = /mpremote|sidecar|ENOENT|not installed/i.test(msg);
          if (needsSetup) {
            const action = await vscode.window.showErrorMessage(
              `Could not connect to ${targetPort}: ${msg}`,
              "Setup Local Python & mpremote"
            );
            if (action === "Setup Local Python & mpremote") {
              await setupLocalEnvAndStartBridge(false);
            }
          } else {
            vscode.window.showErrorMessage(
              `Could not connect to ${targetPort}: ${msg}. Make sure no other program is using this port.`
            );
          }
        }

        explorerProvider.refreshViewOnly();
      }
    ),

    vscode.commands.registerCommand("espMpremote.disconnectDevice", async () => {
      if (!bridge) {
        return;
      }
      cancelReconnect();
      try {
        // Stop any running script first so device/disconnect doesn't block behind exec/run
        await stopRunningTaskIfAny();
        activeExecPromise = null;
        setScriptRunning(false);
        await bridge.disconnect();
        vscode.window.showInformationMessage("Disconnected from MicroPython device.");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        safeLog(`[ext] Disconnect error: ${msg}`);
      }
      explorerProvider.refreshViewOnly();
    }),

    vscode.commands.registerCommand("espMpremote.openRepl", async () => {
      if (!bridge?.currentPort) {
        return;
      }
      // Stop any running script first so the REPL terminal gets immediate, clean access
      await stopRunningTaskIfAny();
      ensureReplTerminal(false);
      // Request fresh friendly REPL prompt
      bridge.writeRepl("\x02");
    }),

    vscode.commands.registerCommand("espMpremote.runActiveFile", async () => {
      if (!bridge?.currentPort) {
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
        uri.scheme === "file" ? boardCacheToRemote.get(normalizeFsKey(uri.fsPath)) : undefined;
      const fileName = cachedRemote ?? path.basename(editor.document.fileName);
      const fileKey = cachedRemote
        ? `board:${cachedRemote}`
        : uri.scheme === MPREMOTE_FS_SCHEME
          ? `board:${uri.path}`
          : uri.scheme === "file"
            ? `local:${uri.fsPath}`
            : null;
      await runCodeOnDevice(fileName, code, fileKey);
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
        if (!bridge?.currentPort || !item) {
          return;
        }
        const runPort = bridge.currentPort;
        try {
          // Stop any running script FIRST so reading a board file never blocks on port_lock
          await stopRunningTaskIfAny();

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
          await runCodeOnDevice(label, code, fileKey, true);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          reportRunFailure(msg, runPort);
        }
      }
    ),

    vscode.commands.registerCommand(
      "espMpremote.mipInstall",
      async (item?: SectionTreeItem | DeviceFileTreeItem) => {
        if (!bridge?.currentPort) {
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

        if (!(await confirmStopRunningScript(`Installing '${pkg}' via mip`))) {
          return;
        }
        await stopRunningTaskIfAny();

        output.show(true);
        safeLog(
          `--- mip install ${pkg}${targetDir ? ` -> ${targetDir}` : ""} on ${bridge.currentPort} ---`
        );

        try {
          const res = await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Installing '${pkg}' via mip...`,
              cancellable: false,
            },
            async (progress) => {
              const onMipOutput = (line: string) => {
                safeLog(`[mip] ${line}`);
                progress.report({ message: line });
              };
              bridge!.on("mipOutput", onMipOutput);
              try {
                return await bridge!.mipInstall(pkg, { target: targetDir });
              } finally {
                bridge?.off("mipOutput", onMipOutput);
              }
            }
          );

          explorerProvider.refreshBoardFiles();
          safeLog(`--- mip install done (${res.package} -> ${res.target}) ---`);
          vscode.window.showInformationMessage(
            `Installed '${res.package}' to ${bridge.currentPort}:${res.target}`
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          safeLog(`[mip] Install failed: ${msg}`);
          vscode.window.showErrorMessage(`mip install failed for '${pkg}': ${msg}`);
        }
      }
    ),

    vscode.commands.registerCommand("espMpremote.syncToBoard", async () => {
      if (!bridge?.currentPort) {
        vscode.window.showWarningMessage("Connect a device first before syncing.");
        return;
      }
      const wsFolder = vscode.workspace.workspaceFolders?.[0];
      if (!wsFolder) {
        vscode.window.showWarningMessage("Open a workspace folder first to upload to board.");
        return;
      }

      if (!(await confirmStopRunningScript(`Uploading '${wsFolder.name}' to the board`))) {
        return;
      }
      await stopRunningTaskIfAny();
      output.show(true);
      safeLog(`--- Syncing project '${wsFolder.name}' -> ${bridge.currentPort} ---`);
      const start = Date.now();

      try {
        const stats = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Uploading '${wsFolder.name}' to ${bridge.currentPort}...`,
            cancellable: false,
          },
          async (progress) =>
            syncProjectToBoard(bridge!, wsFolder.uri.fsPath, (msg) => {
              safeLog(`[sync] ${msg}`);
              progress.report({ message: msg });
            })
        );

        const elapsed = Date.now() - start;
        explorerProvider.refreshBoardFiles();
        const summary = `Uploaded ${stats.transferred} file(s), ${stats.skipped} unchanged (${elapsed} ms)`;
        safeLog(`--- ${summary} ---`);
        vscode.window.showInformationMessage(summary);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        safeLog(`[sync] Upload failed: ${msg}`);
        vscode.window.showErrorMessage(`Upload project to board failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand("espMpremote.syncFromBoard", async () => {
      if (!bridge?.currentPort) {
        vscode.window.showWarningMessage("Connect a device first before downloading.");
        return;
      }
      const wsFolder = vscode.workspace.workspaceFolders?.[0];
      if (!wsFolder) {
        vscode.window.showWarningMessage("Open a workspace folder first to download from board.");
        return;
      }

      const stopNote = activeExecPromise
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

      await stopRunningTaskIfAny();
      output.show(true);
      safeLog(`--- Syncing ${bridge.currentPort} -> project '${wsFolder.name}' ---`);
      const start = Date.now();

      try {
        const stats = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Downloading from ${bridge.currentPort} to '${wsFolder.name}'...`,
            cancellable: false,
          },
          async (progress) =>
            syncBoardToProject(bridge!, wsFolder.uri.fsPath, (msg) => {
              safeLog(`[sync] ${msg}`);
              progress.report({ message: msg });
            })
        );

        const elapsed = Date.now() - start;
        explorerProvider.refreshViewOnly();
        const summary = `Downloaded ${stats.transferred} file(s), ${stats.skipped} unchanged (${elapsed} ms)`;
        safeLog(`--- ${summary} ---`);
        vscode.window.showInformationMessage(summary);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        safeLog(`[sync] Download failed: ${msg}`);
        vscode.window.showErrorMessage(`Download from board failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand("espMpremote.uploadActiveFile", async () => {
      if (!bridge?.currentPort) {
        vscode.window.showWarningMessage("Connect a device first before uploading.");
        return;
      }
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage("No active file to upload.");
        return;
      }

      const fileName = path.basename(editor.document.fileName);
      const remotePath = `/${fileName}`;
      const content = Buffer.from(editor.document.getText(), "utf-8");

      const start = Date.now();
      try {
        if (!(await confirmStopRunningScript(`Uploading '${remotePath}' to the board`))) {
          return;
        }
        const res = await bridge.writeFile(remotePath, content);
        const elapsed = Date.now() - start;
        explorerProvider.refreshBoardFiles();
        vscode.window.showInformationMessage(
          `Uploaded ${remotePath} (${res.bytes} bytes) in ${elapsed} ms`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Upload failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand(
      "espMpremote.openDeviceFile",
      async (item?: DeviceFileTreeItem) => {
        if (!bridge?.currentPort || !item) {
          return;
        }
        try {
          // Opens via local file:// shadow cache so Pylance semantic highlighting & MicroPython IntelliSense work fully; Ctrl+S auto-uploads to board.
          // If a script is running and a cached copy already exists, open it without interrupting the script; otherwise stop and read from board.
          await openBoardFileInCache(item.entry.path, undefined, true);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`Failed to read ${item.entry.path}: ${msg}`);
        }
      }
    ),

    vscode.commands.registerCommand(
      "espMpremote.deleteDeviceFile",
      async (item?: DeviceFileTreeItem) => {
        if (!bridge?.currentPort || !item) {
          return;
        }
        const stopNote = activeExecPromise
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
          if (activeExecPromise) {
            await stopRunningTaskIfAny();
          }
          await bridge.removeFile(item.entry.path);
          const cached = getBoardCachePath(item.entry.path);
          if (cached) {
            try {
              fs.rmSync(cached.localCachePath, { recursive: true, force: true });
              boardCacheToRemote.delete(normalizeFsKey(cached.localCachePath));
            } catch {
              // ignore cache cleanup errors
            }
          }
          explorerProvider.refreshBoardFiles();
        } catch (err) {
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
          if (!bridge?.currentPort) {
            return;
          }
          const currentName = item.entry.name;
          const nextName = await vscode.window.showInputBox({
            prompt: `Rename '${item.entry.path}' on board`,
            value: currentName,
            validateInput: (v) => (!v.trim() || v.includes("/") ? "Enter a valid name without '/'" : null),
          });
          if (!nextName || nextName.trim() === currentName) {
            return;
          }
          const parent = path.posix.dirname(item.entry.path);
          const newPath =
            parent === "/" ? `/${nextName.trim()}` : `${parent}/${nextName.trim()}`;
          try {
            if (!(await confirmStopRunningScript(`Renaming '${item.entry.path}' on the board`))) {
              return;
            }
            await bridge.renameFile(item.entry.path, newPath);
            explorerProvider.refreshBoardFiles();
          } catch (err) {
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

    vscode.commands.registerCommand("espMpremote.softReset", async () => {
      if (!bridge?.currentPort) {
        return;
      }
      try {
        if (!(await confirmStopRunningScript("Soft-resetting the board", "Stop & Reset"))) {
          return;
        }
        await bridge.softReset();
        explorerProvider.refreshBoardFiles();
        vscode.window.showInformationMessage(`Soft reset sent to ${bridge.currentPort}.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Soft reset failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand("espMpremote.hardReset", async () => {
      if (!bridge?.currentPort) {
        return;
      }
      try {
        if (!(await confirmStopRunningScript("Hard-resetting the board", "Stop & Reset"))) {
          return;
        }
        await bridge.hardReset();
        explorerProvider.refreshBoardFiles();
        vscode.window.showInformationMessage(
          `Hard reset (machine.reset()) sent to ${bridge.currentPort}.`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Hard reset failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand("espMpremote.interrupt", async () => {
      if (!bridge?.currentPort) {
        return;
      }
      try {
        await bridge.interrupt();
        setScriptRunning(false);
        vscode.window.showInformationMessage(`Interrupt (Ctrl+C) sent to ${bridge.currentPort}.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Interrupt failed: ${msg}`);
      }
    })
  );

  // Start bridge and immediately check connected devices (do not block startup with installation)
  void startBridgeAndCheckDevices();
  void checkPythonExtension();
}

export function deactivate(): void {
  bridge?.dispose();
  bridge = undefined;
}
