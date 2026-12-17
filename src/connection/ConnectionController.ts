import * as vscode from "vscode";
import { DeviceInfo, DeviceStateEvent, DeviceStats, MpremoteBridge } from "../bridge/MpremoteBridge";
import { ExtensionLogger } from "../utils/ExtensionLogger";

export function formatBytesShort(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return kb < 10 ? `${kb.toFixed(1)} KB` : `${Math.round(kb)} KB`;
  }
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

export interface ConnectionControllerDeps {
  onDisconnected: () => void;
  onReconnected: () => void;
  onStatsUpdated?: (stats: DeviceStats | null) => void;
}

/**
 * Manages the VS Code Status Bar item, `espMpremote.hasConnectedDevice` context key,
 * device telemetry (RAM/Flash/CPU), and automatic reconnect scheduling after unexpected serial drops.
 */
export class ConnectionController implements vscode.Disposable {
  private readonly statusBar: vscode.StatusBarItem;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private initialized = false;
  private deviceInfo: DeviceInfo | null = null;
  private deviceStats: DeviceStats | null = null;
  private lastMountedPath: string | null = null;

  private readonly onDeviceState = (ev: DeviceStateEvent): void => {
    if (ev.state === "offline") {
      this.deviceInfo = null;
      this.deviceStats = null;
      this.deps.onStatsUpdated?.(null);
      if (!ev.unexpected) {
        this.lastMountedPath = null;
      }
    }
    this.updateStatusBar();
    if (ev.state === "offline" && ev.unexpected && ev.port) {
      this.scheduleReconnect(ev.port);
    } else if (ev.state !== "offline") {
      this.cancelReconnect();
    }
  };

  private readonly onMountState = (): void => {
    const ms = this.bridge.mountState;
    if (ms.mounted && ms.localPath) {
      this.lastMountedPath = ms.localPath;
    } else if (!ms.mounted && this.bridge.connectionState !== "offline") {
      this.lastMountedPath = null;
    }
    this.syncMountContext();
    this.updateStatusBar();
  };

  constructor(
    private readonly bridge: MpremoteBridge,
    private readonly logger: ExtensionLogger,
    private readonly deps: ConnectionControllerDeps
  ) {
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.statusBar.command = "espMpremote.connectDevice";
  }

  public get stats(): DeviceStats | null {
    return this.deviceStats;
  }

  public setDeviceInfo(info: DeviceInfo | null): void {
    this.deviceInfo = info;
    this.updateStatusBar();
  }

  public setDeviceStats(stats: DeviceStats | null): void {
    this.deviceStats = stats;
    this.deps.onStatsUpdated?.(stats);
    this.updateStatusBar();
  }

  public async refreshDeviceStats(): Promise<DeviceStats | null> {
    if (!this.bridge.currentPort || this.bridge.connectionState !== "idle") {
      return null;
    }
    try {
      const stats = await this.bridge.getDeviceStats();
      this.setDeviceStats(stats);
      return stats;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.log(`[stats] Failed to read device telemetry: ${msg}`);
      return null;
    }
  }

  public initialize(): void {
    if (!this.initialized) {
      this.initialized = true;
      this.bridge.on("deviceState", this.onDeviceState);
      this.bridge.on("mountState", this.onMountState);
    }
    this.syncMountContext();
    this.updateStatusBar();
    this.statusBar.show();
  }

  public syncMountContext(): void {
    const isMounted = Boolean(
      this.bridge.currentPort &&
        this.bridge.connectionState !== "offline" &&
        this.bridge.mountState.mounted
    );
    void vscode.commands.executeCommand("setContext", "espMpremote.isWorkspaceMounted", isMounted);
  }

  public syncConnectedContext(): void {
    const isConnected = Boolean(
      this.bridge.currentPort && this.bridge.connectionState !== "offline"
    );
    void vscode.commands.executeCommand("setContext", "espMpremote.hasConnectedDevice", isConnected);
    this.syncMountContext();
    if (!isConnected) {
      this.deps.onDisconnected();
    }
  }

