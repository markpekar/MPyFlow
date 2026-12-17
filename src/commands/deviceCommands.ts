import * as vscode from "vscode";
import { MpremoteBridge } from "../bridge/MpremoteBridge";
import { ConnectionController, formatBytesShort } from "../connection/ConnectionController";
import { EnvController } from "../env/EnvController";
import { ExecutionController } from "../execution/ExecutionController";
import { BoardCacheManager } from "../fs/BoardCacheManager";
import { ExtensionLogger } from "../utils/ExtensionLogger";
import { DeviceTreeItem, ExplorerTreeProvider } from "../views/ExplorerTreeProvider";

export interface DeviceCommandDeps {
  bridge: MpremoteBridge;
  logger: ExtensionLogger;
  explorerProvider: ExplorerTreeProvider;
  connection: ConnectionController;
  execution: ExecutionController;
  envController: EnvController;
  boardCache: BoardCacheManager;
}

export function registerDeviceCommands(deps: DeviceCommandDeps): vscode.Disposable[] {
  const { bridge, logger, explorerProvider, connection, execution, envController, boardCache } =
    deps;

  return [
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
            description:
              "Ensure USB cable has data lines (not charge-only) and close other serial monitors",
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

    vscode.commands.registerCommand("espMpremote.refreshDevices", async () => {
      await explorerProvider.refreshDevices();
    }),

    vscode.commands.registerCommand(
      "espMpremote.connectDevice",
      async (item?: DeviceTreeItem) => {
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

        if (bridge.currentPort && execution.isRunning) {
          const proceed = await execution.confirmStopRunningScript(
            `Switching connection to '${targetPort}'`,
            "Stop & Switch"
          );
          if (!proceed) {
            return;
          }
          execution.clearRunningState();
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
              await bridge.connect(targetPort!, baudrate);
              const info = await bridge.getDeviceInfo();
              connection.setDeviceInfo(info);
              boardCache.clearPortCache();
              logger.log(
                `[ext] Connected to ${info.port} (${info.platform}, ${info.version})`
              );

              await envController.syncStubsForConnectedPlatform(info.platform);
              await connection.refreshDeviceStats();

              const autoMount = vscode.workspace
                .getConfiguration("espMpremote")
                .get<boolean>("autoMountOnConnect", false);
              const firstWs = vscode.workspace.workspaceFolders?.[0];
              if (autoMount && firstWs) {
                try {
                  const mountRes = await bridge.mountWorkspace(firstWs.uri.fsPath);
                  logger.log(
                    `[mount] Auto-mounted '${mountRes.localPath}' at ${mountRes.mountPoint}`
                  );
                } catch (mountErr) {
                  const mountMsg =
                    mountErr instanceof Error ? mountErr.message : String(mountErr);
                  logger.log(`[mount] Auto-mount skipped: ${mountMsg}`);
                }
              }

              vscode.window.showInformationMessage(
                `Connected to ${info.port} (${info.platform})`
              );
            }
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.log(`[ext] Failed to connect to ${targetPort}: ${msg}`);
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
              await envController.setupLocalEnvAndStartBridge(false);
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
      connection.cancelReconnect();
      try {
        // Stop any running script first so device/disconnect doesn't block behind exec/run
        await execution.stopRunningTaskIfAny();
        execution.clearRunningState();
        await bridge.disconnect();
        vscode.window.showInformationMessage("Disconnected from MicroPython device.");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.log(`[ext] Disconnect error: ${msg}`);
      }
      explorerProvider.refreshViewOnly();
    }),

    vscode.commands.registerCommand("espMpremote.openRepl", async () => {
      if (!bridge.currentPort) {
        return;
      }
      // Stop any running script first so the REPL terminal gets immediate, clean access
      await execution.stopRunningTaskIfAny();
      execution.ensureReplTerminal(false);
      // Request fresh friendly REPL prompt
      bridge.writeRepl("\x02");
    }),

    vscode.commands.registerCommand("espMpremote.softReset", async () => {
      if (!bridge.currentPort) {
        return;
      }
      try {
        if (
          !(await execution.confirmStopRunningScript(
            "Soft-resetting the board",
            "Stop & Reset"
          ))
        ) {
          return;
        }
        await bridge.softReset();
        explorerProvider.refreshBoardFiles();
        void connection.refreshDeviceStats();
        vscode.window.showInformationMessage(`Soft reset sent to ${bridge.currentPort}.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Soft reset failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand("espMpremote.hardReset", async () => {
      const targetPort = bridge.currentPort;
      if (!targetPort) {
        return;
      }
      try {
        if (
          !(await execution.confirmStopRunningScript(
            "Hard-resetting the board",
            "Stop & Reset"
          ))
        ) {
          return;
        }
        await bridge.hardReset();
        vscode.window.showInformationMessage(
          `Hard reset (machine.reset()) sent to ${targetPort}.`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Hard reset failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand("espMpremote.interrupt", async () => {
      if (!bridge.currentPort) {
        return;
      }
      try {
        if (execution.isRunning) {
          await execution.stopRunningTaskIfAny();
        } else {
          await bridge.interrupt();
          execution.setScriptRunning(false);
        }
        vscode.window.showInformationMessage(`Interrupt (Ctrl+C) sent to ${bridge.currentPort}.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Interrupt failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand("espMpremote.refreshDeviceStats", async () => {
      if (!bridge.currentPort) {
        vscode.window.showWarningMessage("Connect a device first to read memory and flash stats.");
        return;
      }
      if (execution.isRunning) {
        vscode.window.setStatusBarMessage(
          "$(warning) Cannot refresh board stats while a script is running",
          3000
        );
        return;
      }
      const stats = await connection.refreshDeviceStats();
      if (stats) {
        const parts: string[] = [];
        if (stats.ramFree !== null) {
          parts.push(`RAM free ${formatBytesShort(stats.ramFree)}`);
        }
        if (stats.flashFree !== null) {
          parts.push(`Flash free ${formatBytesShort(stats.flashFree)}`);
        }
        if (stats.freqMhz !== null) {
          parts.push(`CPU ${stats.freqMhz} MHz`);
        }
        vscode.window.setStatusBarMessage(
          `$(pulse) ${bridge.currentPort}: ${parts.join(" · ") || "Telemetry updated"}`,
          4000
        );
      }
    }),
  ];
}
