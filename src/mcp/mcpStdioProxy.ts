#!/usr/bin/env node
import * as fs from "node:fs";
import * as readline from "node:readline";

const DEFAULT_URL = "http://127.0.0.1:27182/mcp";

function resolveTargetUrl(argv: string[]): string {
  let cliUrl: string | undefined;
  let discoveryPath: string | undefined = process.env.MPYFLOW_MCP_DISCOVERY;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--url" && i + 1 < argv.length) {
      cliUrl = argv[++i];
    } else if (arg === "--discovery" && i + 1 < argv.length) {
      discoveryPath = argv[++i];
    }
  }

  if (cliUrl) {
    return cliUrl;
  }
  if (process.env.MPYFLOW_MCP_URL) {
    return process.env.MPYFLOW_MCP_URL;
  }
  if (discoveryPath && fs.existsSync(discoveryPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(discoveryPath, "utf-8")) as { url?: unknown };
      if (typeof data.url === "string" && data.url.startsWith("http")) {
        return data.url;
      }
    } catch (err) {
      process.stderr.write(
        `[mpyflow-mcp-stdio] Warning: failed to read discovery file '${discoveryPath}': ${
          err instanceof Error ? err.message : String(err)
        }\n`
      );
    }
  }
  return DEFAULT_URL;
}

function main(): void {
  const targetUrl = resolveTargetUrl(process.argv.slice(2));
  let sessionId: string | undefined;

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  let initPromise: Promise<void> | null = null;
  const inFlight = new Set<Promise<void>>();

  const forwardFrame = async (line: string, incomingId: string | number | null | undefined): Promise<void> => {
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      };
      if (sessionId) {
        headers["Mcp-Session-Id"] = sessionId;
      }

      const resp = await fetch(targetUrl, {
        method: "POST",
        headers,
        body: line,
      });

      const nextSession = resp.headers.get("mcp-session-id");
      if (nextSession) {
        sessionId = nextSession;
      }

      const text = (await resp.text()).trim();
      if (resp.status === 202 || !text) {
        return;
      }

      try {
        const compact = JSON.stringify(JSON.parse(text));
        process.stdout.write(compact + "\n");
      } catch {
        process.stdout.write(text + "\n");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[mpyflow-mcp-stdio] Request to ${targetUrl} failed: ${msg}\n`);
      if (incomingId !== undefined) {
        const errFrame = {
          jsonrpc: "2.0",
          id: incomingId,
          error: {
            code: -32000,
            message:
              `Cannot reach MPyFlow MCP server at ${targetUrl} (${msg}). ` +
              `Open VS Code / Cursor / Antigravity with the MPyFlow extension enabled and try again.`,
          },
        };
        process.stdout.write(JSON.stringify(errFrame) + "\n");
      }
    }
  };

  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) {
      return;
    }

    let incomingId: string | number | null | undefined;
    let method: string | undefined;
    try {
      const parsed = JSON.parse(line) as { id?: string | number | null; method?: unknown };
      incomingId = parsed?.id;
      method = typeof parsed?.method === "string" ? parsed.method : undefined;
    } catch {
      incomingId = null;
    }

    const task = (async () => {
      if (method === "initialize") {
        const prevInit = initPromise;
        const currentInit = (prevInit ?? Promise.resolve()).then(() =>
          forwardFrame(line, incomingId)
        );
        initPromise = currentInit;
        await currentInit;
      } else {
        if (initPromise) {
          await initPromise;
        }
        await forwardFrame(line, incomingId);
      }
    })();

    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  });

  rl.on("close", () => {
    void Promise.allSettled(Array.from(inFlight)).finally(() => process.exit(0));
  });
}

main();
