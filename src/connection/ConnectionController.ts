import * as vscode from "vscode";
import { DeviceStateEvent, MpremoteBridge } from "../bridge/MpremoteBridge";
import { ExtensionLogger } from "../utils/ExtensionLogger";

export interface ConnectionControllerDeps {
  onDisconnected: () => void;
  onReconnected: () => void;
}

/**
 * Manages the VS Code Status Bar item, `espMpremote.hasConnectedDevice` context key,
 * and automatic reconnect scheduling after unexpected serial drops.
 */
export class ConnectionController implements vscode.Disposable {
  private readonly statusBar: vscode.StatusBarItem;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private initialized = false;

  private readonly onDeviceState = (ev: DeviceStateEvent): void => {
    this.updateStatusBar();
    if (ev.state === "offline" && ev.unexpected && ev.port) {
      this.scheduleReconnect(ev.port);
    } else if (ev.state !== "offline") {
      this.cancelReconnect();
    }
  };

  constructor(
    private readonly bridge: MpremoteBridge,
    private readonly logger: ExtensionLogger,
    private readonly deps: ConnectionControllerDeps
  ) {
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.statusBar.command = "espMpremote.connectDevice";
  }

  public initialize(): void {
    if (!this.initialized) {
      this.initialized = true;
      this.bridge.on("deviceState", this.onDeviceState);
    }
    this.updateStatusBar();
    this.statusBar.show();
  }

  public syncConnectedContext(): void {
    const isConnected = Boolean(
      this.bridge.currentPort && this.bridge.connectionState !== "offline"
    );
    void vscode.commands.executeCommand("setContext", "espMpremote.hasConnectedDevice", isConnected);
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
      this.statusBar.text = `$(plug) MPyFlow: ${port}`;
      this.statusBar.tooltip =
        "Connected — REPL listening (click to switch device). Use Soft Reset (Ctrl+D) to stop background timers/BLE.";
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
        await this.bridge.getDeviceInfo();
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
      this.initialized = false;
    }
    this.statusBar.dispose();
  }
}
