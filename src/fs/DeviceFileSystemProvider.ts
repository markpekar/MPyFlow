import * as path from "node:path";
import * as vscode from "vscode";
import { MpremoteBridge } from "../bridge/MpremoteBridge";

export const MPREMOTE_FS_SCHEME = "mpremote";

/**
 * Virtual FileSystemProvider for MicroPython device files (`mpremote:///path`).
 * Opening a file via this scheme:
 * - Shows it as a clean, saved document by default (not an untitled dirty buffer)
 * - Reuses and focuses the already-open editor tab on subsequent clicks
 * - Lets Ctrl+S save edits directly back to the connected board
 */
export class DeviceFileSystemProvider implements vscode.FileSystemProvider {
  private readonly _onDidChangeFile = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  public readonly onDidChangeFile = this._onDidChangeFile.event;

  constructor(private readonly bridge: MpremoteBridge) {}

  public watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  public async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    if (!this.bridge.currentPort) {
      throw vscode.FileSystemError.Unavailable("No MicroPython device connected");
    }

    const remotePath = uri.path || "/";
    if (remotePath === "/") {
      return {
        type: vscode.FileType.Directory,
        ctime: 0,
        mtime: Date.now(),
        size: 0,
      };
    }

    const parent = path.posix.dirname(remotePath);
    const name = path.posix.basename(remotePath);
    const entries = await this.bridge.listDir(parent);
    const match = entries.find((e) => e.name === name);
    if (!match) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    return {
      type: match.isDir ? vscode.FileType.Directory : vscode.FileType.File,
      ctime: 0,
      mtime: Date.now(),
      size: match.size,
    };
  }

  public async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    if (!this.bridge.currentPort) {
      throw vscode.FileSystemError.Unavailable("No MicroPython device connected");
    }
    const entries = await this.bridge.listDir(uri.path || "/");
    return entries.map((e) => [
      e.name,
      e.isDir ? vscode.FileType.Directory : vscode.FileType.File,
    ]);
  }

  public async createDirectory(uri: vscode.Uri): Promise<void> {
    if (!this.bridge.currentPort) {
      throw vscode.FileSystemError.Unavailable("No MicroPython device connected");
    }
    await this.bridge.mkdir(uri.path);
    this._onDidChangeFile.fire([{ type: vscode.FileChangeType.Created, uri }]);
  }

  public async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    if (!this.bridge.currentPort) {
      throw vscode.FileSystemError.Unavailable("No MicroPython device connected");
    }
    try {
      const buf = await this.bridge.readFile(uri.path);
      return new Uint8Array(buf);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/FileNotFound|ENOENT|No such file|not found/i.test(msg)) {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
      throw vscode.FileSystemError.Unavailable(msg);
    }
  }

  public async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    if (!this.bridge.currentPort) {
      throw vscode.FileSystemError.Unavailable("No MicroPython device connected");
    }
    await this.bridge.writeFile(uri.path, Buffer.from(content));
    this._onDidChangeFile.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  public async delete(uri: vscode.Uri): Promise<void> {
    if (!this.bridge.currentPort) {
      throw vscode.FileSystemError.Unavailable("No MicroPython device connected");
    }
    await this.bridge.removeFile(uri.path);
    this._onDidChangeFile.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
  }

  public async rename(oldUri: vscode.Uri, newUri: vscode.Uri): Promise<void> {
    if (!this.bridge.currentPort) {
      throw vscode.FileSystemError.Unavailable("No MicroPython device connected");
    }
    await this.bridge.renameFile(oldUri.path, newUri.path);
    this._onDidChangeFile.fire([
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri },
    ]);
  }
}
