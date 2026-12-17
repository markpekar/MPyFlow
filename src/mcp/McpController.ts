import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { MpremoteBridge } from "../bridge/MpremoteBridge";
import { ConnectionController } from "../connection/ConnectionController";
import { EnvController } from "../env/EnvController";
import { ExecutionController } from "../execution/ExecutionController";
import { BoardCacheManager } from "../fs/BoardCacheManager";
import { PlotterPanel } from "../plotter/PlotterPanel";
import { ReplTerminal } from "../terminal/ReplTerminal";
import { ExtensionLogger } from "../utils/ExtensionLogger";
import { ExplorerTreeProvider } from "../views/ExplorerTreeProvider";
import {
  buildClaudeCliCommand,
  buildCodexCliCommand,
  buildStdioSnippet,
  McpIdeTarget,
  removeMcpConfigEntry,
  resolveMcpConfigPath,
  upsertMcpConfigFile,
} from "./McpConfigWriter";
import { McpHttpServer } from "./McpHttpServer";
import { McpToolRegistry } from "./McpTools";
import { ReplOutputBuffer } from "./ReplOutputBuffer";

const DEFAULT_MCP_PORT = 27182;

interface VscodeMcpShim {
  lm?: {
    registerMcpServerDefinitionProvider?: (
      id: string,
      provider: {
        onDidChangeMcpServerDefinitions?: vscode.Event<void>;
        provideMcpServerDefinitions: () => unknown[] | Promise<unknown[]>;
        resolveMcpServerDefinition?: (server: unknown) => unknown;
      }
    ) => vscode.Disposable;
  };
  McpHttpServerDefinition?: new (label: string, uri: vscode.Uri) => unknown;
  cursor?: {
    mcp?: {
      registerServer?: (opts: { name: string; server: { url: string } }) => void;
      unregisterServer?: (name: string) => void;
    };
  };
}

export interface McpControllerDeps {
  context: vscode.ExtensionContext;
  bridge: MpremoteBridge;
  logger: ExtensionLogger;
  execution: ExecutionController;
  connection: ConnectionController;
  explorerProvider: ExplorerTreeProvider;
  boardCache: BoardCacheManager;
  envController: EnvController;
  plotter: PlotterPanel;
}

/**
 * Integrates the embedded MCP Streamable HTTP server into MPyFlow's extension lifecycle,
 * VS Code / Cursor auto-registration APIs, and interactive IDE configuration commands.
 */
export class McpController implements vscode.Disposable {
  private readonly replBuffer = new ReplOutputBuffer();
  private readonly detachBuffer: () => void;
  private readonly tools: McpToolRegistry;
  private server: McpHttpServer | null = null;
  private readonly didChangeEmitter = new vscode.EventEmitter<void>();
  private readonly providerDisposables: vscode.Disposable[] = [];
  private cursorRegistered = false;
  private activeRunTerm: ReplTerminal | undefined;
  private activeRunStreamed = false;
  private disposed = false;

