import * as fs from "node:fs";
import * as path from "node:path";

export interface IntelliSenseConfigResult {
  settingsPath: string;
  stubsDir: string;
  pythonPath: string;
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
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

  let settings: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    } catch {
      settings = {};
    }
  }

  const normStubs = normalizePosix(stubsDir);
  const normRoot = normalizePosix(typingsRootDir ?? path.dirname(stubsDir));
  const normPython = normalizePosix(pythonPath);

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
