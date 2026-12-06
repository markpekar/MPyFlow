import * as vscode from "vscode";

/**
 * Safe OutputChannel wrapper that guards against logging after channel disposal
 * (e.g. async sidecar exit messages arriving during extension deactivation).
 */
export class ExtensionLogger implements vscode.Disposable {
  private readonly channel: vscode.OutputChannel;
  private disposed = false;

  constructor(name: string) {
    this.channel = vscode.window.createOutputChannel(name);
  }

  public log(line: string): void {
    if (this.disposed) {
      return;
    }
    try {
      this.channel.appendLine(line);
    } catch {
      this.disposed = true;
    }
  }

  public append(chunk: string): void {
    if (this.disposed) {
      return;
    }
    try {
      this.channel.append(chunk);
    } catch {
      this.disposed = true;
    }
  }

  public show(preserveFocus = true): void {
    if (this.disposed) {
      return;
    }
    try {
      this.channel.show(preserveFocus);
    } catch {
      this.disposed = true;
    }
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.channel.dispose();
  }
}
