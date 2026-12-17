import * as fs from "node:fs";
import * as path from "node:path";

export type MountHintKind = "import" | "enoent";

export interface MountHintMatch {
  kind: MountHintKind;
  targetDir: string;
  missingName: string | null;
  message: string;
  terminalTip: string;
}

const IGNORED_PROJECT_DIRS = new Set([
  ".git",
  ".vscode",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
]);

function isInsideDir(candidatePath: string, rootDir: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedRoot = path.resolve(rootDir);
  const a = process.platform === "win32" ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const b = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const rel = path.relative(b, a);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function findContainingWorkspaceRoot(
  localFilePath: string,
  workspaceRoots: string[]
): string | undefined {
  if (!localFilePath) {
    return undefined;
  }
  const fileDir = path.dirname(path.resolve(localFilePath));
  for (const rawRoot of workspaceRoots) {
    if (!rawRoot) {
      continue;
    }
    const resolvedRoot = path.resolve(rawRoot);
    if (isInsideDir(fileDir, resolvedRoot)) {
      return resolvedRoot;
    }
  }
  return undefined;
}

function hasLocalModule(dir: string, modParts: string[]): boolean {
  if (!dir || modParts.length === 0 || !fs.existsSync(dir)) {
    return false;
  }
  const modRel = path.join(...modParts);
  if (
    fs.existsSync(path.join(dir, `${modRel}.py`)) ||
    fs.existsSync(path.join(dir, modRel, "__init__.py"))
  ) {
    return true;
  }
  if (modParts.length > 1) {
    const pkgDir = path.join(dir, modParts[0]);
    if (fs.existsSync(path.join(pkgDir, "__init__.py"))) {
      return true;
    }
  }
  return false;
}

function existsInsideBaseDir(baseDir: string, relFile: string): boolean {
  if (!baseDir || !relFile || path.isAbsolute(relFile)) {
    return false;
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relFile);
  if (!isInsideDir(resolvedTarget, resolvedBase)) {
    return false;
  }
  return fs.existsSync(resolvedTarget);
}

function hasAnyProjectFile(dir: string, depth = 0): boolean {
  if (depth > 3 || !dir || !fs.existsSync(dir)) {
    return false;
  }
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_PROJECT_DIRS.has(entry.name)) {
        continue;
      }
      if (entry.isFile()) {
        return true;
      }
      if (entry.isDirectory() && hasAnyProjectFile(path.join(dir, entry.name), depth + 1)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function extractEnoentFilename(stderr: string, code: string): string | null {
  const pyErrMatch = stderr.match(
    /FileNotFoundError:\s*\[Errno 2\][^:'"\r\n]*:\s*['"]([^'"]+)['"]/i
  );
  if (pyErrMatch?.[1]) {
    return pyErrMatch[1];
  }

  const lines = code.split(/\r?\n/);
  const frameMatches = Array.from(
    stderr.matchAll(/File\s+["']<(?:stdin|device)>["'],\s+line\s+(\d+)/g)
  );
  for (let i = frameMatches.length - 1; i >= 0; i--) {
    const lineNum = Number.parseInt(frameMatches[i][1], 10);
    if (!Number.isFinite(lineNum) || lineNum < 1 || lineNum > lines.length) {
      continue;
    }
    const lineText = lines[lineNum - 1];
    const openMatch = lineText.match(/\bopen\s*\(\s*[rubfRUBF]*(['"])([^'"]+)\1/);
    if (openMatch?.[2]) {
      return openMatch[2];
    }
    const osMatch = lineText.match(/\bos\.(?:stat|listdir)\s*\(\s*(['"])([^'"]+)\1/);
    if (osMatch?.[2]) {
      return osMatch[2];
    }
  }
  return null;
}

export function detectLocalMountHint(params: {
  stderr: string;
  code: string;
  localFilePath?: string;
  workspaceRoots: string[];
  isMounted: boolean;
}): MountHintMatch | null {
  const { stderr, code, localFilePath, workspaceRoots, isMounted } = params;
  if (isMounted || !stderr) {
    return null;
  }

  const fileDir = localFilePath ? path.dirname(path.resolve(localFilePath)) : undefined;
  const containingWsRoot = localFilePath
    ? findContainingWorkspaceRoot(localFilePath, workspaceRoots)
    : undefined;

  // Branch A: ImportError / ModuleNotFoundError
  const missingMod = stderr.match(
    /(?:ImportError|ModuleNotFoundError):\s+no module named ['"]([^'"]+)['"]/i
  );
  if (missingMod?.[1]) {
    const modName = missingMod[1];
    const cleanMod = modName.replace(/\.py$/i, "");
    const modParts = cleanMod.split(".").filter(Boolean);
    if (modParts.length === 0) {
      return null;
    }

    const candidates: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (dir?: string): void => {
      if (!dir) {
        return;
      }
      const resolved = path.resolve(dir);
      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push(resolved);
      }
    };

    addCandidate(fileDir);
    addCandidate(containingWsRoot);
    for (const root of workspaceRoots) {
      addCandidate(root);
    }

    for (const dir of candidates) {
      if (hasLocalModule(dir, modParts)) {
        const targetDir =
          containingWsRoot ??
          findContainingWorkspaceRoot(path.join(dir, "x"), workspaceRoots) ??
          dir;
        return {
          kind: "import",
          targetDir,
          missingName: modName,
          message: `Module '${modName}' exists in your workspace, but the folder isn't mounted on the board (/remote). Mount and re-run?`,
          terminalTip: `Tip: Module '${modName}' exists in your workspace, but /remote is not mounted. Use 'Mount Workspace Live (/remote)' to import local modules without copying to flash.`,
        };
      }
    }
    return null;
  }

  // Branch B: OSError: [Errno 2] ENOENT / OSError: 2 / FileNotFoundError
  const isEnoent = /(?:OSError:\s*(?:\[Errno 2\]\s*ENOENT|2\b)|FileNotFoundError:\s*\[Errno 2\])/i.test(
    stderr
  );
  if (!isEnoent) {
    return null;
  }

  const defaultTargetDir =
    containingWsRoot ?? (workspaceRoots[0] ? path.resolve(workspaceRoots[0]) : undefined) ?? fileDir;
  if (!defaultTargetDir || !fs.existsSync(defaultTargetDir)) {
    return null;
  }

  const missingFile = extractEnoentFilename(stderr, code);
  if (missingFile !== null) {
    if (missingFile.startsWith("/")) {
      return null;
    }
    let targetDir: string | null = null;
    if (existsInsideBaseDir(defaultTargetDir, missingFile)) {
      targetDir = defaultTargetDir;
    } else if (fileDir && existsInsideBaseDir(fileDir, missingFile)) {
      targetDir = fileDir;
    }
    if (!targetDir) {
      return null;
    }
    return {
      kind: "enoent",
      targetDir,
      missingName: missingFile,
      message: `File '${missingFile}' exists in your workspace, but the folder isn't mounted on the board (/remote). Mount and re-run?`,
      terminalTip: `Tip: File '${missingFile}' exists in your workspace, but /remote is not mounted. Use 'Mount Workspace Live (/remote)' to read local files without copying to flash.`,
    };
  }

  if (!hasAnyProjectFile(defaultTargetDir)) {
    return null;
  }
  return {
    kind: "enoent",
    targetDir: defaultTargetDir,
    missingName: null,
    message:
      "A file wasn't found on the board (ENOENT), and your workspace isn't mounted at /remote. Mount workspace and re-run?",
    terminalTip:
      "Tip: Board raised ENOENT (file not found) while /remote is unmounted. Use 'Mount Workspace Live (/remote)' to read local project files without copying to flash.",
  };
}
