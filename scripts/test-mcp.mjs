import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const { MpremoteBridge } = require(path.join(rootDir, "dist", "bridge", "MpremoteBridge.js"));
const { ReplOutputBuffer, stripAnsi } = require(
  path.join(rootDir, "dist", "mcp", "ReplOutputBuffer.js")
);
const { McpToolRegistry, MAX_MCP_OUTPUT_CHARS } = require(
  path.join(rootDir, "dist", "mcp", "McpTools.js")
);
const { McpHttpServer } = require(path.join(rootDir, "dist", "mcp", "McpHttpServer.js"));
const { resolveMcpConfigPath, upsertMcpConfigFile, removeMcpConfigEntry, buildStdioSnippet } =
  require(path.join(rootDir, "dist", "mcp", "McpConfigWriter.js"));

function rawHttpRequest(port, method, reqPath, headers = {}, body = "") {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
      }
    );
    req.on("error", reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

async function rpcPost(url, payload, sessionId) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId;
  }
  const resp = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  return {
    status: resp.status,
    headers: resp.headers,
    json: text ? JSON.parse(text) : null,
  };
}

function parseToolJson(rpcResp) {
  assert.ok(!rpcResp.error, `Unexpected JSON-RPC error: ${JSON.stringify(rpcResp.error)}`);
  const content = rpcResp.result?.content;
  assert.ok(Array.isArray(content) && content.length > 0, "Tool result must have content[]");
  return {
    isError: Boolean(rpcResp.result?.isError),
    data: JSON.parse(content[0].text),
  };
}

