import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { MpremoteBridge } from "../bridge/MpremoteBridge";
import { ConnectionController } from "../connection/ConnectionController";
import { EnvController } from "../env/EnvController";
import { ExecutionController } from "../execution/ExecutionController";
import {
  detectEspChip,
  detectUf2Drives,
  downloadFirmwareFile,
  ensureEsptool,
  fetchBoardReleases,
  FIRMWARE_BOARDS,
  FirmwareBoardProfile,
  flashEspFirmware,
  flashUf2ToDrive,
  Uf2Drive,
} from "../flasher/FirmwareFlasher";
import { ExtensionLogger } from "../utils/ExtensionLogger";
import { DeviceTreeItem, ExplorerTreeProvider } from "../views/ExplorerTreeProvider";

export interface FlashCommandDeps {
  context: vscode.ExtensionContext;
  bridge: MpremoteBridge;
  logger: ExtensionLogger;
  explorerProvider: ExplorerTreeProvider;
  connection: ConnectionController;
  execution: ExecutionController;
  envController: EnvController;
}

interface FlashCommandArg {
  uf2Roots?: string[];
}

async function resolveFirmwarePath(
  cacheDir: string,
  board: FirmwareBoardProfile,
  logger: ExtensionLogger
): Promise<{ filePath: string; displayName: string } | undefined> {
  const extLabel = board.fileExtension.slice(1).toUpperCase();
  const sourcePick = await vscode.window.showQuickPick(
    [
      {
        label: "$(cloud-download) Download Official MicroPython Firmware",
        description: `Fetch latest stable ${board.fileExtension} from micropython.org`,
        source: "download" as const,
      },
      {
        label: `$(folder-opened) Browse Local ${board.fileExtension} File...`,
        description: `Select a ${extLabel} image already on your computer`,
        source: "local" as const,
      },
    ],
    { placeHolder: `Choose MicroPython firmware source for ${board.label}` }
  );
  if (!sourcePick) {
    return undefined;
  }

  if (sourcePick.source === "local") {
    const pickedFiles = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { [`MicroPython ${extLabel}`]: [board.fileExtension.slice(1)] },
      openLabel: `Select ${board.fileExtension} Firmware`,
    });
    const pickedUri = pickedFiles?.[0];
    if (!pickedUri) {
      return undefined;
    }
    return { filePath: pickedUri.fsPath, displayName: path.basename(pickedUri.fsPath) };
  }

  const releases = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Fetching ${board.label} releases from micropython.org...`,
    },
    () => fetchBoardReleases(board)
  );
  if (releases.length === 0) {
    throw new Error(
      `No ${board.fileExtension} releases found for ${board.id} on micropython.org.`
    );
  }

  const releasePick = await vscode.window.showQuickPick(
    releases.map((r) => ({
      label: `${r.version}${r.variant ? ` (${r.variant})` : ""}`,
      description: r.date || undefined,
      detail: r.filename,
      release: r,
    })),
    { placeHolder: `Select ${board.label} firmware version to download` }
  );
  if (!releasePick) {
    return undefined;
  }

  const cachedPath = path.join(cacheDir, releasePick.release.filename);
  if (fs.existsSync(cachedPath) && fs.statSync(cachedPath).size > 0) {
    logger.log(`[flasher] Using cached firmware ${cachedPath}`);
    return { filePath: cachedPath, displayName: releasePick.release.filename };
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Downloading ${releasePick.release.filename}...`,
    },
    async (progress) => {
      let lastPct = 0;
      await downloadFirmwareFile(releasePick.release.url, cachedPath, (downloaded, total) => {
        if (total && total > 0) {
          const pct = Math.min(100, Math.round((downloaded / total) * 100));
          const delta = pct - lastPct;
          if (delta > 0) {
            lastPct = pct;
            progress.report({ increment: delta, message: `${pct}%` });
          }
        }
      });
    }
  );
  logger.log(`[flasher] Downloaded ${releasePick.release.filename} to ${cachedPath}`);
  return { filePath: cachedPath, displayName: releasePick.release.filename };
}

