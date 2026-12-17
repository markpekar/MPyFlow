import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type McpIdeTarget =
  | "claude-workspace"
  | "codex-global"
  | "vscode-workspace"
  | "antigravity-global"
  | "cursor-workspace"
  | "cursor-global"
  | "windsurf-global";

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
    case "claude-workspace":
      if (!workspaceRoot) {
        throw new Error("Workspace root is required for claude-workspace target.");
      }
      return path.join(workspaceRoot, ".mcp.json");
    case "codex-global":
      return path.join(homeDir, ".codex", "config.toml");
    case "vscode-workspace":
      if (!workspaceRoot) {
        throw new Error("Workspace root is required for vscode-workspace target.");
      }
      return path.join(workspaceRoot, ".vscode", "mcp.json");
    case "antigravity-global":
      return path.join(homeDir, ".gemini", "config", "mcp_config.json");
    case "cursor-workspace":
      if (!workspaceRoot) {
        throw new Error("Workspace root is required for cursor-workspace target.");
      }
      return path.join(workspaceRoot, ".cursor", "mcp.json");
    case "cursor-global":
      return path.join(homeDir, ".cursor", "mcp.json");
    case "windsurf-global":
      return path.join(homeDir, ".codeium", "windsurf", "mcp_config.json");
  }
}

export function buildMcpEntry(
  target: McpIdeTarget,
  url: string
): { rootKey: "mcpServers" | "servers" | "mcp_servers"; entry: Record<string, unknown> } {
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
    case "codex-global":
      return {
        rootKey: "mcp_servers",
        entry: { url },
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

export function buildClaudeCliCommand(url: string): string {
  return `claude mcp add --transport http mpyflow ${url}`;
}

export function buildCodexCliCommand(url: string): string {
  return `codex mcp add mpyflow --url ${url}`;
}

const TOML_TABLE_HEADER_RE = /^\s*\[/;
const TOML_MPYFLOW_TABLE_RE = /^\s*\[\s*mcp_servers\.(?:mpyflow|"mpyflow"|'mpyflow')\s*\]\s*(?:#.*)?$/;
const TOML_MPYFLOW_SUBTABLE_RE = /^\s*\[\s*mcp_servers\.(?:mpyflow|"mpyflow"|'mpyflow')\s*\./;
const TOML_URL_KEY_RE = /^\s*url\s*=/;

function escapeTomlBasicString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function getTomlMultilineStatePerLine(lines: string[]): boolean[] {
  const startsInMultiline: boolean[] = new Array(lines.length);
  let multilineQuote: '"""' | "'''" | null = null;

  for (let i = 0; i < lines.length; i++) {
    startsInMultiline[i] = multilineQuote !== null;
    const line = lines[i];
    let j = 0;

    while (j < line.length) {
      if (multilineQuote === '"""') {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line.startsWith('"""', j)) {
          j += 3;
          // TOML allows up to 2 extra quotes immediately before closing delimiter.
          let extra = 0;
          while (extra < 2 && j < line.length && line[j] === '"') {
            j++;
            extra++;
          }
          multilineQuote = null;
          continue;
        }
        j++;
      } else if (multilineQuote === "'''") {
        if (line.startsWith("'''", j)) {
          j += 3;
          let extra = 0;
          while (extra < 2 && j < line.length && line[j] === "'") {
            j++;
            extra++;
          }
          multilineQuote = null;
          continue;
        }
        j++;
      } else {
        const ch = line[j];
        if (ch === "#") {
          break;
        }
        if (line.startsWith('"""', j)) {
          multilineQuote = '"""';
          j += 3;
          continue;
        }
        if (line.startsWith("'''", j)) {
          multilineQuote = "'''";
          j += 3;
          continue;
        }
        if (ch === '"') {
          j++;
          while (j < line.length) {
            if (line[j] === "\\") {
              j += 2;
              continue;
            }
            if (line[j] === '"') {
              j++;
              break;
            }
            j++;
          }
          continue;
        }
        if (ch === "'") {
          j++;
          while (j < line.length && line[j] !== "'") {
            j++;
          }
          if (j < line.length) {
            j++;
          }
          continue;
        }
        j++;
      }
    }
  }

  return startsInMultiline;
}

function findNextTomlTableIndex(
  lines: string[],
  startsInMultiline: boolean[],
  fromIndex: number
): number {
  for (let i = fromIndex; i < lines.length; i++) {
    if (!startsInMultiline[i] && TOML_TABLE_HEADER_RE.test(lines[i])) {
      return i;
    }
  }
  return lines.length;
}

function upsertCodexTomlConfig(
  filePath: string,
  url: string
): { filePath: string; created: boolean } {
  const existed = fs.existsSync(filePath);
  const escapedUrl = escapeTomlBasicString(url);
  const urlLine = `url = "${escapedUrl}"`;

  if (!existed) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `[mcp_servers.mpyflow]\n${urlLine}\n`, "utf-8");
    return { filePath, created: true };
  }

  const raw = fs.readFileSync(filePath, "utf-8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";

  if (raw.trim().length === 0) {
    fs.writeFileSync(filePath, `[mcp_servers.mpyflow]${eol}${urlLine}${eol}`, "utf-8");
    return { filePath, created: false };
  }

  const lines = raw.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const startsInMultiline = getTomlMultilineStatePerLine(lines);
  let headerIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!startsInMultiline[i] && TOML_MPYFLOW_TABLE_RE.test(lines[i])) {
      headerIdx = i;
      break;
    }
  }

  if (headerIdx !== -1) {
    const endIdx = findNextTomlTableIndex(lines, startsInMultiline, headerIdx + 1);
    let urlIdx = -1;
    for (let i = headerIdx + 1; i < endIdx; i++) {
      if (!startsInMultiline[i] && TOML_URL_KEY_RE.test(lines[i])) {
        urlIdx = i;
        break;
      }
    }
    if (urlIdx !== -1) {
      lines[urlIdx] = urlLine;
    } else {
      lines.splice(headerIdx + 1, 0, urlLine);
    }
  } else {
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
      lines.pop();
    }
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push("[mcp_servers.mpyflow]", urlLine);
  }

  const hasTrailingNewline = raw.endsWith("\n") || raw.endsWith("\r");
  const output = lines.join(eol) + (hasTrailingNewline || headerIdx === -1 ? eol : "");
  fs.writeFileSync(filePath, output, "utf-8");
  return { filePath, created: false };
}

