import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { DeviceFileEntry, DeviceStats, MpremoteBridge, SerialPortInfo } from "../bridge/MpremoteBridge";
import { formatBytesShort } from "../connection/ConnectionController";
import { UartRecoveryCancelledError } from "../execution/ExecutionController";
import { loadIgnorePatterns, shouldIgnorePath } from "../fs/ProjectSync";

const IGNORED_LOCAL_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  ".pytest_cache",
  ".mypy_cache",
]);

export type SectionId = "project" | "board" | "repo" | "devices";

export class SectionTreeItem extends vscode.TreeItem {
  constructor(
    public readonly sectionId: SectionId,
    label: string,
    description?: string,
    collapsibleState: vscode.TreeItemCollapsibleState = vscode.TreeItemCollapsibleState.Expanded,
    tooltip?: string,
    iconColor?: vscode.ThemeColor
  ) {
    super(label, collapsibleState);
    this.description = description;
    this.contextValue = `section-${sectionId}`;
    if (tooltip) {
      this.tooltip = tooltip;
    }

    const iconMap: Partial<Record<SectionId, string>> = {
      board: "chip",
      repo: "repo",
    };
    const icon = iconMap[sectionId];
    if (icon) {
      this.iconPath = new vscode.ThemeIcon(icon, iconColor);
    }
  }
}

export class DeviceTreeItem extends vscode.TreeItem {
  constructor(
    public readonly portInfo: SerialPortInfo,
    public readonly isConnected: boolean,
    stats?: DeviceStats | null
  ) {
    super(portInfo.port, vscode.TreeItemCollapsibleState.None);

    const statusLabel = isConnected ? "connected" : "offline";
    this.description = `${portInfo.description} [${statusLabel}]`;
    const tooltipLines = [
      portInfo.port,
      portInfo.description,
      `HWID: ${portInfo.hwid || "n/a"}`,
      `Status: ${statusLabel}`,
    ];
    if (isConnected && stats) {
      if (stats.freqMhz !== null) {
        tooltipLines.push(`CPU: ${stats.freqMhz} MHz`);
      }
      if (stats.ramFree !== null && stats.ramTotal !== null) {
        tooltipLines.push(
          `RAM free: ${formatBytesShort(stats.ramFree)} / ${formatBytesShort(stats.ramTotal)}`
        );
      }
      if (stats.flashFree !== null && stats.flashTotal !== null) {
        tooltipLines.push(
          `Flash free: ${formatBytesShort(stats.flashFree)} / ${formatBytesShort(stats.flashTotal)}`
        );
      }
    }
    this.tooltip = tooltipLines.join("\n");
    this.contextValue = isConnected ? "device-connected" : "device-offline";

    if (isConnected) {
      this.iconPath = new vscode.ThemeIcon("plug", new vscode.ThemeColor("charts.green"));
    } else {
      this.command = {
        command: "espMpremote.connectDevice",
        title: "Connect Device",
        arguments: [this],
      };
    }
  }
}

export type RunningCacheState = "none" | "cached" | "uncached";

export class DeviceFileTreeItem extends vscode.TreeItem {
  constructor(
    public readonly entry: DeviceFileEntry,
    public readonly isRunning = false,
    public readonly runningCacheState: RunningCacheState = "none"
  ) {
    super(
      entry.name,
      entry.isDir
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None
    );

    const isUncachedWhileRunning = !isRunning && runningCacheState === "uncached";
    const isCachedWhileRunning = !isRunning && runningCacheState === "cached";

    this.tooltip = `${entry.path} (${entry.isDir ? "directory" : `${entry.size} bytes`})${
      isRunning
        ? " — Running"
        : isUncachedWhileRunning
          ? entry.isDir
            ? "\nNot cached — expanding will ask to stop the running script"
            : "\nNot cached — clicking will ask to stop the running script to read from board"
          : isCachedWhileRunning
            ? entry.isDir
              ? "\nCached — expands without stopping the running script"
              : "\nCached — opens without stopping the running script"
            : ""
    }`;
    this.description = entry.isDir
      ? isUncachedWhileRunning
        ? "stops script"
        : ""
      : isRunning
        ? `● running • ${entry.size} B`
        : isUncachedWhileRunning
          ? `${entry.size} B • stops script`
          : `${entry.size} B`;
    const isDeployablePy =
      !entry.isDir && entry.name.toLowerCase().endsWith(".py") && entry.path !== "/main.py";
    this.contextValue = entry.isDir
      ? "device-dir"
      : isRunning
        ? isDeployablePy
          ? "device-file-running-py"
          : "device-file-running"
        : isDeployablePy
          ? "device-file-py"
          : "device-file";
    this.iconPath = entry.isDir
      ? isUncachedWhileRunning
        ? new vscode.ThemeIcon("folder", new vscode.ThemeColor("disabledForeground"))
        : new vscode.ThemeIcon("folder")
      : isRunning
        ? new vscode.ThemeIcon("sync~spin", new vscode.ThemeColor("charts.green"))
        : isUncachedWhileRunning
          ? new vscode.ThemeIcon("file-code", new vscode.ThemeColor("disabledForeground"))
          : new vscode.ThemeIcon("file-code");

    if (!entry.isDir) {
      this.command = {
        command: "espMpremote.openDeviceFile",
        title: "Open Device File",
        arguments: [this],
      };
    }
  }
}