  public updateStatusBar(customText?: string): void {
    this.syncConnectedContext();
    if (customText) {
      this.statusBar.text = customText;
      return;
    }
    const port = this.bridge.currentPort;
    const state = this.bridge.connectionState ?? "offline";
    if (!port || state === "offline") {
      this.statusBar.text = "$(circuit-board) MPyFlow: Disconnected";
      this.statusBar.tooltip = "Click to connect to a MicroPython device";
    } else if (state === "busy") {
      this.statusBar.text = `$(sync~spin) MPyFlow: ${port} (busy)`;
      this.statusBar.tooltip = "Running operation on device";
    } else {
      const stats = this.deviceStats;
      const mountState = this.bridge.mountState;
      const telemetryParts: string[] = [];
      if (stats?.ramFree !== null && stats?.ramFree !== undefined) {
        telemetryParts.push(`RAM ${formatBytesShort(stats.ramFree)}`);
      }
      if (stats?.flashFree !== null && stats?.flashFree !== undefined) {
        telemetryParts.push(`Flash ${formatBytesShort(stats.flashFree)}`);
      }
      if (mountState.mounted) {
        telemetryParts.push(mountState.mountPoint || "/remote");
      }
      this.statusBar.text =
        telemetryParts.length > 0
          ? `$(plug) MPyFlow: ${port} · ${telemetryParts.join(" · ")}`
          : `$(plug) MPyFlow: ${port}`;

      const tooltipLines: string[] = [];
      if (this.deviceInfo) {
        tooltipLines.push(`${this.deviceInfo.platform} (${this.deviceInfo.version})`);
      }
      if (mountState.mounted && mountState.localPath) {
        tooltipLines.push(`Live mount: ${mountState.mountPoint} -> ${mountState.localPath}`);
      }
      if (stats) {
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
      tooltipLines.push(
        "Connected — REPL listening (click to switch device). Use Soft Reset (Ctrl+D) to stop background timers/BLE."
      );
      this.statusBar.tooltip = tooltipLines.join("\n");
    }
  }

  public cancelReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private static readonly MAX_RECONNECT_ATTEMPTS = 3;

  public scheduleReconnect(port: string, attempt = 1): void {
    this.cancelReconnect();
    const timeoutMs = vscode.workspace
      .getConfiguration("espMpremote")
      .get<number>("reconnectTimeoutMs", 5000);
    if (!timeoutMs || timeoutMs <= 0) {
      return;
    }
    this.logger.log(
      `[ext] Connection to ${port} lost unexpectedly. Will attempt reconnect (${attempt}/${ConnectionController.MAX_RECONNECT_ATTEMPTS}) in ${timeoutMs} ms...`
    );
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = undefined;
      if (this.bridge.currentPort) {
        return;
      }
      const baudrate = vscode.workspace
        .getConfiguration("espMpremote")
        .get<number>("baudrate", 115200);
      try {
        await this.bridge.connect(port, baudrate);
        const info = await this.bridge.getDeviceInfo();
        this.setDeviceInfo(info);
        void this.refreshDeviceStats();
        if (this.lastMountedPath) {
          try {
            await this.bridge.mountWorkspace(this.lastMountedPath);
            this.logger.log(`[ext] Re-mounted ${this.lastMountedPath} at /remote`);
          } catch (mountErr) {
            const mountMsg = mountErr instanceof Error ? mountErr.message : String(mountErr);
            this.logger.log(`[ext] Auto-remount failed after reconnect: ${mountMsg}`);
          }
        }
        this.logger.log(`[ext] Reconnected to ${port}`);
        this.deps.onReconnected();
      } catch (err) {
        if (this.bridge.currentPort === port) {
          try {
            await this.bridge.disconnect();
          } catch {
            // ignore cleanup errors
          }
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.log(
          `[ext] Reconnect attempt ${attempt}/${ConnectionController.MAX_RECONNECT_ATTEMPTS} to ${port} failed: ${msg}`
        );
        if (attempt < ConnectionController.MAX_RECONNECT_ATTEMPTS) {
          this.scheduleReconnect(port, attempt + 1);
        }
      }
    }, timeoutMs);
  }

  public dispose(): void {
    this.cancelReconnect();
    if (this.initialized) {
      this.bridge.off("deviceState", this.onDeviceState);
      this.bridge.off("mountState", this.onMountState);
      this.initialized = false;
    }
    this.statusBar.dispose();
  }
}
