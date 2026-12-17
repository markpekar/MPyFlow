import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { McpToolRegistry } from "./McpTools";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_MCP_SESSIONS = 100;
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const LOCAL_ORIGIN_RE =
  /^(https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?|vscode-webview:\/\/.+)$/i;

export function isAllowedLocalHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) {
    return false;
  }
  return LOCAL_HOST_RE.test(hostHeader.trim());
}

export function isAllowedLocalOriginHeader(originHeader: string | undefined): boolean {
  if (!originHeader) {
    return true;
  }
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return false;
  }
  return LOCAL_ORIGIN_RE.test(trimmed);
}

export interface McpHttpServerOptions {
  port: number;
  fallbackToRandomPort?: boolean;
  serverVersion: string;
  tools: McpToolRegistry;
  discoveryFilePath?: string;
  getWorkspaceRoots?: () => string[];
  log?: (msg: string) => void;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds 4 MB limit");
    this.name = "PayloadTooLargeError";
  }
}

/**
 * Embedded Streamable HTTP MCP server bound strictly to 127.0.0.1.
 */
export class McpHttpServer {
  private server: http.Server | null = null;
  private boundPort: number | null = null;
  private readonly sessions = new Set<string>();
  private readonly sessionProtocols = new Map<string, string>();

  constructor(private readonly options: McpHttpServerOptions) {}

  public get port(): number | null {
    return this.boundPort;
  }

  public get url(): string | null {
    return this.boundPort !== null ? `http://127.0.0.1:${this.boundPort}/mcp` : null;
  }

  public get isRunning(): boolean {
    return this.server !== null && this.boundPort !== null;
  }

  public async start(): Promise<{ port: number; url: string }> {
    if (this.server && this.boundPort !== null) {
      return { port: this.boundPort, url: `http://127.0.0.1:${this.boundPort}/mcp` };
    }

    const fallback = this.options.fallbackToRandomPort !== false;
    try {
      return await this.listenOnPort(this.options.port);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (fallback && this.options.port !== 0 && code === "EADDRINUSE") {
        this.options.log?.(
          `[mcp] Port ${this.options.port} is already in use; falling back to an ephemeral port`
        );
        return await this.listenOnPort(0);
      }
      throw err;
    }
  }