export class LocalFileTreeItem extends vscode.TreeItem {
  constructor(
    public readonly fullPath: string,
    public readonly isDir: boolean,
    public readonly isRunning = false,
    public readonly isMountedRoot = false
  ) {
    super(
      path.basename(fullPath),
      isDir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None
    );

    this.resourceUri = vscode.Uri.file(fullPath);
    this.tooltip = `${fullPath}${isRunning ? " — Running" : ""}${
      isMountedRoot ? "\nLive-mounted at /remote" : ""
    }`;
    this.description = isRunning
      ? "● running"
      : isMountedRoot
        ? "mounted /remote"
        : undefined;
    this.contextValue = isDir
      ? "local-dir"
      : isRunning
        ? "local-file-running"
        : "local-file";
    this.iconPath = isDir
      ? isMountedRoot
        ? new vscode.ThemeIcon("folder", new vscode.ThemeColor("charts.green"))
        : new vscode.ThemeIcon("folder")
      : isRunning
        ? new vscode.ThemeIcon("sync~spin", new vscode.ThemeColor("charts.green"))
        : new vscode.ThemeIcon("file");

    if (!isDir) {
      this.command = {
        command: "vscode.open",
        title: "Open Local File",
        arguments: [this.resourceUri],
      };
    }
  }
}

const DND_LOCAL_MIME = "application/vnd.code.tree.espmpremote.local";
const DND_BOARD_MIME = "application/vnd.code.tree.espmpremote.board";

interface DraggedBoardItem {
  path: string;
  isDir: boolean;
}

/**
 * Single unified TreeDataProvider + bidirectional DragAndDropController for the MicroPython sidebar.
 * Structure:
 *  - Project
 *      - On Board (connected microcontroller filesystem)
 *      - Repository (current local workspace files)
 *  - Devices (always last)
 *
 * Supports bidirectional Drag & Drop:
 *  - Repository (or VS Code Explorer) -> On Board (upload recursively)
 *  - On Board -> Repository (download recursively)
 */
export class ExplorerTreeProvider
  implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.TreeDragAndDropController<vscode.TreeItem>
{
  public readonly dragMimeTypes = [DND_LOCAL_MIME, DND_BOARD_MIME];
  public readonly dropMimeTypes = [DND_LOCAL_MIME, DND_BOARD_MIME, "text/uri-list"];

  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    vscode.TreeItem | undefined | void
  >();
  public readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private ports: SerialPortInfo[] = [];
  private initializing = false;
  private scanningDevices = false;
  private statusMessage = "Checking connected devices...";
  private hasScannedDevices = false;
  private lastScanError: string | null = null;
  private lastConnectedPort: string | null = null;
  private runningFileKey: string | null = null;
  private deviceStats: DeviceStats | null = null;
  private boardDirCache = new Map<string, DeviceFileEntry[]>();