async function main() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "mpyflow-mcp-ws-"));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "mpyflow-mcp-home-"));
  const outsideFile = path.join(os.tmpdir(), `mpyflow-outside-${Date.now()}.py`);
  fs.writeFileSync(outsideFile, "print('SHOULD_NOT_RUN')\n", "utf-8");

  const defaultPy = process.platform === "win32" ? "python" : "python3";
  const bridgePath = path.join(rootDir, "python", "bridge.py");
  const bridge = new MpremoteBridge(defaultPy, bridgePath);
  const replBuffer = new ReplOutputBuffer();
  const detachBuffer = replBuffer.attach(bridge);

  const discoveryFilePath = path.join(tmpWs, ".mpyflow-discovery.json");
  let stopCalls = 0;

  const registry = new McpToolRegistry({
    bridge,
    replBuffer,
    getWorkspaceRoots: () => [tmpWs],
    isScriptRunning: () => false,
    stopRunningScript: async () => {
      stopCalls++;
    },
    getDefaultBaudrate: () => 115200,
    getDefaultSoftReset: () => true,
    getIncludeMockDevice: () => true,
  });

  const server = new McpHttpServer({
    port: 0,
    serverVersion: "0.2.0-test",
    tools: registry,
    discoveryFilePath,
    getWorkspaceRoots: () => [tmpWs],
  });

  try {
    bridge.start();
    const { port, url } = await server.start();
    console.log(`[1] MCP server started at ${url}`);
    assert.ok(fs.existsSync(discoveryFilePath), "Discovery file must exist while running");

    // 1. Security & HTTP surface checks
    const badHost = await rawHttpRequest(port, "GET", "/health", { Host: "evil.example:27182" });
    assert.equal(badHost.status, 403, "Non-localhost Host header must be rejected with 403");

    const badOrigin = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(badOrigin.status, 403, "External Origin header must be rejected with 403");

    const healthResp = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthResp.status, 200);
    const healthJson = await healthResp.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.mcpUrl, url);

    const getMcpResp = await fetch(url, { method: "GET" });
    assert.equal(getMcpResp.status, 405);
    console.log("[2] HTTP security (Host/Origin 403, /health 200, GET /mcp 405) OK");

    // 2. MCP lifecycle: initialize -> notifications/initialized -> ping -> tools/list
    const initResp = await rpcPost(url, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    assert.equal(initResp.status, 200);
    const sessionId = initResp.headers.get("mcp-session-id");
    assert.ok(sessionId, "initialize must return Mcp-Session-Id header");
    assert.equal(initResp.json.result.protocolVersion, "2025-03-26");
    assert.ok(initResp.json.result.capabilities?.tools);

    const notifResp = await rpcPost(
      url,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      sessionId
    );
    assert.equal(notifResp.status, 202);

    const pingResp = await rpcPost(url, { jsonrpc: "2.0", id: 2, method: "ping" }, sessionId);
    assert.deepEqual(pingResp.json.result, {});

    const listResp = await rpcPost(url, { jsonrpc: "2.0", id: 3, method: "tools/list" }, sessionId);
    const toolNames = listResp.json.result.tools.map((t) => t.name);
    for (const expected of [
      "mpy_status",
      "mpy_list_ports",
      "mpy_connect",
      "mpy_disconnect",
      "mpy_run_code",
      "mpy_read_repl",
      "mpy_interrupt",
      "mpy_reset",
      "mpy_list_files",
      "mpy_read_file",
      "mpy_write_file",
      "mpy_delete_file",
      "mpy_sync_project",
    ]) {
      assert.ok(toolNames.includes(expected), `Missing tool ${expected}`);
    }
    assert.equal(toolNames.length, 13);
    console.log(`[3] MCP lifecycle & tools/list (${toolNames.length} tools) OK`);

    // 3. Disconnected status -> list_ports -> connect -> connected status
    const statusOff = parseToolJson(
      (await rpcPost(url, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "mpy_status" } }, sessionId)).json
    );
    assert.equal(statusOff.data.connected, false);

    const portsRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "mpy_list_ports", arguments: { includeMock: true } },
          },
          sessionId
        )
      ).json
    );
    assert.ok(portsRes.data.ports.some((p) => p.port === "mock://esp32-mvp"));

    const connRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: { name: "mpy_connect", arguments: { port: "mock://esp32-mvp" } },
          },
          sessionId
        )
      ).json
    );
    assert.equal(connRes.data.connected, true);
    assert.equal(connRes.data.info.port, "mock://esp32-mvp");

    const statusOn = parseToolJson(
      (await rpcPost(url, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "mpy_status" } }, sessionId)).json
    );
    assert.equal(statusOn.data.connected, true);
    assert.ok(statusOn.data.stats.ramFree > 0);
    console.log("[4] Disconnected -> mpy_list_ports -> mpy_connect -> mpy_status OK");

    // 4. AI bug-fix loop: ZeroDivisionError traceback -> fix -> pass
    const bugRun = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 8,
            method: "tools/call",
            params: {
              name: "mpy_run_code",
              arguments: { code: "x = 1 / 0\nprint(x)" },
            },
          },
          sessionId
        )
      ).json
    );
    assert.equal(bugRun.data.ok, false);
    assert.equal(bugRun.data.hasTraceback, true);
    assert.ok(bugRun.data.stderr.includes("ZeroDivisionError"), `Expected traceback, got: ${bugRun.data.stderr}`);

    const fixedRun = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 9,
            method: "tools/call",
            params: {
              name: "mpy_run_code",
              arguments: { code: "x = 42 / 2\nprint('FIXED:', int(x))" },
            },
          },
          sessionId
        )
      ).json
    );
    assert.equal(fixedRun.data.ok, true);
    assert.equal(fixedRun.data.hasTraceback, false);
    assert.ok(fixedRun.data.stdout.includes("FIXED: 21"));
    console.log("[5] AI bug-fix loop (traceback inspection -> fix -> pass) OK");

    // 5. Infinite-loop timeout + interruptOnTimeout recovery
    const loopRun = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: {
              name: "mpy_run_code",
              arguments: {
                code: "import time\nfor i in range(100):\n    print('tick', i)\n    time.sleep(0.1)",
                timeoutMs: 500,
                interruptOnTimeout: true,
              },
            },
          },
          sessionId
        )
      ).json
    );
    assert.equal(loopRun.data.timedOut, true);
    assert.equal(loopRun.data.interrupted, true);
    assert.equal(loopRun.data.stillRunning, false);
    assert.ok(loopRun.data.stdout.includes("tick 0"), "Expected partial stdout before timeout");

    const afterTimeoutRun = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: { name: "mpy_run_code", arguments: { code: "print('RECOVERED_OK')" } },
          },
          sessionId
        )
      ).json
    );
    assert.equal(afterTimeoutRun.data.ok, true);
    assert.ok(afterTimeoutRun.data.stdout.includes("RECOVERED_OK"));
    console.log("[6] Infinite-loop timeout + Ctrl+C recovery OK");

    // 6. Workspace filePath, board:/main.py, and path traversal rejection
    fs.writeFileSync(path.join(tmpWs, "sensor_test.py"), "print('WS_FILE_OK')\n", "utf-8");
    const wsRun = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 12,
            method: "tools/call",
            params: { name: "mpy_run_code", arguments: { filePath: "sensor_test.py" } },
          },
          sessionId
        )
      ).json
    );
    assert.equal(wsRun.data.ok, true);
    assert.ok(wsRun.data.stdout.includes("WS_FILE_OK"));

    const boardRun = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 13,
            method: "tools/call",
            params: { name: "mpy_run_code", arguments: { filePath: "board:/main.py" } },
          },
          sessionId
        )
      ).json
    );
    assert.equal(boardRun.data.ok, true);
    assert.ok(boardRun.data.stdout.includes("Answer = 42"));

    const traversalRun = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 14,
            method: "tools/call",
            params: {
              name: "mpy_run_code",
              arguments: { filePath: path.relative(tmpWs, outsideFile) },
            },
          },
          sessionId
        )
      ).json
    );
    assert.equal(traversalRun.isError, true, "Path traversal outside workspace must fail");
    console.log("[7] Workspace filePath, board:/main.py, and path traversal block OK");

    // 7. Board file write/read/list + project sync + reset + ANSI-stripped REPL read
    const writeRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 15,
            method: "tools/call",
            params: {
              name: "mpy_write_file",
              arguments: { path: "/drivers/led.py", content: "def blink():\n    return 'BLINK_OK'\n" },
            },
          },
          sessionId
        )
      ).json
    );
    assert.equal(writeRes.data.ok, true);

    const readRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 16,
            method: "tools/call",
            params: { name: "mpy_read_file", arguments: { path: "/drivers/led.py" } },
          },
          sessionId
        )
      ).json
    );
    assert.ok(readRes.data.content.includes("BLINK_OK"));

    const listFilesRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 17,
            method: "tools/call",
            params: { name: "mpy_list_files", arguments: { path: "/", recursive: true } },
          },
          sessionId
        )
      ).json
    );
    assert.ok(listFilesRes.data.entries.some((e) => e.path === "/drivers/led.py"));

    fs.writeFileSync(path.join(tmpWs, ".mpyignore"), "ignored_secret.py\n", "utf-8");
    fs.writeFileSync(path.join(tmpWs, "ignored_secret.py"), "SECRET = 1\n", "utf-8");
    const syncRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 18,
            method: "tools/call",
            params: { name: "mpy_sync_project" },
          },
          sessionId
        )
      ).json
    );
    assert.equal(syncRes.data.ok, true);
    assert.ok(syncRes.data.transferred >= 1);

    const postSyncFiles = parseToolJson(
      (
        await rpcPost(
          url,
          { jsonrpc: "2.0", id: 19, method: "tools/call", params: { name: "mpy_list_files" } },
          sessionId
        )
      ).json
    );
    assert.ok(postSyncFiles.data.entries.some((e) => e.path === "/sensor_test.py"));
    assert.ok(!postSyncFiles.data.entries.some((e) => e.path === "/ignored_secret.py"));

    const resetRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 20,
            method: "tools/call",
            params: { name: "mpy_reset", arguments: { mode: "soft", skipMain: true } },
          },
          sessionId
        )
      ).json
    );
    assert.equal(resetRes.data.ok, true);

    // mpy_delete_file safety guards & deletion
    const delRootRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 201,
            method: "tools/call",
            params: { name: "mpy_delete_file", arguments: { path: "/" } },
          },
          sessionId
        )
      ).json
    );
    assert.equal(delRootRes.isError, true, "Deleting '/' must be rejected");

    const delDirNoRecRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 202,
            method: "tools/call",
            params: { name: "mpy_delete_file", arguments: { path: "/drivers" } },
          },
          sessionId
        )
      ).json
    );
    assert.equal(
      delDirNoRecRes.isError,
      true,
      "Deleting directory without recursive=true must be rejected"
    );

    const delFileRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 203,
            method: "tools/call",
            params: { name: "mpy_delete_file", arguments: { path: "/drivers/led.py" } },
          },
          sessionId
        )
      ).json
    );
    assert.equal(delFileRes.data.ok, true);
    assert.equal(delFileRes.data.wasDir, false);

    const delDirRecRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 204,
            method: "tools/call",
            params: {
              name: "mpy_delete_file",
              arguments: { path: "/drivers", recursive: true },
            },
          },
          sessionId
        )
      ).json
    );
    assert.equal(delDirRecRes.data.ok, true);
    assert.equal(delDirRecRes.data.wasDir, true);

    const afterDelFiles = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 205,
            method: "tools/call",
            params: { name: "mpy_list_files", arguments: { path: "/", recursive: true } },
          },
          sessionId
        )
      ).json
    );
    assert.ok(!afterDelFiles.data.entries.some((e) => e.path.startsWith("/drivers")));

    const delMissingRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 206,
            method: "tools/call",
            params: { name: "mpy_delete_file", arguments: { path: "/does_not_exist.py" } },
          },
          sessionId
        )
      ).json
    );
    assert.equal(delMissingRes.isError, true);

    assert.equal(stripAnsi("\x1b[32mOK\x1b[0m\r\n"), "OK\r\n");
    replBuffer.append("\x1b[31mERROR_ANSI_TEST\x1b[0m\r\n");
    const replRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 21,
            method: "tools/call",
            params: { name: "mpy_read_repl", arguments: { maxLines: 50 } },
          },
          sessionId
        )
      ).json
    );
    assert.ok(replRes.data.output.includes("ERROR_ANSI_TEST"));
    assert.ok(!replRes.data.output.includes("\x1b["));

    // Delete session cleanly
    const delResp = await fetch(url, {
      method: "DELETE",
      headers: { "Mcp-Session-Id": sessionId },
    });
    assert.equal(delResp.status, 204);
    console.log("[8] Board files, project sync (.mpyignore), soft reset, ANSI-stripped REPL & DELETE session OK");

    // 8b. Output cap + parallel mpy_run_code serialization + error cleanup
    const floodRes = parseToolJson(
      (
        await rpcPost(
          url,
          {
            jsonrpc: "2.0",
            id: 22,
            method: "tools/call",
            params: {
              name: "mpy_run_code",
              arguments: {
                code: "for i in range(160):\n    print('A' * 1000)",
              },
            },
          },
          sessionId
        )
      ).json
    );
    assert.equal(floodRes.data.ok, true);
    assert.equal(floodRes.data.stdoutTruncated, true, "Expected stdoutTruncated=true for >128KB output");
    assert.ok(
      floodRes.data.stdout.length <= MAX_MCP_OUTPUT_CHARS,
      `stdout length ${floodRes.data.stdout.length} exceeded cap ${MAX_MCP_OUTPUT_CHARS}`
    );

    const [parA, parB] = await Promise.all([
      rpcPost(
        url,
        {
          jsonrpc: "2.0",
          id: 23,
          method: "tools/call",
          params: {
            name: "mpy_run_code",
            arguments: { code: "import time\ntime.sleep(0.05)\nprint('RUN_A_ONLY')" },
          },
        },
        sessionId
      ),
      rpcPost(
        url,
        {
          jsonrpc: "2.0",
          id: 24,
          method: "tools/call",
          params: {
            name: "mpy_run_code",
            arguments: { code: "print('RUN_B_ONLY')" },
          },
        },
        sessionId
      ),
    ]);
    const parAData = parseToolJson(parA.json).data;
    const parBData = parseToolJson(parB.json).data;
    assert.ok(parAData.stdout.includes("RUN_A_ONLY") && !parAData.stdout.includes("RUN_B_ONLY"));
    assert.ok(parBData.stdout.includes("RUN_B_ONLY") && !parBData.stdout.includes("RUN_A_ONLY"));

    let errOnRunEndCalled = false;
    const errRegistry = new McpToolRegistry({
      bridge: {
        currentPort: "COM99",
        connectionState: "idle",
        on: () => {},
        off: () => {},
        execCode: async () => {
          throw new Error("USB cable unplugged");
        },
      },
      replBuffer: new ReplOutputBuffer(),
      getWorkspaceRoots: () => [],
      isScriptRunning: () => false,
      stopRunningScript: async () => {},
      getDefaultBaudrate: () => 115200,
      getDefaultSoftReset: () => true,
      getIncludeMockDevice: () => true,
      onRunEnd: () => {
        errOnRunEndCalled = true;
      },
    });
    const errToolRes = await errRegistry.callTool("mpy_run_code", { code: "print(1)" });
    assert.equal(errToolRes.isError, true);
    assert.equal(errOnRunEndCalled, true, "onRunEnd must still fire when execCode throws");
    assert.equal(errRegistry.isExecRunning, false);
    console.log("[8b] Output cap (128KB), parallel mpy_run_code serialization & error onRunEnd cleanup OK");

    // 9. Stdio proxy roundtrip & concurrency (no head-of-line blocking) test
    const proxyScript = path.join(rootDir, "dist", "mcp", "mcpStdioProxy.js");
    const proxyProc = spawn(process.execPath, [proxyScript, "--url", url], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const proxyLines = [];
    const proxyRl = readline.createInterface({ input: proxyProc.stdout });
    const proxyById = new Map();
    const proxyWaiters = new Map();
    proxyRl.on("line", (line) => {
      const parsed = JSON.parse(line);
      proxyLines.push(parsed);
      const waiter = proxyWaiters.get(parsed.id);
      if (waiter) {
        proxyWaiters.delete(parsed.id);
        waiter(parsed);
      } else {
        proxyById.set(parsed.id, parsed);
      }
    });
    const waitForProxyId = (id) => {
      if (proxyById.has(id)) {
        const msg = proxyById.get(id);
        proxyById.delete(id);
        return Promise.resolve(msg);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          proxyWaiters.delete(id);
          reject(new Error(`Stdio proxy timeout waiting for id=${id}`));
        }, 5000);
        proxyWaiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    };

    const pInit = waitForProxyId(101);
    proxyProc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 101,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "stdio" } },
      }) + "\n"
    );
    const pInitMsg = await pInit;
    assert.equal(pInitMsg.id, 101);
    assert.equal(pInitMsg.result.serverInfo.name, "mpyflow");

    proxyProc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"
    );

    const pList = waitForProxyId(102);
    proxyProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 102, method: "tools/list" }) + "\n");
    const pListMsg = await pList;
    assert.equal(pListMsg.id, 102);
    assert.ok(pListMsg.result.tools.length >= 12);

    const pStatus = waitForProxyId(103);
    proxyProc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 103,
        method: "tools/call",
        params: { name: "mpy_status", arguments: {} },
      }) + "\n"
    );
    const pStatusMsg = await pStatus;
    assert.equal(pStatusMsg.id, 103);
    assert.equal(parseToolJson(pStatusMsg).data.connected, true);

    // Concurrency check: long mpy_run_code must NOT block mpy_interrupt on the same stdio pipe
    const pLongRun = waitForProxyId(104);
    const tConcurrentStart = performance.now();
    proxyProc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 104,
        method: "tools/call",
        params: {
          name: "mpy_run_code",
          arguments: { code: "import time\ntime.sleep(3)", timeoutMs: 10000 },
        },
      }) + "\n"
    );
    await new Promise((r) => setTimeout(r, 80));
    const pInterrupt = waitForProxyId(105);
    proxyProc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 105,
        method: "tools/call",
        params: { name: "mpy_interrupt", arguments: {} },
      }) + "\n"
    );
    const pInterruptMsg = await pInterrupt;
    const interruptElapsed = performance.now() - tConcurrentStart;
    assert.equal(parseToolJson(pInterruptMsg).data.ok, true);
    assert.ok(
      interruptElapsed < 1500,
      `Expected non-blocking mpy_interrupt over stdio (<1500ms), took ${interruptElapsed.toFixed(0)}ms`
    );
    const pLongRunMsg = await pLongRun;
    assert.ok(parseToolJson(pLongRunMsg).data.stderr.includes("KeyboardInterrupt"));

    proxyProc.stdin.end();
    await new Promise((resolve) => proxyProc.on("exit", resolve));
    assert.equal(proxyLines.length, 5, "Notification must not emit stdout frame");
    console.log("[9] Stdio proxy (initialize, notification, tools/list, tools/call, concurrent interrupt) OK");

    // 9. McpConfigWriter tests
    const cursorWsPath = resolveMcpConfigPath("cursor-workspace", { workspaceRoot: tmpWs });
    fs.mkdirSync(path.dirname(cursorWsPath), { recursive: true });
    fs.writeFileSync(
      cursorWsPath,
      JSON.stringify({ mcpServers: { existingServer: { command: "echo" } } }),
      "utf-8"
    );
    upsertMcpConfigFile(cursorWsPath, "cursor-workspace", url);
    const cursorCfg = JSON.parse(fs.readFileSync(cursorWsPath, "utf-8"));
    assert.equal(cursorCfg.mcpServers.existingServer.command, "echo");
    assert.equal(cursorCfg.mcpServers.mpyflow.url, url);

    const vscodeWsPath = resolveMcpConfigPath("vscode-workspace", { workspaceRoot: tmpWs });
    upsertMcpConfigFile(vscodeWsPath, "vscode-workspace", url);
    const vscodeCfg = JSON.parse(fs.readFileSync(vscodeWsPath, "utf-8"));
    assert.equal(vscodeCfg.servers.mpyflow.type, "http");
    assert.equal(vscodeCfg.servers.mpyflow.url, url);

    const agyPath = resolveMcpConfigPath("antigravity-global", { homeDir: tmpHome });
    upsertMcpConfigFile(agyPath, "antigravity-global", url);
    const agyCfg = JSON.parse(fs.readFileSync(agyPath, "utf-8"));
    assert.equal(agyCfg.mcpServers.mpyflow.url, url);

    const wsGlobalPath = resolveMcpConfigPath("windsurf-global", { homeDir: tmpHome });
    upsertMcpConfigFile(wsGlobalPath, "windsurf-global", url);
    const wsCfg = JSON.parse(fs.readFileSync(wsGlobalPath, "utf-8"));
    assert.equal(wsCfg.mcpServers.mpyflow.serverUrl, url);

    const badJsonPath = path.join(tmpWs, "broken-mcp.json");
    fs.writeFileSync(badJsonPath, "{ invalid json", "utf-8");
    assert.throws(
      () => upsertMcpConfigFile(badJsonPath, "cursor-workspace", url),
      /invalid JSON/i
    );

    const stdioSnippet = JSON.parse(buildStdioSnippet(process.execPath, proxyScript, url));
    assert.equal(stdioSnippet.mcpServers.mpyflow.command, process.execPath);

    // removeMcpConfigEntry preserves sibling servers and removes only 'mpyflow'
    const rmRes1 = removeMcpConfigEntry(cursorWsPath, "cursor-workspace");
    assert.equal(rmRes1.removed, true);
    const cursorAfterRm = JSON.parse(fs.readFileSync(cursorWsPath, "utf-8"));
    assert.equal(cursorAfterRm.mcpServers.existingServer.command, "echo");
    assert.equal("mpyflow" in cursorAfterRm.mcpServers, false);

    const rmRes2 = removeMcpConfigEntry(cursorWsPath, "cursor-workspace");
    assert.equal(rmRes2.removed, false);
    const rmMissing = removeMcpConfigEntry(path.join(tmpWs, "nonexistent.json"), "cursor-workspace");
    assert.equal(rmMissing.removed, false);

    assert.equal(stopCalls, 1);
    console.log("[10] McpConfigWriter (Cursor, VS Code, Antigravity, Windsurf, remove & malformed JSON guard) OK");

    console.log("\nALL MCP TESTS PASSED.");
  } finally {
    detachBuffer();
    await server.stop();
    assert.ok(!fs.existsSync(discoveryFilePath), "Discovery file must be removed on server.stop()");
    bridge.dispose();
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
}

main().catch((err) => {
  console.error("MCP TEST FAILED:", err);
  process.exit(1);
});
