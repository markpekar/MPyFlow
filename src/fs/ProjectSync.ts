import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MpremoteBridge } from "../bridge/MpremoteBridge";

export interface SyncStats {
  transferred: number;
  skipped: number;
}

export type SyncAction = "create" | "overwrite";

export interface SyncFileChange {
  localPath: string;
  remotePath: string;
  action: SyncAction;
  sourceSize: number;
  targetSize: number | null;
}

export interface SyncPlan {
  direction: "toBoard" | "fromBoard";
  workspaceRoot: string;
  changes: SyncFileChange[];
  unchanged: string[];
  knownBoardDirs: Set<string>;
}

const ALWAYS_IGNORED_PATTERNS = [".git", ".mpyignore"];

const DEFAULT_IGNORE_PATTERNS = [
  ".git",
  ".vscode",
  ".venv",
  "venv",
  "node_modules",
  "__pycache__",
  "dist",
  ".pytest_cache",
  ".mypy_cache",
  ".gitignore",
  ".mpyignore",
  "*.pyc",
];

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export function loadIgnorePatterns(workspaceRoot: string): string[] {
  const mpyIgnorePath = path.join(workspaceRoot, ".mpyignore");
  if (fs.existsSync(mpyIgnorePath)) {
    const patterns = new Set<string>(ALWAYS_IGNORED_PATTERNS);
    try {
      const lines = fs.readFileSync(mpyIgnorePath, "utf-8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith("#")) {
          patterns.add(trimmed);
        }
      }
    } catch {
      // Fall back to default patterns if .mpyignore cannot be read
      return [...DEFAULT_IGNORE_PATTERNS];
    }
    return Array.from(patterns);
  }

  return [...DEFAULT_IGNORE_PATTERNS];
}

export function shouldIgnorePath(relPosixPath: string, patterns: string[]): boolean {
  const normalized = relPosixPath.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!normalized) {
    return false;
  }
  const segments = normalized.split("/");
  const baseName = segments[segments.length - 1];

  for (const rawPattern of patterns) {
    const pattern = rawPattern.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!pattern) {
      continue;
    }

    if (pattern.includes("*") || pattern.includes("?")) {
      const re = globToRegExp(pattern);
      if (re.test(normalized) || re.test(baseName) || segments.some((seg) => re.test(seg))) {
        return true;
      }
      continue;
    }

    if (pattern.includes("/")) {
      if (normalized === pattern || normalized.startsWith(`${pattern}/`)) {
        return true;
      }
    } else if (baseName === pattern || segments.includes(pattern)) {
      return true;
    }
  }

  return false;
}

interface BoardTreeSnapshot {
  files: Map<string, number>;
  dirs: Set<string>;
}

async function scanBoardTree(
  bridge: MpremoteBridge,
  dir = "/",
  snapshot: BoardTreeSnapshot = { files: new Map(), dirs: new Set(["/"]) }
): Promise<BoardTreeSnapshot> {
  const entries = await bridge.listDir(dir);
  for (const entry of entries) {
    if (entry.isDir) {
      snapshot.dirs.add(entry.path);
      await scanBoardTree(bridge, entry.path, snapshot);
    } else {
      snapshot.files.set(entry.path, entry.size);
    }
  }
  return snapshot;
}

function collectLocalFiles(
  rootDir: string,
  patterns: string[],
  currentRel = "",
  out: Array<{ localPath: string; remotePath: string }> = []
): Array<{ localPath: string; remotePath: string }> {
  const absDir = currentRel ? path.join(rootDir, currentRel) : rootDir;
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries) {
    const relPosix = currentRel ? `${currentRel}/${entry.name}` : entry.name;
    if (shouldIgnorePath(relPosix, patterns)) {
      continue;
    }
    const localPath = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      collectLocalFiles(rootDir, patterns, relPosix, out);
    } else if (entry.isFile()) {
      out.push({ localPath, remotePath: `/${relPosix}` });
    }
  }
  return out;
}

async function ensureRemoteDir(
  bridge: MpremoteBridge,
  dirPath: string,
  knownDirs: Set<string>
): Promise<void> {
  if (!dirPath || dirPath === "/" || knownDirs.has(dirPath)) {
    return;
  }
  const parts = dirPath.split("/").filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur += `/${part}`;
    if (!knownDirs.has(cur)) {
      try {
        await bridge.mkdir(cur);
      } catch {
        // Directory may already exist
      }
      knownDirs.add(cur);
    }
  }
}

/**
 * Dry-run planner for uploading workspace files to the connected board (Repository -> On Board).
 * Compares size first, then SHA-256 hash on equal size to classify each file as create, overwrite, or unchanged.
 */
export async function planSyncProjectToBoard(
  bridge: MpremoteBridge,
  workspaceRoot: string,
  onProgress?: (message: string) => void
): Promise<SyncPlan> {
  const patterns = loadIgnorePatterns(workspaceRoot);
  const localFiles = collectLocalFiles(workspaceRoot, patterns).sort((a, b) =>
    a.remotePath.localeCompare(b.remotePath)
  );

  onProgress?.("Scanning board filesystem...");
  const board = await scanBoardTree(bridge, "/");

  const changes: SyncFileChange[] = [];
  const unchanged: string[] = [];

  for (const file of localFiles) {
    const content = fs.readFileSync(file.localPath);
    const remoteSize = board.files.get(file.remotePath);

    if (remoteSize === undefined) {
      changes.push({
        localPath: file.localPath,
        remotePath: file.remotePath,
        action: "create",
        sourceSize: content.length,
        targetSize: null,
      });
      continue;
    }

    if (remoteSize === content.length) {
      const remoteHash = await bridge.hashFile(file.remotePath);
      if (remoteHash.exists && remoteHash.sha256 === sha256Hex(content)) {
        unchanged.push(file.remotePath);
        continue;
      }
    }

    changes.push({
      localPath: file.localPath,
      remotePath: file.remotePath,
      action: "overwrite",
      sourceSize: content.length,
      targetSize: remoteSize,
    });
  }

  return {
    direction: "toBoard",
    workspaceRoot,
    changes,
    unchanged,
    knownBoardDirs: board.dirs,
  };
}