  constructor(
    private readonly bridge: MpremoteBridge,
    private readonly isBoardFileCached?: (remotePath: string) => boolean,
    private readonly confirmStopRunningScript?: (actionDescription: string) => Promise<boolean>,
    private readonly onBoardPathWritten?: (remotePath: string) => void,
    private readonly runWithUartRecovery?: <T>(
      actionDescription: string,
      operation: () => PromiseLike<T>
    ) => Promise<T>
  ) {
    this.bridge.on("deviceState", () => {
      const currentPort = this.bridge.currentPort;
      if (currentPort !== this.lastConnectedPort) {
        this.lastConnectedPort = currentPort;
        this.boardDirCache.clear();
        if (!currentPort) {
          this.runningFileKey = null;
          this.deviceStats = null;
        }
        this._onDidChangeTreeData.fire();
      }
    });
    this.bridge.on("mountState", () => {
      this._onDidChangeTreeData.fire();
    });
  }

  public setDeviceStats(stats: DeviceStats | null): void {
    this.deviceStats = stats;
    this._onDidChangeTreeData.fire();
  }

  public setRunningFile(key: string | null): void {
    if (this.runningFileKey !== key) {
      this.runningFileKey = key;
      this._onDidChangeTreeData.fire();
    }
  }

  public refreshBoardFiles(): void {
    this.boardDirCache.clear();
    this._onDidChangeTreeData.fire();
  }

  public setInitializing(value: boolean, message = "Checking connected devices..."): void {
    this.initializing = value;
    this.statusMessage = message;
    this._onDidChangeTreeData.fire();
  }

  public async refreshDevices(emit = true): Promise<void> {
    if (this.initializing || this.scanningDevices) {
      if (emit) {
        this._onDidChangeTreeData.fire();
      }
      return;
    }
    const includeMock = vscode.workspace
      .getConfiguration("espMpremote")
      .get<boolean>("enableMockDevice", false);
    this.scanningDevices = true;
    if (emit) {
      this._onDidChangeTreeData.fire();
    }
    try {
      this.ports = await this.bridge.listPorts(includeMock);
      this.lastScanError = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastScanError = msg;
      this.ports = [];
    } finally {
      this.scanningDevices = false;
      this.hasScannedDevices = true;
    }
    if (emit) {
      this._onDidChangeTreeData.fire();
    }
  }

  public refreshViewOnly(): void {
    this._onDidChangeTreeData.fire();
  }