function removeCodexTomlEntry(filePath: string): { filePath: string; removed: boolean } {
  if (!fs.existsSync(filePath)) {
    return { filePath, removed: false };
  }
  const raw = fs.readFileSync(filePath, "utf-8");
  if (!raw.trim()) {
    return { filePath, removed: false };
  }

  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const startsInMultiline = getTomlMultilineStatePerLine(lines);
  const removedMask = new Array<boolean>(lines.length).fill(false);
  let foundAny = false;

  for (let i = 0; i < lines.length; i++) {
    if (
      !startsInMultiline[i] &&
      (TOML_MPYFLOW_TABLE_RE.test(lines[i]) || TOML_MPYFLOW_SUBTABLE_RE.test(lines[i]))
    ) {
      foundAny = true;
      const endIdx = findNextTomlTableIndex(lines, startsInMultiline, i + 1);
      for (let k = i; k < endIdx; k++) {
        removedMask[k] = true;
      }
      i = endIdx - 1;
    }
  }

  if (!foundAny) {
    return { filePath, removed: false };
  }

  const kept: string[] = [];
  let prevWasRemoved = false;
  for (let i = 0; i < lines.length; i++) {
    if (removedMask[i]) {
      prevWasRemoved = true;
      continue;
    }
    const line = lines[i];
    if (prevWasRemoved && line.trim() === "" && kept.length > 0 && kept[kept.length - 1].trim() === "") {
      continue;
    }
    prevWasRemoved = false;
    kept.push(line);
  }

  while (kept.length > 0 && kept[0].trim() === "") {
    kept.shift();
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
    kept.pop();
  }

  const output = kept.length > 0 ? kept.join(eol) + eol : "";
  fs.writeFileSync(filePath, output, "utf-8");
  return { filePath, removed: true };
}

export function upsertMcpConfigFile(
  filePath: string,
  target: McpIdeTarget,
  url: string
): { filePath: string; created: boolean } {
  if (target === "codex-global") {
    return upsertCodexTomlConfig(filePath, url);
  }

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
  if (target === "codex-global") {
    return removeCodexTomlEntry(filePath);
  }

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
