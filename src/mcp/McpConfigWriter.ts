import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type McpIdeTarget =
  | "cursor-workspace"
  | "cursor-global"
  | "vscode-workspace"
  | "antigravity-global"
  | "windsurf-global"
  | "claude-workspace";

export interface ResolveConfigPathOptions {
  workspaceRoot?: string;
  homeDir?: string;
}

export function resolveMcpConfigPath(
  target: McpIdeTarget,
  options: ResolveConfigPathOptions = {}
): string {
  const homeDir = options.homeDir ?? os.homedir();
  const workspaceRoot = options.workspaceRoot;

  switch (target) {
    case "cursor-workspace":
      if (!workspaceRoot) {
        throw new Error("Workspace root is required for cursor-workspace target.");
      }
      return path.join(workspaceRoot, ".cursor", "mcp.json");
    case "cursor-global":
      return path.join(homeDir, ".cursor", "mcp.json");
    case "vscode-workspace":
      if (!workspaceRoot) {
        throw new Error("Workspace root is required for vscode-workspace target.");
      }
      return path.join(workspaceRoot, ".vscode", "mcp.json");
    case "antigravity-global":
      return path.join(homeDir, ".gemini", "config", "mcp_config.json");
    case "windsurf-global":
      return path.join(homeDir, ".codeium", "windsurf", "mcp_config.json");
    case "claude-workspace":
      if (!workspaceRoot) {
        throw new Error("Workspace root is required for claude-workspace target.");
      }
      return path.join(workspaceRoot, ".mcp.json");
  }
}

export function buildMcpEntry(
  target: McpIdeTarget,
  url: string
): { rootKey: "mcpServers" | "servers"; entry: Record<string, unknown> } {
  switch (target) {
    case "vscode-workspace":
      return {
        rootKey: "servers",
        entry: { type: "http", url },
      };
    case "windsurf-global":
      return {
        rootKey: "mcpServers",
        entry: { serverUrl: url },
      };
    case "claude-workspace":
      return {
        rootKey: "mcpServers",
        entry: { type: "http", url },
      };
    case "cursor-workspace":
    case "cursor-global":
    case "antigravity-global":
      return {
        rootKey: "mcpServers",
        entry: { url },
      };
  }
}

export function upsertMcpConfigFile(
  filePath: string,
  target: McpIdeTarget,
  url: string
): { filePath: string; created: boolean } {
  const existed = fs.existsSync(filePath);
  let rootObj: Record<string, unknown> = {};

  if (existed) {
    const raw = fs.readFileSync(filePath, "utf-8").trim();
    if (raw.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(
          `Existing MCP config at '${filePath}' contains invalid JSON: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Existing MCP config at '${filePath}' must be a JSON object.`);
      }
      rootObj = parsed as Record<string, unknown>;
    }
  }

  const { rootKey, entry } = buildMcpEntry(target, url);
  const existingMap = rootObj[rootKey];
  if (
    existingMap !== undefined &&
    (!existingMap || typeof existingMap !== "object" || Array.isArray(existingMap))
  ) {
    throw new Error(
      `Existing MCP config at '${filePath}' has a non-object '${rootKey}' property.`
    );
  }

  const nextMap: Record<string, unknown> = {
    ...((existingMap as Record<string, unknown>) ?? {}),
    mpyflow: entry,
  };
  rootObj[rootKey] = nextMap;

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(rootObj, null, 2) + "\n", "utf-8");

  return { filePath, created: !existed };
}

export function removeMcpConfigEntry(
  filePath: string,
  target: McpIdeTarget
): { filePath: string; removed: boolean } {
  if (!fs.existsSync(filePath)) {
    return { filePath, removed: false };
  }
  const raw = fs.readFileSync(filePath, "utf-8").trim();
  if (!raw) {
    return { filePath, removed: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Existing MCP config at '${filePath}' contains invalid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Existing MCP config at '${filePath}' must be a JSON object.`);
  }

  const rootObj = parsed as Record<string, unknown>;
  const { rootKey } = buildMcpEntry(target, "");
  const existingMap = rootObj[rootKey];
  if (!existingMap || typeof existingMap !== "object" || Array.isArray(existingMap)) {
    return { filePath, removed: false };
  }

  const mapRecord = existingMap as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(mapRecord, "mpyflow")) {
    return { filePath, removed: false };
  }

  delete mapRecord.mpyflow;
  fs.writeFileSync(filePath, JSON.stringify(rootObj, null, 2) + "\n", "utf-8");
  return { filePath, removed: true };
}

export function buildStdioSnippet(
  nodeExecPath: string,
  proxyScriptPath: string,
  url: string
): string {
  return JSON.stringify(
    {
      mcpServers: {
        mpyflow: {
          command: nodeExecPath,
          args: [proxyScriptPath, "--url", url],
        },
      },
    },
    null,
    2
  );
}