  public getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  public async getChildren(element?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
    // Root level: Project first, Devices always last
    if (!element) {
      const wsFolder = vscode.workspace.workspaceFolders?.[0];
      return [
        new SectionTreeItem("project", "Project", wsFolder?.name),
        new SectionTreeItem("devices", "Devices"),
      ];
    }

    // Inside Project: 2 dropdowns -> On Board & Repository
    if (element instanceof SectionTreeItem && element.sectionId === "project") {
      const connectedPort = this.bridge.currentPort;
      const wsFolders = vscode.workspace.workspaceFolders ?? [];
      const mountState = this.bridge.mountState;
      const repoMounted = Boolean(connectedPort && mountState.mounted && mountState.localPath);
      const autoUploadEnabled = vscode.workspace
        .getConfiguration("espMpremote")
        .get<boolean>("autoUploadOnSave", false);
      const repoBaseDesc = repoMounted
        ? `${path.basename(mountState.localPath!)} • mounted ${mountState.mountPoint || "/remote"}`
        : wsFolders.length === 0
          ? "no folder open"
          : wsFolders.length === 1
            ? wsFolders[0].name
            : `${wsFolders.length} folders`;
      const repoDesc = autoUploadEnabled ? `${repoBaseDesc} • auto-upload` : repoBaseDesc;
      const repoTooltipLines: string[] = [];
      if (repoMounted) {
        repoTooltipLines.push(
          `Live-mounted at ${mountState.mountPoint || "/remote"} -> ${mountState.localPath}`,
          "Local sibling imports & file reads run directly from your workspace without copying to flash."
        );
      }
      repoTooltipLines.push(
        autoUploadEnabled
          ? "Auto-upload on Save: ON (Ctrl+S uploads saved workspace files to board)"
          : "Auto-upload on Save: OFF (click the sync toggle icon on Repository to enable)"
      );
      const repoTooltip = repoTooltipLines.join("\n");
      const boardStatsParts: string[] = [];
      const boardTooltipLines: string[] = [];
      if (connectedPort && this.deviceStats) {
        if (this.deviceStats.ramFree !== null) {
          boardStatsParts.push(`RAM ${formatBytesShort(this.deviceStats.ramFree)}`);
        }
        if (this.deviceStats.flashFree !== null) {
          boardStatsParts.push(`Flash ${formatBytesShort(this.deviceStats.flashFree)}`);
        }
        if (this.deviceStats.freqMhz !== null) {
          boardTooltipLines.push(`CPU: ${this.deviceStats.freqMhz} MHz`);
        }
        if (this.deviceStats.ramFree !== null && this.deviceStats.ramTotal !== null) {
          boardTooltipLines.push(
            `RAM free: ${formatBytesShort(this.deviceStats.ramFree)} / ${formatBytesShort(this.deviceStats.ramTotal)}`
          );
        }
        if (this.deviceStats.flashFree !== null && this.deviceStats.flashTotal !== null) {
          boardTooltipLines.push(
            `Flash free: ${formatBytesShort(this.deviceStats.flashFree)} / ${formatBytesShort(this.deviceStats.flashTotal)}`
          );
        }
      }
      const boardDesc = connectedPort
        ? boardStatsParts.length > 0
          ? `${connectedPort} • ${boardStatsParts.join(" · ")}`
          : connectedPort
        : "not connected";
      return [
        new SectionTreeItem(
          "board",
          "On Board",
          boardDesc,
          connectedPort
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed,
          boardTooltipLines.length > 0 ? boardTooltipLines.join("\n") : undefined
        ),
        new SectionTreeItem(
          "repo",
          "Repository",
          repoDesc,
          vscode.TreeItemCollapsibleState.Expanded,
          repoTooltip,
          repoMounted ? new vscode.ThemeColor("charts.green") : undefined
        ),
      ];
    }

    // Project -> On Board (root '/')
    if (element instanceof SectionTreeItem && element.sectionId === "board") {
      if (!this.bridge.currentPort) {
        const hint = new vscode.TreeItem(
          "Connect a device to view board files",
          vscode.TreeItemCollapsibleState.None
        );
        hint.iconPath = new vscode.ThemeIcon("info");
        return [hint];
      }
      return this.listBoardDirectory("/");
    }

    // Project -> On Board -> subdirectory
    if (element instanceof DeviceFileTreeItem && element.entry.isDir) {
      return this.listBoardDirectory(element.entry.path);
    }

    // Project -> Repository (supports single-root and multi-root workspaces)
    if (element instanceof SectionTreeItem && element.sectionId === "repo") {
      const folders = vscode.workspace.workspaceFolders;
      if (!folders || folders.length === 0) {
        const hint = new vscode.TreeItem(
          "No folder opened in VS Code",
          vscode.TreeItemCollapsibleState.None
        );
        hint.iconPath = new vscode.ThemeIcon("info");
        return [hint];
      }
      if (folders.length === 1) {
        return this.listLocalDirectory(folders[0].uri.fsPath);
      }
      return folders.map(
        (f) => new LocalFileTreeItem(f.uri.fsPath, true, false, this.isMountedPath(f.uri.fsPath))
      );
    }

    // Project -> Repository -> subdirectory
    if (element instanceof LocalFileTreeItem && element.isDir) {
      return this.listLocalDirectory(element.fullPath);
    }

    // Devices section
    if (element instanceof SectionTreeItem && element.sectionId === "devices") {
      if (this.initializing) {
        const item = new vscode.TreeItem(
          this.statusMessage,
          vscode.TreeItemCollapsibleState.None
        );
        item.iconPath = new vscode.ThemeIcon("sync~spin");
        return [item];
      }
      if (this.scanningDevices) {
        const item = new vscode.TreeItem(
          "Checking connected devices...",
          vscode.TreeItemCollapsibleState.None
        );
        item.iconPath = new vscode.ThemeIcon("sync~spin");
        return [item];
      }
      if (!this.hasScannedDevices) {
        await this.refreshDevices(false);
      }
      if (this.lastScanError) {
        const setupItem = new vscode.TreeItem(
          "Python / mpremote not set up — Click to install",
          vscode.TreeItemCollapsibleState.None
        );
        setupItem.iconPath = new vscode.ThemeIcon("tools");
        setupItem.tooltip = `Device scan failed: ${this.lastScanError}\nClick to install local Python & mpremote environment.`;
        setupItem.command = {
          command: "espMpremote.setupEnvironment",
          title: "Setup Local Python & MicroPython",
        };
        return [setupItem];
      }
      const activePort = this.bridge.currentPort;
      const items: vscode.TreeItem[] = this.ports.map(
        (p) => new DeviceTreeItem(p, activePort === p.port, this.deviceStats)
      );
      const hasHardwarePort = this.ports.some((p) => !p.isMock);
      if (!hasHardwarePort) {
        const helpItem = new vscode.TreeItem(
          "No USB board found — Driver & cable help",
          vscode.TreeItemCollapsibleState.None
        );
        helpItem.iconPath = new vscode.ThemeIcon("info");
        helpItem.tooltip =
          "Click for CP210x / CH340 / FTDI USB-UART driver links and data-cable checklist";
        helpItem.command = {
          command: "espMpremote.showDriverHelp",
          title: "USB Drivers & Cable Help",
        };
        items.push(helpItem);
      }
      return items;
    }

    return [];
  }