  constructor(private readonly deps: McpControllerDeps) {
    this.detachBuffer = this.replBuffer.attach(deps.bridge);

    this.tools = new McpToolRegistry({
      bridge: deps.bridge,
      replBuffer: this.replBuffer,
      getWorkspaceRoots: () =>
        (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      isScriptRunning: () => deps.execution.isLocalRunning,
      stopRunningScript: () => deps.execution.stopLocalRunningTaskIfAny(),
      getDefaultBaudrate: () =>
        vscode.workspace.getConfiguration("espMpremote").get<number>("baudrate", 115200),
      getDefaultSoftReset: () =>
        vscode.workspace.getConfiguration("espMpremote").get<boolean>("softResetBeforeRun", true),
      getIncludeMockDevice: () =>
        vscode.workspace.getConfiguration("espMpremote").get<boolean>("enableMockDevice", false),
      onRunStart: (label, port) => {
        const term = deps.execution.ensureReplTerminal(true);
        this.activeRunTerm = term;
        this.activeRunStreamed = false;
        term.writeBanner(`--- Running ${label} (MCP) on ${port} ---`);
        term.setExecRunning(true);
        deps.execution.setScriptRunning(true, null);
        deps.plotter.notifyRunStarted();
        deps.logger.log(`[mcp] --- Running ${label} on ${port} ---`);
      },
      onRunOutput: (chunk) => {
        this.activeRunStreamed = true;
        this.activeRunTerm?.writeOutput(chunk);
        deps.logger.append(chunk);
      },
      onRunEnd: (summary) => {
        const term = this.activeRunTerm;
        if (term) {
          if (summary.stdout && !this.activeRunStreamed) {
            term.writeOutput(summary.stdout);
            deps.logger.append(summary.stdout);
          }
          if (summary.stderr) {
            term.writeError(summary.stderr);
            deps.logger.log(`[mcp stderr]\n${summary.stderr}`);
          }
          if (summary.interrupted) {
            term.writeOutput(`\n\x1b[33m--- Stopped (MCP, ${summary.elapsedMs} ms) ---\x1b[0m\n`);
          } else {
            term.writeDim(`--- Done (MCP) in ${summary.elapsedMs} ms ---`);
          }
          if (deps.bridge.currentPort && !summary.stillRunning) {
            term.writeOutput(">>> ");
          }
          term.setExecRunning(false);
        }
        deps.execution.setScriptRunning(false);
        this.activeRunTerm = undefined;
        this.activeRunStreamed = false;
      },
      onConnected: async (info) => {
        deps.connection.setDeviceInfo(info);
        deps.boardCache.clearPortCache();
        await deps.envController.syncStubsForConnectedPlatform(info.platform);
        await deps.connection.refreshDeviceStats();
        deps.explorerProvider.refreshViewOnly();
      },
      onDisconnected: () => {
        deps.connection.updateStatusBar();
        deps.explorerProvider.refreshViewOnly();
      },
      onBoardMutated: () => {
        deps.explorerProvider.refreshBoardFiles();
        if (!deps.execution.isRunning && !this.tools.isExecRunning) {
          void deps.connection.refreshDeviceStats();
        }
      },
      onBoardPathRemoved: (remotePath) => {
        deps.boardCache.removeCachedPath(remotePath);
      },
      onMountChanged: () => {
        deps.connection.syncMountContext();
        deps.connection.updateStatusBar();
        deps.explorerProvider.refreshViewOnly();
      },
      log: (msg) => deps.logger.log(msg),
    });

    try {
      this.registerNativeProviders();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      deps.logger.log(`[mcp] Native provider setup skipped: ${msg}`);
    }

    try {
      if (typeof vscode.workspace.onDidChangeConfiguration === "function") {
        this.providerDisposables.push(
          vscode.workspace.onDidChangeConfiguration((e) => {
            if (
              e.affectsConfiguration("espMpremote.mcp.enabled") ||
              e.affectsConfiguration("espMpremote.mcp.port")
            ) {
              void this.restartFromConfig();
            }
          })
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      deps.logger.log(`[mcp] Config listener setup skipped: ${msg}`);
    }
  }

  public getEndpointUrl(): string | null {
    return this.server?.url ?? null;
  }

  public isMcpScriptRunning(): boolean {
    return this.tools.isExecRunning;
  }

  public async stopMcpScript(): Promise<void> {
    await this.tools.stopMcpExec();
  }

  public async startIfEnabled(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const cfg = vscode.workspace.getConfiguration("espMpremote");
    const enabled = cfg.get<boolean>("mcp.enabled", true);
    if (!enabled) {
      await this.stopServer();
      return;
    }
    await this.startServer();
  }

  private async restartFromConfig(): Promise<void> {
    await this.stopServer();
    await this.startIfEnabled();
  }

  private getConfiguredPort(): number {
    const rawPort = vscode.workspace
      .getConfiguration("espMpremote")
      .get<number>("mcp.port", DEFAULT_MCP_PORT);
    if (typeof rawPort === "number" && Number.isFinite(rawPort) && rawPort >= 0 && rawPort <= 65535) {
      return Math.floor(rawPort);
    }
    return DEFAULT_MCP_PORT;
  }

  private getExtensionVersion(): string {
    const pkg = this.deps.context.extension?.packageJSON as { version?: unknown } | undefined;
    return typeof pkg?.version === "string" ? pkg.version : "0.4.0";
  }

  private async startServer(): Promise<string | null> {
    if (this.server?.isRunning) {
      return this.server.url;
    }

    const storagePath = this.deps.context.globalStorageUri?.fsPath;
    const discoveryFilePath = storagePath ? path.join(storagePath, "mcp-server.json") : undefined;

    const srv = new McpHttpServer({
      port: this.getConfiguredPort(),
      fallbackToRandomPort: true,
      serverVersion: this.getExtensionVersion(),
      tools: this.tools,
      discoveryFilePath,
      getWorkspaceRoots: () =>
        (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      log: (msg) => this.deps.logger.log(msg),
    });

    try {
      const started = await srv.start();
      this.server = srv;
      this.syncCursorRegistration(started.url);
      this.didChangeEmitter.fire();
      return started.url;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.logger.log(`[mcp] Failed to start embedded MCP server: ${msg}`);
      return null;
    }
  }

  private async stopServer(): Promise<void> {
    const srv = this.server;
    this.server = null;
    if (this.cursorRegistered) {
      this.unregisterCursorServer();
    }
    if (srv) {
      await srv.stop();
      this.didChangeEmitter.fire();
    }
  }

  private registerNativeProviders(): void {
    try {
      const vscodeAny = vscode as unknown as VscodeMcpShim;
      const lm = vscodeAny.lm;
      const McpHttpDef = vscodeAny.McpHttpServerDefinition;

      if (
        lm &&
        typeof lm.registerMcpServerDefinitionProvider === "function" &&
        typeof McpHttpDef === "function"
      ) {
        const reg = lm.registerMcpServerDefinitionProvider("mpyflow.mcpServer", {
          onDidChangeMcpServerDefinitions: this.didChangeEmitter.event,
          provideMcpServerDefinitions: () => {
            try {
              const url = this.server?.url;
              if (!url) {
                return [];
              }
              return [new McpHttpDef("MPyFlow (MicroPython Board)", vscode.Uri.parse(url))];
            } catch {
              return [];
            }
          },
          resolveMcpServerDefinition: (server) => server,
        });
        this.providerDisposables.push(reg);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.logger.log(`[mcp] VS Code MCP provider registration skipped: ${msg}`);
    }
  }

  private syncCursorRegistration(url: string): void {
    try {
      const vscodeAny = vscode as unknown as VscodeMcpShim;
      const cursorMcp = vscodeAny.cursor?.mcp;
      if (!cursorMcp || typeof cursorMcp.registerServer !== "function") {
        return;
      }
      cursorMcp.registerServer({
        name: "mpyflow",
        server: { url },
      });
      this.cursorRegistered = true;
      this.deps.logger.log(`[mcp] Auto-registered 'mpyflow' MCP server with Cursor (${url})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.logger.log(`[mcp] Cursor MCP auto-registration skipped: ${msg}`);
    }
  }

  private unregisterCursorServer(): void {
    this.cursorRegistered = false;
    try {
      const vscodeAny = vscode as unknown as VscodeMcpShim;
      const cursorMcp = vscodeAny.cursor?.mcp;
      if (!cursorMcp || typeof cursorMcp.unregisterServer !== "function") {
        return;
      }
      cursorMcp.unregisterServer("mpyflow");
    } catch {
      // ignore cleanup errors
    }
  }

  public registerCommands(): vscode.Disposable[] {
    return [
      vscode.commands.registerCommand("espMpremote.configureMcp", async () => {
        await this.runConfigureMcpCommand();
      }),
      vscode.commands.registerCommand("espMpremote.showMcpStatus", async () => {
        await this.runShowMcpStatusCommand();
      }),
    ];
  }

  private async ensureUrlForConfig(): Promise<string | null> {
    let url = this.server?.url ?? null;
    if (url) {
      return url;
    }
    const cfg = vscode.workspace.getConfiguration("espMpremote");
    if (!cfg.get<boolean>("mcp.enabled", true)) {
      const answer = await vscode.window.showInformationMessage(
        "MPyFlow's embedded MCP server is currently disabled. Enable and start it now?",
        "Enable & Start"
      );
      if (answer !== "Enable & Start") {
        return null;
      }
      await cfg.update("mcp.enabled", true, vscode.ConfigurationTarget.Global);
    }
    url = await this.startServer();
    if (!url) {
      vscode.window.showErrorMessage("Failed to start MPyFlow MCP server.");
    }
    return url;
  }

  private async runConfigureMcpCommand(): Promise<void> {
    const url = await this.ensureUrlForConfig();
    if (!url) {
      return;
    }

    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    type PickAction = vscode.QuickPickItem &
      (
        | { actionKind: "file"; target: McpIdeTarget }
        | { actionKind: "copy-claude-cli" }
        | { actionKind: "copy-codex-cli" }
        | { actionKind: "copy-url" }
        | { actionKind: "copy-stdio" }
        | { actionKind: "remove" }
      );

    const items: PickAction[] = [];
    if (wsRoot) {
      items.push({
        actionKind: "file",
        target: "claude-workspace",
        label: "$(sparkle) Claude Code — This Workspace",
        description: ".mcp.json",
      });
    }
    items.push(
      {
        actionKind: "file",
        target: "codex-global",
        label: "$(sparkle) OpenAI Codex — Global",
        description: "~/.codex/config.toml",
      },
      {
        actionKind: "copy-claude-cli",
        label: "$(terminal) Claude Code — Copy CLI Command",
        description: buildClaudeCliCommand(url),
      },
      {
        actionKind: "copy-codex-cli",
        label: "$(terminal) OpenAI Codex — Copy CLI Command",
        description: buildCodexCliCommand(url),
      }
    );
    if (wsRoot) {
      items.push({
        actionKind: "file",
        target: "vscode-workspace",
        label: "$(plug) VS Code Copilot — This Workspace",
        description: ".vscode/mcp.json",
      });
    }
    items.push({
      actionKind: "file",
      target: "antigravity-global",
      label: "$(sparkle) Antigravity — Global",
      description: "~/.gemini/config/mcp_config.json",
    });
    if (wsRoot) {
      items.push({
        actionKind: "file",
        target: "cursor-workspace",
        label: "$(plug) Cursor — This Workspace",
        description: ".cursor/mcp.json",
      });
    }
    items.push(
      {
        actionKind: "file",
        target: "cursor-global",
        label: "$(plug) Cursor — Global",
        description: "~/.cursor/mcp.json",
      },
      {
        actionKind: "file",
        target: "windsurf-global",
        label: "$(plug) Windsurf — Global",
        description: "~/.codeium/windsurf/mcp_config.json",
      },
      {
        actionKind: "copy-url",
        label: "$(copy) Copy Streamable HTTP URL",
        description: url,
      },
      {
        actionKind: "copy-stdio",
        label: "$(terminal) Copy Stdio Proxy Config JSON",
        description: "For stdio-only MCP clients",
      },
      {
        actionKind: "remove",
        label: "$(trash) Remove MPyFlow from Agent MCP Config...",
        description: "Remove only the 'mpyflow' entry from a config file",
      }
    );

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: `Configure MPyFlow MCP Server (${url})`,
    });
    if (!picked) {
      return;
    }

    if (picked.actionKind === "copy-claude-cli") {
      const cmd = buildClaudeCliCommand(url);
      await vscode.env.clipboard.writeText(cmd);
      vscode.window.showInformationMessage(
        `Copied Claude Code MCP command: ${cmd}. Run it in your terminal, then restart Claude Code (or open a new session) while VS Code is open.`
      );
      return;
    }

    if (picked.actionKind === "copy-codex-cli") {
      const cmd = buildCodexCliCommand(url);
      await vscode.env.clipboard.writeText(cmd);
      vscode.window.showInformationMessage(
        `Copied OpenAI Codex MCP command: ${cmd}. Run it in your terminal, then restart Codex (or open a new session) while VS Code is open.`
      );
      return;
    }

    if (picked.actionKind === "copy-url") {
      await vscode.env.clipboard.writeText(url);
      vscode.window.showInformationMessage(`Copied MPyFlow MCP URL: ${url}`);
      return;
    }

    if (picked.actionKind === "copy-stdio") {
      const proxyPath = path.join(this.deps.context.extensionPath, "dist", "mcp", "mcpStdioProxy.js");
      const snippet = buildStdioSnippet(process.execPath, proxyPath, url);
      await vscode.env.clipboard.writeText(snippet);
      vscode.window.showInformationMessage("Copied MPyFlow MCP stdio proxy config JSON to clipboard.");
      return;
    }

    if (picked.actionKind === "remove") {
      await this.runRemoveMcpConfigFlow(wsRoot);
      return;
    }

    try {
      const configPath = resolveMcpConfigPath(picked.target, { workspaceRoot: wsRoot });
      upsertMcpConfigFile(configPath, picked.target, url);
      this.deps.logger.log(`[mcp] Wrote MCP config for ${picked.target} -> ${configPath}`);

      const configuredPort = this.getConfiguredPort();
      const activePort = this.server?.port ?? null;
      if (configuredPort !== 0 && activePort !== null && activePort !== configuredPort) {
        vscode.window.showWarningMessage(
          `Configured MPyFlow MCP in ${configPath} using temporary fallback port ${activePort} because port ${configuredPort} was busy in another window. Re-run in your primary window or set a dedicated 'espMpremote.mcp.port'.`
        );
      } else {
        const restartHint =
          picked.target === "codex-global"
            ? "Restart Codex (or open a new session) while VS Code is open to load the MPyFlow MCP tools."
            : picked.target === "claude-workspace"
              ? "Restart Claude Code (or open a new session) while VS Code is open to load the MPyFlow MCP tools."
              : "Reload or restart your AI agent if the MPyFlow tools do not appear automatically.";
        vscode.window.showInformationMessage(`Configured MPyFlow MCP in ${configPath}. ${restartHint}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Failed to write MCP config: ${msg}`);
    }
  }

  private async runRemoveMcpConfigFlow(wsRoot?: string): Promise<void> {
    type RemoveItem = vscode.QuickPickItem & { target: McpIdeTarget; filePath: string };
    const candidates: Array<{ target: McpIdeTarget; label: string; shortPath: string }> = [];
    if (wsRoot) {
      candidates.push({
        target: "claude-workspace",
        label: "Claude Code — This Workspace",
        shortPath: ".mcp.json",
      });
    }
    candidates.push({
      target: "codex-global",
      label: "OpenAI Codex — Global",
      shortPath: "~/.codex/config.toml",
    });
    if (wsRoot) {
      candidates.push({
        target: "vscode-workspace",
        label: "VS Code Copilot — This Workspace",
        shortPath: ".vscode/mcp.json",
      });
    }
    candidates.push({
      target: "antigravity-global",
      label: "Antigravity — Global",
      shortPath: "~/.gemini/config/mcp_config.json",
    });
    if (wsRoot) {
      candidates.push({
        target: "cursor-workspace",
        label: "Cursor — This Workspace",
        shortPath: ".cursor/mcp.json",
      });
    }
    candidates.push(
      {
        target: "cursor-global",
        label: "Cursor — Global",
        shortPath: "~/.cursor/mcp.json",
      },
      {
        target: "windsurf-global",
        label: "Windsurf — Global",
        shortPath: "~/.codeium/windsurf/mcp_config.json",
      }
    );

    const items: RemoveItem[] = candidates.map((c) => {
      const filePath = resolveMcpConfigPath(c.target, { workspaceRoot: wsRoot });
      const exists = fs.existsSync(filePath);
      return {
        target: c.target,
        filePath,
        label: `$(trash) ${c.label}`,
        description: exists ? `${c.shortPath} (exists)` : `${c.shortPath} (not found)`,
      };
    });

    const chosen = await vscode.window.showQuickPick(items, {
      placeHolder: "Select AI agent config file to remove the 'mpyflow' MCP entry from",
    });
    if (!chosen) {
      return;
    }

    try {
      const res = removeMcpConfigEntry(chosen.filePath, chosen.target);
      if (res.removed) {
        this.deps.logger.log(`[mcp] Removed 'mpyflow' entry from ${chosen.filePath}`);
        vscode.window.showInformationMessage(`Removed 'mpyflow' from ${chosen.filePath}`);
      } else {
        vscode.window.showInformationMessage(`'mpyflow' was not configured in ${chosen.filePath}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Failed to remove MCP config entry: ${msg}`);
    }
  }

  private async runShowMcpStatusCommand(): Promise<void> {
    const url = this.server?.url;
    if (!url) {
      const choice = await vscode.window.showInformationMessage(
        "MPyFlow MCP server is not running.",
        "Configure AI Agent..."
      );
      if (choice === "Configure AI Agent...") {
        await this.runConfigureMcpCommand();
      }
      return;
    }

    const choice = await vscode.window.showInformationMessage(
      `MPyFlow MCP Server is listening at ${url}`,
      "Configure AI Agent...",
      "Copy URL"
    );
    if (choice === "Configure AI Agent...") {
      await this.runConfigureMcpCommand();
    } else if (choice === "Copy URL") {
      await vscode.env.clipboard.writeText(url);
      vscode.window.showInformationMessage(`Copied MPyFlow MCP URL: ${url}`);
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.detachBuffer();
    for (const d of this.providerDisposables) {
      d.dispose();
    }
    this.providerDisposables.length = 0;
    void this.stopServer();
    this.didChangeEmitter.dispose?.();
  }
}