/**
 * Executes a planned upload to the board, optionally restricted to `selectedRemotePaths`.
 */
export async function applySyncProjectToBoard(
  bridge: MpremoteBridge,
  plan: SyncPlan,
  selectedRemotePaths?: Iterable<string>,
  onProgress?: (message: string) => void
): Promise<SyncStats> {
  const selectedSet = selectedRemotePaths ? new Set(selectedRemotePaths) : null;
  const knownDirs = new Set(plan.knownBoardDirs);

  let transferred = 0;
  let skipped = plan.unchanged.length;

  for (const change of plan.changes) {
    if (selectedSet && !selectedSet.has(change.remotePath)) {
      skipped++;
      continue;
    }
    const content = fs.readFileSync(change.localPath);
    const parentDir = path.posix.dirname(change.remotePath);
    await ensureRemoteDir(bridge, parentDir, knownDirs);
    onProgress?.(`Uploading ${change.remotePath}`);
    await bridge.writeFile(change.remotePath, content);
    transferred++;
  }

  return { transferred, skipped };
}

/**
 * Incrementally upload workspace files to the connected board (Repository -> On Board).
 * Compares size first, then SHA-256 hash on equal size to skip unchanged files.
 * Extra files on the board (such as /lib packages installed via mip) are preserved.
 */
export async function syncProjectToBoard(
  bridge: MpremoteBridge,
  workspaceRoot: string,
  onProgress?: (message: string) => void
): Promise<SyncStats> {
  const plan = await planSyncProjectToBoard(bridge, workspaceRoot, onProgress);
  return applySyncProjectToBoard(bridge, plan, undefined, onProgress);
}

/**
 * Dry-run planner for downloading board files into the local workspace (On Board -> Repository).
 * Compares size first, then SHA-256 hash on equal size to classify each file as create, overwrite, or unchanged.
 */
export async function planSyncBoardToProject(
  bridge: MpremoteBridge,
  workspaceRoot: string,
  onProgress?: (message: string) => void
): Promise<SyncPlan> {
  onProgress?.("Scanning board filesystem...");
  const board = await scanBoardTree(bridge, "/");

  const changes: SyncFileChange[] = [];
  const unchanged: string[] = [];

  const sortedEntries = Array.from(board.files.entries()).sort((a, b) => a[0].localeCompare(b[0]));

  for (const [remotePath, remoteSize] of sortedEntries) {
    const relSegments = remotePath.replace(/^\/+/, "").split("/").filter(Boolean);
    if (relSegments.length === 0) {
      continue;
    }
    const localPath = path.join(workspaceRoot, ...relSegments);

    if (!fs.existsSync(localPath)) {
      changes.push({
        localPath,
        remotePath,
        action: "create",
        sourceSize: remoteSize,
        targetSize: null,
      });
      continue;
    }

    const stat = fs.statSync(localPath);
    if (stat.isFile() && stat.size === remoteSize) {
      const remoteHash = await bridge.hashFile(remotePath);
      if (remoteHash.exists && remoteHash.sha256 === sha256Hex(fs.readFileSync(localPath))) {
        unchanged.push(remotePath);
        continue;
      }
    }

    changes.push({
      localPath,
      remotePath,
      action: "overwrite",
      sourceSize: remoteSize,
      targetSize: stat.isFile() ? stat.size : null,
    });
  }

  return {
    direction: "fromBoard",
    workspaceRoot,
    changes,
    unchanged,
    knownBoardDirs: board.dirs,
  };
}

/**
 * Executes a planned download from the board, optionally restricted to `selectedRemotePaths`.
 */
export async function applySyncBoardToProject(
  bridge: MpremoteBridge,
  plan: SyncPlan,
  selectedRemotePaths?: Iterable<string>,
  onProgress?: (message: string) => void
): Promise<SyncStats> {
  const selectedSet = selectedRemotePaths ? new Set(selectedRemotePaths) : null;

  let transferred = 0;
  let skipped = plan.unchanged.length;

  for (const change of plan.changes) {
    if (selectedSet && !selectedSet.has(change.remotePath)) {
      skipped++;
      continue;
    }
    onProgress?.(`Downloading ${change.remotePath}`);
    const content = await bridge.readFile(change.remotePath);
    fs.mkdirSync(path.dirname(change.localPath), { recursive: true });
    fs.writeFileSync(change.localPath, content);
    transferred++;
  }

  return { transferred, skipped };
}

/**
 * Incrementally download board files into the local workspace (On Board -> Repository).
 * Compares size first, then SHA-256 hash on equal size to skip unchanged files.
 */
export async function syncBoardToProject(
  bridge: MpremoteBridge,
  workspaceRoot: string,
  onProgress?: (message: string) => void
): Promise<SyncStats> {
  const plan = await planSyncBoardToProject(bridge, workspaceRoot, onProgress);
  return applySyncBoardToProject(bridge, plan, undefined, onProgress);
}