  private async listBoardDirectory(dirPath: string): Promise<vscode.TreeItem[]> {
    if (!this.bridge.currentPort) {
      return [];
    }
    const mapEntries = (entries: DeviceFileEntry[]) => {
      const scriptRunning = this.runningFileKey !== null;
      return entries.map((entry) => {
        const isRunning = !entry.isDir && this.runningFileKey === `board:${entry.path}`;
        let runningCacheState: RunningCacheState = "none";
        if (scriptRunning && !isRunning) {
          if (entry.isDir) {
            runningCacheState = this.boardDirCache.has(entry.path) ? "cached" : "uncached";
          } else if (this.isBoardFileCached) {
            runningCacheState = this.isBoardFileCached(entry.path) ? "cached" : "uncached";
          }
        }
        return new DeviceFileTreeItem(entry, isRunning, runningCacheState);
      });
    };

    // Use cached listing when available so toggling running state never blocks on serial port_lock
    const cached = this.boardDirCache.get(dirPath);
    if (cached) {
      return mapEntries(cached);
    }

    if (this.runningFileKey !== null && this.confirmStopRunningScript) {
      const proceed = await this.confirmStopRunningScript(`Listing '${dirPath}' on the board`);
      if (!proceed) {
        const hint = new vscode.TreeItem(
          "Script running — stop script to expand folder",
          vscode.TreeItemCollapsibleState.None
        );
        hint.iconPath = new vscode.ThemeIcon("info");
        return [hint];
      }
    }

    try {
      const listOp = () => this.bridge.listDir(dirPath);
      const entries = this.runWithUartRecovery
        ? await this.runWithUartRecovery(`Listing '${dirPath}' on the board`, listOp)
        : await listOp();
      this.boardDirCache.set(dirPath, entries);
      return mapEntries(entries);
    } catch (err) {
      if (err instanceof UartRecoveryCancelledError) {
        const hint = new vscode.TreeItem(
          "Background job busy — Soft Reset (Ctrl+D) to browse",
          vscode.TreeItemCollapsibleState.None
        );
        hint.iconPath = new vscode.ThemeIcon("info");
        return [hint];
      }
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showWarningMessage(`Failed to read device directory '${dirPath}': ${msg}`);
      return [];
    }
  }