async function runEspFlashFlow(
  deps: FlashCommandDeps,
  cacheDir: string,
  preselectedPort?: string
): Promise<void> {
  const { bridge, logger, explorerProvider, connection, execution, envController } = deps;

  if (!envController.env) {
    await envController.setupLocalEnvAndStartBridge(false);
  }
  const pythonPath = envController.env?.pythonPath;
  if (!pythonPath) {
    vscode.window.showErrorMessage(
      "Local Python environment is not ready. Run 'MPyFlow: Setup / Reinstall Local Python' first."
    );
    return;
  }

  let targetPort = preselectedPort;
  if (!targetPort) {
    const ports = await bridge.listPorts(false);
    if (ports.length === 0) {
      const choice = await vscode.window.showWarningMessage(
        "No USB serial board detected. Connect your ESP32/ESP8266 with a USB data cable.",
        "Driver & Cable Help"
      );
      if (choice === "Driver & Cable Help") {
        await vscode.commands.executeCommand("espMpremote.showDriverHelp");
      }
      return;
    }
    const pickedPort = await vscode.window.showQuickPick(
      ports.map((p) => ({
        label: p.port,
        description: p.description,
        detail: p.hwid,
        port: p.port,
      })),
      { placeHolder: "Select serial port of the ESP32 / ESP8266 board to flash" }
    );
    if (!pickedPort) {
      return;
    }
    targetPort = pickedPort.port;
  }

  // Release serial port cleanly if currently connected to the target board
  if (bridge.currentPort === targetPort) {
    if (execution.isRunning) {
      const proceed = await execution.confirmStopRunningScript(
        `Flashing MicroPython firmware on ${targetPort}`,
        "Stop & Disconnect"
      );
      if (!proceed) {
        return;
      }
    }
    connection.cancelReconnect();
    await execution.stopRunningTaskIfAny();
    execution.clearRunningState();
    await bridge.disconnect();
    explorerProvider.refreshViewOnly();
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Preparing esptool...",
    },
    () => ensureEsptool(pythonPath, (line) => logger.log(line))
  );

  let detected = null as Awaited<ReturnType<typeof detectEspChip>>;
  try {
    detected = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Detecting chip on ${targetPort} (hold BOOT button if needed)...`,
      },
      () => detectEspChip(pythonPath, targetPort!, (line) => logger.log(line))
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.log(`[flasher] Chip auto-detect failed on ${targetPort}: ${msg}`);
  }

  const espBoards = FIRMWARE_BOARDS.filter((b) => b.family === "esp");
  const sortedBoards = detected
    ? [
        ...espBoards.filter((b) => b.id === detected!.boardId),
        ...espBoards.filter((b) => b.id !== detected!.boardId),
      ]
    : espBoards;

  const pickedBoard = await vscode.window.showQuickPick(
    sortedBoards.map((b) => ({
      label: b.id === detected?.boardId ? `$(check) ${b.label} (Detected)` : b.label,
      description: b.description,
      board: b,
    })),
    {
      placeHolder: detected
        ? `Detected ${detected.rawName} on ${targetPort} — confirm board profile`
        : `Select ESP board profile for ${targetPort}`,
    }
  );
  if (!pickedBoard) {
    return;
  }

  const firmware = await resolveFirmwarePath(cacheDir, pickedBoard.board, logger);
  if (!firmware) {
    return;
  }

  const erasePick = await vscode.window.showQuickPick(
    [
      {
        label: "$(trash) Erase Flash & Write Firmware (Recommended)",
        description: "Clean install — wipes existing files on the board",
        eraseFlash: true,
      },
      {
        label: "$(file-binary) Write Firmware Only (Keep Files)",
        description: "Faster upgrade — keeps filesystem if partition layout matches",
        eraseFlash: false,
      },
    ],
    { placeHolder: "Choose flash mode" }
  );
  if (!erasePick) {
    return;
  }

  const offset = pickedBoard.board.flashOffset ?? "0x0";
  const chip = pickedBoard.board.esptoolChip ?? "auto";
  const confirmMsg = erasePick.eraseFlash
    ? `Erase flash and write '${firmware.displayName}' to ${targetPort} (${chip} @ ${offset})?\n\nAll files currently on the board will be erased.`
    : `Write '${firmware.displayName}' to ${targetPort} (${chip} @ ${offset})?`;
  const confirm = await vscode.window.showWarningMessage(
    confirmMsg,
    { modal: true },
    "Flash Firmware"
  );
  if (confirm !== "Flash Firmware") {
    return;
  }

  logger.show(true);
  logger.log(
    `--- Flashing ${firmware.displayName} to ${targetPort} (${chip} @ ${offset}, erase=${erasePick.eraseFlash}) ---`
  );

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Flashing ${pickedBoard.board.label} on ${targetPort}...`,
    },
    async (progress) => {
      let lastPct = 0;
      await flashEspFirmware({
        pythonPath,
        port: targetPort!,
        chip,
        offset,
        binPath: firmware.filePath,
        eraseFlash: erasePick.eraseFlash,
        onLog: (line) => logger.log(`[esptool] ${line}`),
        onProgress: (pct, stage) => {
          const delta = Math.max(0, pct - lastPct);
          lastPct = Math.max(lastPct, pct);
          progress.report({ increment: delta, message: stage });
        },
      });
    }
  );

  logger.log(`--- Firmware flash complete on ${targetPort} ---`);
  await explorerProvider.refreshDevices();

  const afterAction = await vscode.window.showInformationMessage(
    `Flashed ${firmware.displayName} to ${targetPort}.`,
    "Connect Now"
  );
  if (afterAction === "Connect Now") {
    await vscode.commands.executeCommand("espMpremote.connectDevice", {
      portInfo: { port: targetPort },
    });
  }
}

