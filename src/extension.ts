import * as path from "node:path";
import * as vscode from "vscode";
import { MpremoteBridge } from "./bridge/MpremoteBridge";
import { registerDeviceCommands } from "./commands/deviceCommands";
import { registerEnvCommands } from "./commands/envCommands";
import { registerExecutionCommands } from "./commands/executionCommands";
import { registerFileCommands } from "./commands/fileCommands";
import { registerFlashCommands } from "./commands/flashCommands";
import { registerProjectCommands } from "./commands/projectCommands";
import { ConnectionController } from "./connection/ConnectionController";
import { EnvController } from "./env/EnvController";
import { ExecutionController } from "./execution/ExecutionController";
import { AutoUploadManager } from "./fs/AutoUploadManager";
import { BoardCacheManager } from "./fs/BoardCacheManager";
import { DeviceFileSystemProvider, MPREMOTE_FS_SCHEME } from "./fs/DeviceFileSystemProvider";
import { PlotterPanel } from "./plotter/PlotterPanel";
import { ExtensionLogger } from "./utils/ExtensionLogger";
import { ExplorerTreeProvider } from "./views/ExplorerTreeProvider";

let activeBridge: MpremoteBridge | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const logger = new ExtensionLogger("MPyFlow");
  const basePython = vscode.workspace
    .getConfiguration("espMpremote")
    .get<string>("pythonPath", "python");
  const bridgeScriptPath = path.join(context.extensionPath, "python", "bridge.py");

  const bridge = new MpremoteBridge(basePython, bridgeScriptPath);
  activeBridge = bridge;
  bridge.on("log", (line: string) => logger.log(line));

  let explorerProvider!: ExplorerTreeProvider;
  let envController!: EnvController;

  const plotter = new PlotterPanel(bridge, logger);

  const execution = new ExecutionController(bridge, logger, {
    onRunningFileChange: (fileKey) => explorerProvider.setRunningFile(fileKey),
    onReconnected: () => explorerProvider.refreshViewOnly(),
    onRunStarted: () => plotter.notifyRunStarted(),
  });

  const boardCache = new BoardCacheManager(context.globalStorageUri.fsPath, bridge, {
    getCurrentEnv: () => envController.env,
    isScriptRunning: () => execution.isRunning,
    confirmStopRunningScript: (action, label) =>
      execution.confirmStopRunningScript(action, label),
    onBoardFilesChanged: () => explorerProvider.refreshBoardFiles(),
    runWithUartRecovery: (action, operation) => execution.runWithUartRecovery(action, operation),
  });

  explorerProvider = new ExplorerTreeProvider(
    bridge,
    (remotePath) => boardCache.isFileCached(remotePath),
    (actionDescription) => execution.confirmStopRunningScript(actionDescription),
    (remotePath) => boardCache.removeCachedPath(remotePath),
    (actionDescription, operation) => execution.runWithUartRecovery(actionDescription, operation)
  );

  const explorerTreeView = vscode.window.createTreeView("espMpremote.explorer", {
    treeDataProvider: explorerProvider,
    dragAndDropController: explorerProvider,
    canSelectMany: true,
    showCollapseAll: true,
  });

  const connection = new ConnectionController(bridge, logger, {
    onDisconnected: () => execution.setScriptRunning(false),
    onReconnected: () => explorerProvider.refreshViewOnly(),
    onStatsUpdated: (stats) => explorerProvider.setDeviceStats(stats),
  });

  envController = new EnvController(
    context,
    bridge,
    logger,
    boardCache,
    explorerProvider,
    (customText) => connection.updateStatusBar(customText)
  );

  const deviceFsProvider = new DeviceFileSystemProvider(bridge);
  const onBoardMutated = (): void => {
    if (!execution.isRunning) {
      void connection.refreshDeviceStats();
    }
  };
  const autoUpload = new AutoUploadManager({
    bridge,
    boardCache,
    execution,
    explorerProvider,
    logger,
    onBoardMutated,
  });

  // Initialize state & listeners only after all controllers and providers are constructed
  execution.setScriptRunning(false);
  connection.initialize();

  context.subscriptions.push(
    logger,
    {
      dispose: () => {
        bridge.dispose();
        if (activeBridge === bridge) {
          activeBridge = undefined;
        }
      },
    },
    connection,
    plotter,
    vscode.commands.registerCommand("espMpremote.openPlotter", () => {
      plotter.open();
    }),
    boardCache.registerSaveListener(),
    autoUpload.registerSaveListener(),
    execution.registerTerminalCloseListener(),
    vscode.workspace.registerFileSystemProvider(MPREMOTE_FS_SCHEME, deviceFsProvider, {
      isCaseSensitive: true,
    }),
    explorerTreeView,
    ...registerDeviceCommands({
      bridge,
      logger,
      explorerProvider,
      connection,
      execution,
      envController,
      boardCache,
    }),
    ...registerExecutionCommands({
      bridge,
      boardCache,
      execution,
    }),
    ...registerFileCommands({
      bridge,
      logger,
      explorerProvider,
      boardCache,
      execution,
      onBoardMutated,
    }),
    ...registerProjectCommands({
      envController,
      explorerProvider,
      logger,
    }),
    ...registerFlashCommands({
      context,
      bridge,
      logger,
      explorerProvider,
      connection,
      execution,
      envController,
    }),
    ...registerEnvCommands(envController)
  );

  // Start bridge and immediately check connected devices (do not block startup with installation)
  void envController.startBridgeAndCheckDevices();
  void envController.checkPythonExtension();
}

export function deactivate(): void {
  activeBridge?.dispose();
  activeBridge = undefined;
}
