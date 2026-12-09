import * as vscode from "vscode";
import { MpremoteBridge } from "../bridge/MpremoteBridge";

/**
 * Native VS Code Pseudoterminal connected directly to the persistent Python sidecar.
 * Handles both interactive MicroPython REPL and live stdin/stdout of running scripts.
 */
export class ReplTerminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  public readonly onDidWrite: vscode.Event<string> = this.writeEmitter.event;

  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  public readonly onDidClose: vscode.Event<number | void> = this.closeEmitter.event;

  private readonly nameEmitter = new vscode.EventEmitter<string>();
  public readonly onDidChangeName: vscode.Event<string> = this.nameEmitter.event;

  private readonly onReplDataBound: (chunk: string) => void;
  private readonly onDeviceStateBound: () => void;
  private isOpen = false;
  private execRunning = false;
  private listenersAttached = false;
  private pendingWrites: string[] = [];
  private pendingReplData: string[] = [];

  constructor(private readonly bridge: MpremoteBridge) {
    this.onReplDataBound = (chunk: string) => {
      if (this.execRunning) {
        this.pendingReplData.push(chunk);
        return;
      }
      if (!this.isOpen) {
        this.pendingWrites.push(chunk);
        return;
      }
      this.writeEmitter.fire(chunk);
    };
    this.onDeviceStateBound = () => {
      this.nameEmitter.fire(`MPyFlow Terminal (${this.bridge.currentPort ?? "offline"})`);
    };
    // Subscribe immediately so early replData before open() is buffered in pendingWrites
    this.attachListeners();
  }

  private attachListeners(): void {
    if (this.listenersAttached) {
      return;
    }
    this.listenersAttached = true;
    this.bridge.on("replData", this.onReplDataBound);
    this.bridge.on("deviceState", this.onDeviceStateBound);
  }

  public setExecRunning(running: boolean): void {
    this.execRunning = running;
    if (!running && this.pendingReplData.length > 0) {
      const chunks = this.pendingReplData;
      this.pendingReplData = [];
      for (const chunk of chunks) {
        if (this.isOpen) {
          this.writeEmitter.fire(chunk);
        } else {
          this.pendingWrites.push(chunk);
        }
      }
    }
  }

  public open(): void {
    this.isOpen = true;
    this.attachListeners();
    const port = this.bridge.currentPort;
    if (port) {
      this.writeEmitter.fire(
        `\x1b[36m[MPyFlow Terminal connected to ${port}]\x1b[0m\r\n` +
          `\x1b[90mTips: Ctrl+C interrupt script, Ctrl+D soft reset (stops timers/BLE), Ctrl+B REPL banner\x1b[0m\r\n`
      );
    } else {
      this.writeEmitter.fire(
        `\x1b[33m[No device connected. Connect a device from the MPyFlow sidebar first.]\x1b[0m\r\n`
      );
    }
    for (const chunk of this.pendingWrites) {
      this.writeEmitter.fire(chunk);
    }
    this.pendingWrites = [];
  }

  public close(): void {
    this.isOpen = false;
    if (this.listenersAttached) {
      this.listenersAttached = false;
      this.bridge.off("replData", this.onReplDataBound);
      this.bridge.off("deviceState", this.onDeviceStateBound);
    }
  }

  public handleInput(data: string): void {
    if (data === "\x1b[15;2~" || data === "\x1b[28~") {
      if (this.execRunning) {
        void vscode.commands.executeCommand("espMpremote.interrupt");
      }
      return;
    }
    if (data === "\x1b[15~") {
      if (!this.execRunning) {
        void vscode.commands.executeCommand("espMpremote.runActiveFile");
      }
      return;
    }
    if (!this.bridge.currentPort) {
      this.writeEmitter.fire("\r\n\x1b[31mNot connected to any device.\x1b[0m\r\n");
      return;
    }
    // Forward directly to bridge (feeds active script input() / Ctrl+C or friendly REPL)
    this.bridge.writeRepl(data);
  }

  public writeOutput(text: string): void {
    const normalized = text.replace(/\r?\n/g, "\r\n");
    if (!this.isOpen) {
      this.pendingWrites.push(normalized);
      return;
    }
    this.writeEmitter.fire(normalized);
  }

  public writeBanner(message: string): void {
    this.writeOutput(`\n\x1b[36m${message}\x1b[0m\n`);
  }

  public writeError(message: string): void {
    this.writeOutput(`\x1b[31m${message}\x1b[0m`);
  }

  public writeDim(message: string): void {
    this.writeOutput(`\n\x1b[90m${message}\x1b[0m\n`);
  }
}