async function runUf2FlashFlow(
  deps: FlashCommandDeps,
  cacheDir: string,
  uf2RootsOverride?: string[]
): Promise<void> {
  const { logger, explorerProvider } = deps;

  let drives: Uf2Drive[] = detectUf2Drives(uf2RootsOverride);
  while (drives.length === 0) {
    const choice = await vscode.window.showWarningMessage(
      "No Raspberry Pi Pico BOOTSEL drive (RPI-RP2 / RP2350) found.\n\nHold the BOOTSEL button while plugging in your Pico over USB, then click Retry.",
      { modal: true },
      "Retry Scan"
    );
    if (choice !== "Retry Scan") {
      return;
    }
    drives = detectUf2Drives(uf2RootsOverride);
  }

  let selectedDrive = drives[0];
  if (drives.length > 1) {
    const pickedDrive = await vscode.window.showQuickPick(
      drives.map((d) => ({
        label: d.label,
        description: d.model || d.mountPath,
        detail: d.mountPath,
        drive: d,
      })),
      { placeHolder: "Select BOOTSEL UF2 drive" }
    );
    if (!pickedDrive) {
      return;
    }
    selectedDrive = pickedDrive.drive;
  }

  const rp2Boards = FIRMWARE_BOARDS.filter((b) => b.family === "rp2");
  const sortedBoards = selectedDrive.boardHint
    ? [
        ...rp2Boards.filter((b) => b.id.startsWith(selectedDrive.boardHint!)),
        ...rp2Boards.filter((b) => !b.id.startsWith(selectedDrive.boardHint!)),
      ]
    : rp2Boards;

  const pickedBoard = await vscode.window.showQuickPick(
    sortedBoards.map((b) => ({
      label: b.label,
      description: b.description,
      board: b,
    })),
    {
      placeHolder: selectedDrive.model
        ? `Detected ${selectedDrive.model} at ${selectedDrive.mountPath} — choose Pico model`
        : "Select Raspberry Pi Pico model",
    }
  );
  if (!pickedBoard) {
    return;
  }

  const firmware = await resolveFirmwarePath(cacheDir, pickedBoard.board, logger);
  if (!firmware) {
    return;
  }

  const confirm = await vscode.window.showWarningMessage(
    `Copy '${firmware.displayName}' to ${selectedDrive.mountPath}?\n\nThe board will automatically reboot into MicroPython.`,
    { modal: true },
    "Flash UF2"
  );
  if (confirm !== "Flash UF2") {
    return;
  }

  const dest = flashUf2ToDrive(firmware.filePath, selectedDrive.mountPath);
  logger.log(`[flasher] Copied UF2 firmware to ${dest}`);
  vscode.window.showInformationMessage(
    `Copied ${firmware.displayName} to ${selectedDrive.mountPath}. Your Pico is rebooting into MicroPython!`
  );
  setTimeout(() => {
    void explorerProvider.refreshDevices();
  }, 2000);
}

export function registerFlashCommands(deps: FlashCommandDeps): vscode.Disposable[] {
  const cacheDir = path.join(deps.context.globalStorageUri.fsPath, "firmware-cache");

  return [
    vscode.commands.registerCommand(
      "espMpremote.flashFirmware",
      async (arg?: DeviceTreeItem | FlashCommandArg) => {
        try {
          if (arg && "portInfo" in arg && arg.portInfo && !arg.portInfo.isMock) {
            await runEspFlashFlow(deps, cacheDir, arg.portInfo.port);
            return;
          }

          const uf2RootsOverride =
            arg && !("portInfo" in arg) ? arg.uf2Roots : undefined;

          const familyPick = await vscode.window.showQuickPick(
            [
              {
                label: "$(plug) ESP32 / ESP8266 (USB Serial via esptool)",
                description: "ESP32, ESP32-S2, ESP32-S3, ESP32-C3, ESP32-C6, ESP8266",
                family: "esp" as const,
              },
              {
                label: "$(circuit-board) Raspberry Pi Pico / Pico 2 (BOOTSEL UF2 Drive)",
                description: "RP2040 / RP2350 — hold BOOTSEL while plugging in USB",
                family: "rp2" as const,
              },
            ],
            { placeHolder: "Select microcontroller family to flash with MicroPython" }
          );
          if (!familyPick) {
            return;
          }

          if (familyPick.family === "esp") {
            await runEspFlashFlow(deps, cacheDir);
          } else {
            await runUf2FlashFlow(deps, cacheDir, uf2RootsOverride);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          deps.logger.log(`[flasher] Flash failed: ${msg}`);
          vscode.window.showErrorMessage(`Firmware flash failed: ${msg}`);
        }
      }
    ),
  ];
}