  private listenOnPort(port: number): Promise<{ port: number; url: string }> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });

      const onError = (err: Error): void => {
        srv.removeListener("listening", onListening);
        try {
          srv.close();
        } catch {
          // ignore
        }
        reject(err);
      };

      const onListening = (): void => {
        srv.removeListener("error", onError);
        const addr = srv.address();
        if (!addr || typeof addr === "string") {
          srv.close();
          reject(new Error("Failed to resolve bound TCP port for MCP HTTP server"));
          return;
        }
        this.server = srv;
        this.boundPort = addr.port;
        const url = `http://127.0.0.1:${addr.port}/mcp`;
        this.writeDiscoveryFile(addr.port, url);
        this.options.log?.(`[mcp] Streamable HTTP server listening at ${url}`);
        resolve({ port: addr.port, url });
      };

      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(port, "127.0.0.1");
    });
  }

  public async stop(): Promise<void> {
    this.removeDiscoveryFile();
    this.sessions.clear();
    this.sessionProtocols.clear();

    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    if (!srv) {
      return;
    }

    await new Promise<void>((resolve) => {
      const closeWithForce = srv as http.Server & { closeAllConnections?: () => void };
      closeWithForce.closeAllConnections?.();
      srv.close(() => resolve());
      closeWithForce.closeAllConnections?.();
    });
    this.options.log?.("[mcp] Streamable HTTP server stopped");
  }

  private writeDiscoveryFile(port: number, url: string): void {
    const filePath = this.options.discoveryFilePath;
    if (!filePath) {
      return;
    }
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const payload = {
        pid: process.pid,
        port,
        url,
        version: this.options.serverVersion,
        workspaceRoots: this.options.getWorkspaceRoots?.() ?? [],
        startedAt: new Date().toISOString(),
      };
      fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + "\n", "utf-8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.options.log?.(`[mcp] Failed to write discovery file: ${msg}`);
    }
  }

  private removeDiscoveryFile(): void {
    const filePath = this.options.discoveryFilePath;
    if (!filePath || !fs.existsSync(filePath)) {
      return;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as { pid?: unknown };
      if (raw.pid === undefined || raw.pid === process.pid) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // ignore cleanup failures
    }
  }

  private applyCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (origin && isAllowedLocalOriginHeader(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version"
    );
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, MCP-Protocol-Version");
  }

  private sendJson(
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {}
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    });
    res.end(body);
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;

    if (!isAllowedLocalHostHeader(hostHeader) || !isAllowedLocalOriginHeader(originHeader)) {
      this.sendJson(res, 403, { error: "Forbidden: only local requests are permitted." });
      return;
    }

    this.applyCorsHeaders(req, res);

    const reqUrl = new URL(req.url || "/", `http://${hostHeader || "127.0.0.1"}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || "GET").toUpperCase();

    if (method === "OPTIONS" && (pathname === "/mcp" || pathname === "/")) {
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/health") {
      this.sendJson(res, 200, {
        ok: true,
        name: "mpyflow",
        version: this.options.serverVersion,
        port: this.boundPort,
        mcpUrl: this.url,
      });
      return;
    }

    if (pathname !== "/mcp" && pathname !== "/") {
      this.sendJson(res, 404, { error: `Not found: ${pathname}` });
      return;
    }

    if (method === "GET") {
      res.writeHead(405, {
        Allow: "POST, DELETE, OPTIONS",
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify({ error: "Method Not Allowed. Use POST /mcp for MCP JSON-RPC." }));
      return;
    }

    if (method === "DELETE") {
      const sid = this.getHeaderString(req, "mcp-session-id");
      if (sid) {
        this.sessions.delete(sid);
        this.sessionProtocols.delete(sid);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE, OPTIONS" });
      res.end();
      return;
    }

    const contentType = (this.getHeaderString(req, "content-type") || "").toLowerCase();
    const mimeType = contentType.split(";")[0].trim();
    if (mimeType !== "application/json") {
      this.sendJson(res, 415, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Unsupported Media Type: Content-Type must be application/json.",
        },
      });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await this.readRequestBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        this.sendJson(res, 413, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: err.message },
        });
        return;
      }
      this.sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Failed to read request body" },
      });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      this.sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      });
      return;
    }

    const isBatch = Array.isArray(parsed);
    const messages: unknown[] = isBatch ? (parsed as unknown[]) : [parsed];
    if (messages.length === 0) {
      this.sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: empty JSON-RPC batch" },
      });
      return;
    }

    const incomingSessionId = this.getHeaderString(req, "mcp-session-id");
    let createdSessionId: string | undefined;
    let negotiatedProtocol =
      (incomingSessionId ? this.sessionProtocols.get(incomingSessionId) : undefined) ||
      this.getHeaderString(req, "mcp-protocol-version") ||
      DEFAULT_PROTOCOL_VERSION;

    const responses: JsonRpcResponse[] = [];

    for (const item of messages) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        responses.push({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        });
        continue;
      }

      const rpc = item as JsonRpcRequest;
      const hasId = rpc.id !== undefined;
      const rpcMethod = typeof rpc.method === "string" ? rpc.method : "";

      if (!rpcMethod) {
        if (hasId) {
          responses.push({
            jsonrpc: "2.0",
            id: (rpc.id ?? null) as string | number | null,
            error: { code: -32600, message: "Invalid Request: missing 'method'" },
          });
        }
        continue;
      }

      // Notifications have no id and produce no JSON-RPC response object
      if (!hasId) {
        continue;
      }

      const id = rpc.id as string | number | null;
      const params =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : {};

      const outcome = await this.dispatchRpc(rpcMethod, params);
      if (outcome.sessionId) {
        createdSessionId = outcome.sessionId;
      }
      if (outcome.protocolVersion) {
        negotiatedProtocol = outcome.protocolVersion;
      }

      if (outcome.error) {
        responses.push({ jsonrpc: "2.0", id, error: outcome.error });
      } else {
        responses.push({ jsonrpc: "2.0", id, result: outcome.result });
      }
    }

    if (responses.length === 0) {
      res.writeHead(202, {
        "MCP-Protocol-Version": negotiatedProtocol,
        ...(createdSessionId ? { "Mcp-Session-Id": createdSessionId } : {}),
      });
      res.end();
      return;
    }

    const extraHeaders: Record<string, string> = {
      "MCP-Protocol-Version": negotiatedProtocol,
    };
    const effectiveSessionId = createdSessionId ?? incomingSessionId;
    if (effectiveSessionId && this.sessions.has(effectiveSessionId)) {
      extraHeaders["Mcp-Session-Id"] = effectiveSessionId;
    }

    this.sendJson(res, 200, isBatch ? responses : responses[0], extraHeaders);
  }

  private async dispatchRpc(
    method: string,
    params: Record<string, unknown>
  ): Promise<{
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
    sessionId?: string;
    protocolVersion?: string;
  }> {
    switch (method) {
      case "initialize": {
        const requested =
          typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
          requested
        )
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
        const sessionId = crypto.randomUUID();
        if (this.sessions.size >= MAX_MCP_SESSIONS) {
          const oldest = this.sessions.values().next().value;
          if (oldest) {
            this.sessions.delete(oldest);
            this.sessionProtocols.delete(oldest);
          }
        }
        this.sessions.add(sessionId);
        this.sessionProtocols.set(sessionId, protocolVersion);
        return {
          sessionId,
          protocolVersion,
          result: {
            protocolVersion,
            capabilities: {
              tools: {
                listChanged: false,
              },
            },
            serverInfo: {
              name: "mpyflow",
              version: this.options.serverVersion,
            },
            instructions:
              "MPyFlow MicroPython hardware bridge. ALWAYS use these mpy_* MCP tools for all MicroPython board operations — NEVER run mpremote, ampy, rshell, or pyserial in shell because MPyFlow holds the shared persistent serial connection (shell commands will fail with COM-port locked / PermissionError). Workflow: call mpy_status first, mpy_mount_workspace to live-mount local multi-file imports onto /remote without flashing, mpy_run_code to execute code/files and inspect stdout/tracebacks (output mirrors live to the user's REPL and Serial Plotter), mpy_mip_install on ImportError for missing libraries, and mpy_read_repl for live background output.",
          },
        };
      }

      case "ping":
        return { result: {} };

      case "tools/list":
        return { result: { tools: this.options.tools.listTools() } };

      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        if (!name) {
          return {
            error: { code: -32602, message: "Invalid params: 'name' must be a non-empty string" },
          };
        }
        const rawArgs =
          params.arguments &&
          typeof params.arguments === "object" &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        const toolRes = await this.options.tools.callTool(name, rawArgs);
        return { result: toolRes };
      }

      default:
        return {
          error: { code: -32601, message: `Method not found: ${method}` },
        };
    }
  }

  private getHeaderString(req: http.IncomingMessage, name: string): string | undefined {
    const val = req.headers[name];
    if (typeof val === "string") {
      return val.trim();
    }
    if (Array.isArray(val) && val.length > 0) {
      return val[0].trim();
    }
    return undefined;
  }

  private readRequestBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let rejected = false;

      req.on("data", (chunk: Buffer) => {
        if (rejected) {
          return;
        }
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          rejected = true;
          reject(new PayloadTooLargeError());
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", () => {
        if (!rejected) {
          resolve(Buffer.concat(chunks).toString("utf-8"));
        }
      });

      req.on("error", (err) => {
        if (!rejected) {
          rejected = true;
          reject(err);
        }
      });
    });
  }
}