  private listLocalDirectory(dirPath: string): vscode.TreeItem[] {
    try {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      const filtered = entries.filter((e) => !IGNORED_LOCAL_DIRS.has(e.name));
      if (filtered.length === 0) {
        const isWorkspaceRoot = (vscode.workspace.workspaceFolders ?? []).some(
          (f) => path.resolve(f.uri.fsPath) === path.resolve(dirPath)
        );
        if (isWorkspaceRoot) {
          const initItem = new vscode.TreeItem(
            "Initialize MicroPython Project...",
            vscode.TreeItemCollapsibleState.None
          );
          initItem.iconPath = new vscode.ThemeIcon("rocket");
          initItem.tooltip =
            "Create starter boot.py, main.py, and .mpyignore in this folder";
          initItem.command = {
            command: "espMpremote.initProject",
            title: "Initialize MicroPython Project",
          };
          return [initItem];
        }
      }
      filtered.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) {
          return a.isDirectory() ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      });
      return filtered.map((entry) => {
        const fullPath = path.join(dirPath, entry.name);
        const isDir = entry.isDirectory();
        return new LocalFileTreeItem(
          fullPath,
          isDir,
          !isDir && this.runningFileKey === `local:${fullPath}`,
          isDir && this.isMountedPath(fullPath)
        );
      });
    } catch {
      return [];
    }
  }

  private isMountedPath(candidatePath: string): boolean {
    const ms = this.bridge.mountState;
    if (!this.bridge.currentPort || !ms.mounted || !ms.localPath) {
      return false;
    }
    const a = path.resolve(candidatePath);
    const b = path.resolve(ms.localPath);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  public handleDrag(
    source: readonly vscode.TreeItem[],
    dataTransfer: vscode.DataTransfer
  ): void {
    const localPaths = source
      .filter((item): item is LocalFileTreeItem => item instanceof LocalFileTreeItem)
      .map((item) => item.fullPath);

    if (localPaths.length > 0) {
      dataTransfer.set(DND_LOCAL_MIME, new vscode.DataTransferItem(JSON.stringify(localPaths)));
    }

    const boardItems: DraggedBoardItem[] = source
      .filter((item): item is DeviceFileTreeItem => item instanceof DeviceFileTreeItem)
      .map((item) => ({ path: item.entry.path, isDir: item.entry.isDir }));

    if (boardItems.length > 0) {
      dataTransfer.set(DND_BOARD_MIME, new vscode.DataTransferItem(JSON.stringify(boardItems)));
    }
  }

  public async handleDrop(
    target: vscode.TreeItem | undefined,
    dataTransfer: vscode.DataTransfer
  ): Promise<void> {
    // Direction 1: Local (Repository / VS Code Explorer / OS) -> On Board
    const targetBoardDir = this.resolveBoardDropTarget(target);
    if (targetBoardDir) {
      if (!this.bridge.currentPort) {
        vscode.window.showWarningMessage("Connect a MicroPython device first to copy files onto it.");
        return;
      }

      const sourcePaths = await this.extractDroppedLocalPaths(dataTransfer);
      if (sourcePaths.length === 0) {
        return;
      }

      if (this.confirmStopRunningScript) {
        const proceed = await this.confirmStopRunningScript(
          `Copying ${sourcePaths.length} item(s) to the board`
        );
        if (!proceed) {
          return;
        }
      }

      let copiedCount = 0;
      try {
        const transferOp = () =>
          vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Copying to ${this.bridge.currentPort}:${targetBoardDir}...`,
            },
            async (progress) => {
              let count = 0;
              for (const localPath of sourcePaths) {
                count += await this.copyLocalPathToBoard(localPath, targetBoardDir, (file) => {
                  progress.report({ message: file });
                });
              }
              return count;
            }
          );
        copiedCount = this.runWithUartRecovery
          ? await this.runWithUartRecovery(
              `Copying ${sourcePaths.length} item(s) to the board`,
              transferOp
            )
          : await transferOp();

        this.refreshBoardFiles();
        vscode.window.showInformationMessage(
          `Copied ${copiedCount} file(s) to ${this.bridge.currentPort}:${targetBoardDir}`
        );
      } catch (err) {
        if (err instanceof UartRecoveryCancelledError) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Failed to copy files to board: ${msg}`);
      }
      return;
    }

    // Direction 2: Into Local Repository (from On Board, inside Repository, or from OS/Explorer)
    const targetLocalDir = this.resolveLocalDropTarget(target);
    if (targetLocalDir) {
      // 2A. On Board -> Local Repository (download from board)
      const boardItems = await this.extractDroppedBoardItems(dataTransfer);
      if (boardItems.length > 0) {
        if (!this.bridge.currentPort) {
          vscode.window.showWarningMessage(
            "Connect a MicroPython device first to copy files from it."
          );
          return;
        }

        if (this.confirmStopRunningScript) {
          const proceed = await this.confirmStopRunningScript(
            `Copying ${boardItems.length} item(s) from the board`
          );
          if (!proceed) {
            return;
          }
        }

        let copiedCount = 0;
        try {
          const transferOp = () =>
            vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `Copying from ${this.bridge.currentPort} to repository...`,
              },
              async (progress) => {
                let count = 0;
                for (const boardItem of boardItems) {
                  count += await this.copyBoardPathToLocal(boardItem, targetLocalDir, (file) => {
                    progress.report({ message: file });
                  });
                }
                return count;
              }
            );
          copiedCount = this.runWithUartRecovery
            ? await this.runWithUartRecovery(
                `Copying ${boardItems.length} item(s) from the board`,
                transferOp
              )
            : await transferOp();

          this.refreshViewOnly();
          vscode.window.showInformationMessage(
            `Copied ${copiedCount} file(s) from ${this.bridge.currentPort} to ${path.basename(targetLocalDir)}`
          );
        } catch (err) {
          if (err instanceof UartRecoveryCancelledError) {
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`Failed to copy files from board: ${msg}`);
        }
        return;
      }

      // 2B. Inside Repository (move file/folder) or External OS/Explorer -> Repository (copy)
      const isInternalMove = Boolean(dataTransfer.get(DND_LOCAL_MIME));
      const localSources = await this.extractDroppedLocalPaths(dataTransfer);
      if (localSources.length === 0) {
        return;
      }

      let processed = 0;
      try {
        for (const srcPath of localSources) {
          if (!fs.existsSync(srcPath)) {
            continue;
          }
          const baseName = path.basename(srcPath);
          const destPath = path.join(targetLocalDir, baseName);
          const normSrc = path.resolve(srcPath);
          const normDest = path.resolve(destPath);
          if (normSrc === normDest || normDest.startsWith(normSrc + path.sep)) {
            continue;
          }
          fs.mkdirSync(targetLocalDir, { recursive: true });
          if (isInternalMove) {
            if (fs.existsSync(normDest)) {
              const choice = await vscode.window.showWarningMessage(
                `Overwrite '${baseName}' in '${path.basename(targetLocalDir)}'?`,
                { modal: true },
                "Overwrite"
              );
              if (choice !== "Overwrite") {
                continue;
              }
              fs.rmSync(normDest, { recursive: true, force: true });
            }
            fs.renameSync(normSrc, normDest);
          } else {
            fs.cpSync(normSrc, normDest, { recursive: true });
          }
          processed++;
        }
        if (processed > 0) {
          this.refreshViewOnly();
          vscode.window.showInformationMessage(
            `${isInternalMove ? "Moved" : "Copied"} ${processed} item(s) into ${path.basename(targetLocalDir)}`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Failed to drop into repository: ${msg}`);
      }
    }
  }

  private resolveBoardDropTarget(target: vscode.TreeItem | undefined): string | null {
    if (!target) {
      return null;
    }
    if (target instanceof SectionTreeItem && target.sectionId === "board") {
      return "/";
    }
    if (target instanceof DeviceFileTreeItem) {
      if (target.entry.isDir) {
        return target.entry.path;
      }
      return path.posix.dirname(target.entry.path);
    }
    return null;
  }

  private resolveLocalDropTarget(target: vscode.TreeItem | undefined): string | null {
    if (!target) {
      return null;
    }
    if (target instanceof SectionTreeItem && target.sectionId === "repo") {
      return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
    }
    if (target instanceof LocalFileTreeItem) {
      return target.isDir ? target.fullPath : path.dirname(target.fullPath);
    }
    return null;
  }

  private async extractDroppedBoardItems(
    dataTransfer: vscode.DataTransfer
  ): Promise<DraggedBoardItem[]> {
    const item = dataTransfer.get(DND_BOARD_MIME);
    if (!item) {
      return [];
    }
    if (Array.isArray(item.value)) {
      return item.value as DraggedBoardItem[];
    }
    try {
      const parsed = JSON.parse(await item.asString());
      return Array.isArray(parsed) ? (parsed as DraggedBoardItem[]) : [];
    } catch {
      return [];
    }
  }

  private async extractDroppedLocalPaths(dataTransfer: vscode.DataTransfer): Promise<string[]> {
    const internal = dataTransfer.get(DND_LOCAL_MIME);
    if (internal) {
      if (Array.isArray(internal.value)) {
        return internal.value.filter((p): p is string => typeof p === "string");
      }
      try {
        const parsed = JSON.parse(await internal.asString());
        if (Array.isArray(parsed)) {
          return parsed.filter((p): p is string => typeof p === "string");
        }
      } catch {
        // fall through to uri-list
      }
    }

    const uriListItem = dataTransfer.get("text/uri-list");
    if (uriListItem) {
      const raw = await uriListItem.asString();
      const paths: string[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) {
          continue;
        }
        try {
          const uri = vscode.Uri.parse(trimmed);
          if (uri.scheme === "file" && uri.fsPath) {
            paths.push(uri.fsPath);
          }
        } catch {
          // ignore invalid URI
        }
      }
      return paths;
    }

    return [];
  }

  private findContainingWorkspaceRoot(localPath: string): string | undefined {
    if (typeof vscode.workspace.getWorkspaceFolder === "function") {
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(localPath));
      if (folder) {
        return folder.uri.fsPath;
      }
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    const resolvedLocal = path.resolve(localPath);
    for (const folder of folders) {
      const resolvedRoot = path.resolve(folder.uri.fsPath);
      const rel =
        process.platform === "win32"
          ? path.relative(resolvedRoot.toLowerCase(), resolvedLocal.toLowerCase())
          : path.relative(resolvedRoot, resolvedLocal);
      if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
        return folder.uri.fsPath;
      }
    }
    return undefined;
  }

  private async copyLocalPathToBoard(
    localPath: string,
    remoteParentDir: string,
    onProgress: (remotePath: string) => void,
    ignorePatterns?: string[],
    workspaceRoot?: string
  ): Promise<number> {
    const wsRoot = workspaceRoot ?? this.findContainingWorkspaceRoot(localPath);
    const patterns = ignorePatterns ?? (wsRoot ? loadIgnorePatterns(wsRoot) : []);
    const stat = fs.statSync(localPath);
    const baseName = path.basename(localPath);
    let relForIgnore = baseName;
    if (wsRoot) {
      const resolvedRoot = path.resolve(wsRoot);
      const resolvedLocal = path.resolve(localPath);
      const relCheck =
        process.platform === "win32"
          ? path.relative(resolvedRoot.toLowerCase(), resolvedLocal.toLowerCase())
          : path.relative(resolvedRoot, resolvedLocal);
      if (relCheck && !relCheck.startsWith("..") && !path.isAbsolute(relCheck)) {
        relForIgnore = path
          .relative(resolvedRoot, resolvedLocal)
          .split(path.sep)
          .join("/");
      }
    }

    if (patterns.length > 0 && shouldIgnorePath(relForIgnore, patterns)) {
      return 0;
    }

    const remotePath =
      remoteParentDir === "/" ? `/${baseName}` : `${remoteParentDir.replace(/\/+$/, "")}/${baseName}`;

    if (stat.isDirectory()) {
      try {
        await this.bridge.mkdir(remotePath);
      } catch {
        // Directory may already exist on board
      }
      let count = 0;
      const entries = fs.readdirSync(localPath, { withFileTypes: true });
      for (const entry of entries) {
        count += await this.copyLocalPathToBoard(
          path.join(localPath, entry.name),
          remotePath,
          onProgress,
          patterns,
          wsRoot
        );
      }
      return count;
    }

    onProgress(remotePath);
    const content = fs.readFileSync(localPath);
    await this.bridge.writeFile(remotePath, content);
    this.onBoardPathWritten?.(remotePath);
    return 1;
  }

  private async copyBoardPathToLocal(
    boardItem: DraggedBoardItem,
    localParentDir: string,
    onProgress: (remotePath: string) => void
  ): Promise<number> {
    const baseName = path.posix.basename(boardItem.path);
    const localTarget = path.join(localParentDir, baseName);

    if (boardItem.isDir) {
      fs.mkdirSync(localTarget, { recursive: true });
      const entries = await this.bridge.listDir(boardItem.path);
      let count = 0;
      for (const entry of entries) {
        count += await this.copyBoardPathToLocal(
          { path: entry.path, isDir: entry.isDir },
          localTarget,
          onProgress
        );
      }
      return count;
    }

    onProgress(boardItem.path);
    const content = await this.bridge.readFile(boardItem.path);
    fs.mkdirSync(path.dirname(localTarget), { recursive: true });
    fs.writeFileSync(localTarget, content);
    return 1;
  }
}
