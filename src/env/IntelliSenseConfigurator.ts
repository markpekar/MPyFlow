import * as fs from "node:fs";
import * as path from "node:path";

export interface IntelliSenseConfigResult {
  settingsPath: string;
  stubsDir: string;
  pythonPath: string;
  skipped?: boolean;
  warning?: string;
}

/**
 * Strips JSONC comments (`// ...`, `/* ... *\/`) and trailing commas outside string literals
 * so VS Code workspace `.vscode/settings.json` files can be parsed safely without data loss.
 */
export function stripJsonCommentsAndTrailingCommas(text: string): string {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  let noComments = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === "/" && input[i + 1] === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n" && input[i] !== "\r") {
        i++;
      }
      if (i < input.length) {
        noComments += input[i];
      }
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        i++;
      }
      i++;
      continue;
    }
    noComments += ch;
  }

  let out = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) {
        j++;
      }
      if (j < noComments.length && (noComments[j] === "}" || noComments[j] === "]")) {
        continue;
      }
    }
    out += ch;
  }

  return out;
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

function normalizeCompare(p: string): string {
  const norm = normalizePosix(p);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function isUnderRoot(entry: unknown, typingsRootNorm: string): boolean {
  if (typeof entry !== "string" || !typingsRootNorm) {
    return false;
  }
  const norm = normalizeCompare(entry);
  return norm === typingsRootNorm || norm.startsWith(typingsRootNorm + "/");
}

/**
 * Returns true if the workspace folder appears to be a MicroPython project:
 * contains `.mpyignore` or `boot.py`, or already references MPyFlow's managed
 * typings directory in `.vscode/settings.json`.
 */
export function isMicroPythonWorkspaceFolder(
  workspaceDir: string,
  typingsRootDir?: string
): boolean {
  if (
    fs.existsSync(path.join(workspaceDir, ".mpyignore")) ||
    fs.existsSync(path.join(workspaceDir, "boot.py"))
  ) {
    return true;
  }

  if (!typingsRootDir) {
    return false;
  }

  const settingsPath = path.join(workspaceDir, ".vscode", "settings.json");
  if (!fs.existsSync(settingsPath)) {
    return false;
  }

  try {
    const raw = fs.readFileSync(settingsPath, "utf-8");
    if (!raw.trim()) {
      return false;
    }
    const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const settings = parsed as Record<string, unknown>;
    const normRoot = normalizeCompare(typingsRootDir);
    if (isUnderRoot(settings["python.analysis.stubPath"], normRoot)) {
      return true;
    }
    if (
      Array.isArray(settings["python.analysis.typeshedPaths"]) &&
      settings["python.analysis.typeshedPaths"].some((entry) => isUnderRoot(entry, normRoot))
    ) {
      return true;
    }
    if (
      Array.isArray(settings["python.analysis.extraPaths"]) &&
      settings["python.analysis.extraPaths"].some((entry) => isUnderRoot(entry, normRoot))
    ) {
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

function replaceManagedPath(existing: string[], typingsRootNorm: string, nextStubsNorm: string): string[] {
  const prefix = typingsRootNorm + "/";
  const filtered = existing.filter((entry) => {
    const norm = normalizePosix(entry);
    return norm !== typingsRootNorm && !norm.startsWith(prefix) && norm !== nextStubsNorm;
  });
  return [nextStubsNorm, ...filtered];
}

/**
 * Configures VS Code / Pylance / Pyright workspace settings (.vscode/settings.json)
 * so IntelliSense resolves MicroPython modules for the active board port
 * without accumulating stale stubs from previously connected boards.
 */
export function configureWorkspaceMicroPythonIntelliSense(
  workspaceDir: string,
  pythonPath: string,
  stubsDir: string,
  typingsRootDir?: string
): IntelliSenseConfigResult {
  const vscodeDir = path.join(workspaceDir, ".vscode");
  const settingsPath = path.join(vscodeDir, "settings.json");

  fs.mkdirSync(vscodeDir, { recursive: true });

  const normStubs = normalizePosix(stubsDir);
  const normRoot = normalizePosix(typingsRootDir ?? path.dirname(stubsDir));
  const normPython = normalizePosix(pythonPath);

  let settings: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    try {
      const raw = fs.readFileSync(settingsPath, "utf-8");
      if (raw.trim()) {
        const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Root JSON value must be an object.");
        }
        settings = parsed as Record<string, unknown>;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        settingsPath,
        stubsDir: normStubs,
        pythonPath: normPython,
        skipped: true,
        warning: `Could not parse existing settings.json safely (${msg}); left file untouched.`,
      };
    }
  }

  const existingExtra = Array.isArray(settings["python.analysis.extraPaths"])
    ? (settings["python.analysis.extraPaths"] as string[])
    : [];
  const existingTypeshed = Array.isArray(settings["python.analysis.typeshedPaths"])
    ? (settings["python.analysis.typeshedPaths"] as string[])
    : [];

  settings["python.defaultInterpreterPath"] = normPython;
  settings["python.analysis.stubPath"] = normStubs;
  settings["python.analysis.extraPaths"] = replaceManagedPath(existingExtra, normRoot, normStubs);
  settings["python.analysis.typeshedPaths"] = replaceManagedPath(
    existingTypeshed,
    normRoot,
    normStubs
  );
  settings["python.analysis.diagnosticSeverityOverrides"] = {
    ...(typeof settings["python.analysis.diagnosticSeverityOverrides"] === "object" &&
    settings["python.analysis.diagnosticSeverityOverrides"] !== null
      ? (settings["python.analysis.diagnosticSeverityOverrides"] as Record<string, string>)
      : {}),
    reportMissingModuleSource: "none",
  };

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf-8");

  return {
    settingsPath,
    stubsDir: normStubs,
    pythonPath: normPython,
  };
}
