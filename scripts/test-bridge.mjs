import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const { MpremoteBridge } = require(path.join(rootDir, "dist", "bridge", "MpremoteBridge.js"));
const {
  syncProjectToBoard,
  syncBoardToProject,
  shouldIgnorePath,
  loadIgnorePatterns,
} = require(path.join(rootDir, "dist", "fs", "ProjectSync.js"));

async function main() {
  const bridgePath = path.join(rootDir, "python", "bridge.py");
  const bridge = new MpremoteBridge("python", bridgePath);

  const replChunks = [];
  const states = [];
  bridge.on("replData", (chunk) => replChunks.push(chunk));
  bridge.on("deviceState", (ev) => states.push(ev.state));
  bridge.on("log", (line) => console.error(line));

  const tStart = performance.now();
  bridge.start();

  // 1. List ports
  const ports = await bridge.listPorts(true);
  const tCold = performance.now() - tStart;
  console.log(`[1] ports/list (${tCold.toFixed(1)} ms cold):`, ports.map((p) => p.port));
  assert.ok(
    ports.some((p) => p.port === "mock://esp32-mvp"),
    "Expected mock://esp32-mvp in port list"
  );

  // 2. Connect to virtual mock device
  const tConn = performance.now();
  const conn = await bridge.connect("mock://esp32-mvp", 115200);
  console.log(`[2] device/connect (${(performance.now() - tConn).toFixed(1)} ms):`, conn);
  assert.equal(conn.connected, true);

  // 3. Device info
  const info = await bridge.getDeviceInfo();
  console.log("[3] device/info:", info);
  assert.equal(info.isMock, true);

  // 3b. Device stats (RAM / Flash / CPU telemetry)
  const stats = await bridge.getDeviceStats();
  console.log("[3b] device/stats:", stats);
  assert.ok(typeof stats.ramFree === "number" && stats.ramFree > 0, "Expected positive ramFree");
  assert.ok(typeof stats.ramTotal === "number" && stats.ramTotal >= stats.ramFree, "Expected ramTotal >= ramFree");
  assert.ok(typeof stats.flashTotal === "number" && stats.flashTotal > 0, "Expected positive flashTotal");
  assert.ok(typeof stats.flashFree === "number" && stats.flashFree <= stats.flashTotal, "Expected flashFree <= flashTotal");
  assert.equal(stats.freqMhz, 240);

  // 4. List root directory (warm latency test)
  const tLs = performance.now();
  const rootEntries = await bridge.listDir("/");
  console.log(
    `[4] fs/ls '/' (${(performance.now() - tLs).toFixed(1)} ms warm):`,
    rootEntries.map((e) => e.name)
  );
  assert.ok(rootEntries.some((e) => e.name === "main.py"));

  // 5. Write & read back file
  const payload = Buffer.from("print('MVP OK:', 2 + 2)\n", "utf-8");
  const tWrite = performance.now();
  const writeRes = await bridge.writeFile("/test_mvp.py", payload);
  console.log(`[5] fs/write (${(performance.now() - tWrite).toFixed(1)} ms):`, writeRes);
  assert.equal(writeRes.ok, true);

  const readBack = await bridge.readFile("/test_mvp.py");
  assert.equal(readBack.toString("utf-8"), payload.toString("utf-8"));
  console.log("[6] fs/read verified exact roundtrip");

  // 6. Execute Python code on device
  const tExec = performance.now();
  const execRes = await bridge.execCode("a = 6 * 7\nprint('result:', a)");
  console.log(`[7] exec/run (${(performance.now() - tExec).toFixed(1)} ms):`, execRes);
  assert.equal(execRes.stdout.trim(), "result: 42");
  assert.equal(execRes.stderr, "");

  // 7. Interactive REPL roundtrip
  replChunks.length = 0;
  bridge.writeRepl("100 + 23\r");
  await new Promise((r) => setTimeout(r, 80));
  const replOut = replChunks.join("");
  console.log("[8] REPL roundtrip output:", JSON.stringify(replOut));
  assert.ok(replOut.includes("123"), `Expected '123' in REPL output, got: ${replOut}`);

  // 8. Install package via mip (mock)
  const mipLines = [];
  bridge.on("mipOutput", (line) => mipLines.push(line));
  const mipRes = await bridge.mipInstall("umqtt.simple");
  console.log("[8b] mip/install:", mipRes, "output:", mipLines);
  assert.equal(mipRes.ok, true);
  assert.equal(mipRes.target, "/lib");
  assert.ok(mipLines.length > 0, "Expected mipOutput progress lines");
  const libEntries = await bridge.listDir("/lib");
  assert.ok(
    libEntries.some((e) => e.name === "umqtt_simple.py"),
    `Expected umqtt_simple.py in /lib, got: ${libEntries.map((e) => e.name).join(", ")}`
  );

  // 8c. Custom target, index, and mpy flags pass through dispatch_request
  mipLines.length = 0;
  const mipCustomRes = await bridge.mipInstall("pkg_custom@1.0.0", {
    target: "/custom_lib",
    index: "https://example.invalid/mip",
    mpy: false,
  });
  console.log("[8c] mip/install (custom options):", mipCustomRes, "output:", mipLines);
  assert.equal(mipCustomRes.ok, true);
  assert.equal(mipCustomRes.package, "pkg_custom@1.0.0");
  assert.equal(mipCustomRes.target, "/custom_lib");
  assert.ok(
    mipLines.some((l) => l.includes("/custom_lib (mock)")),
    `Expected mock mip output for /custom_lib, got: ${JSON.stringify(mipLines)}`
  );
  const customLibEntries = await bridge.listDir("/custom_lib");
  assert.ok(
    customLibEntries.some((e) => e.name === "pkg_custom.py"),
    `Expected pkg_custom.py in /custom_lib, got: ${customLibEntries.map((e) => e.name).join(", ")}`
  );
  await bridge.removeFile("/custom_lib");

  // 9. Bidirectional incremental sync (Repository <-> On Board)
  const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "esp-sync-test-"));
  try {
    fs.writeFileSync(path.join(tmpProject, "app.py"), "print('sync v1')\n", "utf-8");
    fs.mkdirSync(path.join(tmpProject, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmpProject, "pkg", "util.py"), "VAL = 1\n", "utf-8");
    fs.writeFileSync(path.join(tmpProject, "secret.tmp"), "ignore me\n", "utf-8");
    fs.writeFileSync(
      path.join(tmpProject, ".mpyignore"),
      "# Ignore temporary files\n*.tmp\n",
      "utf-8"
    );

    const up1 = await syncProjectToBoard(bridge, tmpProject);
    console.log("[9a] syncProjectToBoard (1st pass):", up1);
    assert.equal(up1.transferred, 2);
    assert.equal(up1.skipped, 0);

    // Second pass with no changes -> 0 uploaded, 2 skipped via SHA-256
    const up2 = await syncProjectToBoard(bridge, tmpProject);
    console.log("[9b] syncProjectToBoard (2nd pass, unchanged):", up2);
    assert.equal(up2.transferred, 0);
    assert.equal(up2.skipped, 2);

    // Ignored file must not exist on board
    const ignoredHash = await bridge.hashFile("/secret.tmp");
    assert.equal(ignoredHash.exists, false);

    // Verify '?' glob matching and default ignores for build/cache dirs
    assert.equal(shouldIgnorePath("test1.py", ["test?.py"]), true);
    assert.equal(shouldIgnorePath("test12.py", ["test?.py"]), false);
    const tmpEmpty = fs.mkdtempSync(path.join(os.tmpdir(), "esp-empty-ignore-"));
    try {
      const defaults = loadIgnorePatterns(tmpEmpty);
      assert.equal(shouldIgnorePath("dist/out.js", defaults), true);
      assert.equal(shouldIgnorePath(".pytest_cache/x", defaults), true);
      assert.equal(shouldIgnorePath(".mypy_cache/y", defaults), true);
    } finally {
      fs.rmSync(tmpEmpty, { recursive: true, force: true });
    }

    // Download board -> fresh local folder
    const tmpDownload = fs.mkdtempSync(path.join(os.tmpdir(), "esp-download-test-"));
    try {
      const dl1 = await syncBoardToProject(bridge, tmpDownload);
      console.log("[9c] syncBoardToProject (1st pass):", dl1);
      assert.ok(dl1.transferred >= 3);
      assert.equal(fs.readFileSync(path.join(tmpDownload, "app.py"), "utf-8"), "print('sync v1')\n");
      assert.equal(fs.readFileSync(path.join(tmpDownload, "pkg", "util.py"), "utf-8"), "VAL = 1\n");

      const dl2 = await syncBoardToProject(bridge, tmpDownload);
      console.log("[9d] syncBoardToProject (2nd pass, unchanged):", dl2);
      assert.equal(dl2.transferred, 0);
      assert.equal(dl2.skipped, dl1.transferred);
    } finally {
      fs.rmSync(tmpDownload, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpProject, { recursive: true, force: true });
  }

  // 10. Background jobs, softResetBeforeRun, interrupt vs softReset, and busy/idle states
  states.length = 0;
  const keepGlobalsRes = await bridge.execCode("x_bg = 123\nprint('KEEP_OK')", 0, false);
  assert.equal(keepGlobalsRes.stdout.trim(), "KEEP_OK");
  assert.ok(states.includes("busy") && states.includes("idle"), `Expected busy/idle transitions, got: ${states}`);
  replChunks.length = 0;
  bridge.writeRepl("x_bg\r");
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(
    replChunks.join("").includes("123"),
    `Expected x_bg=123 in REPL after softReset=false, got: ${JSON.stringify(replChunks.join(""))}`
  );

  // softReset=true clears globals
  const resetGlobalsRes = await bridge.execCode("print('has_x:', 'x_bg' in globals())", 0, true);
  assert.equal(resetGlobalsRes.stdout.trim(), "has_x: False");

  // Background print continues arriving via replData after execCode finishes
  replChunks.length = 0;
  await bridge.execCode("_mock_bg_print(0.08, '[BG_BRIDGE] tick\\r\\n')", 0, true);
  await new Promise((r) => setTimeout(r, 180));
  assert.ok(
    replChunks.join("").includes("[BG_BRIDGE] tick"),
    `Expected async replData after execCode finished, got: ${JSON.stringify(replChunks.join(""))}`
  );

  // Ctrl+C interrupt() does NOT cancel background timers
  replChunks.length = 0;
  await bridge.execCode("_mock_bg_print(0.12, '[BG_ALIVE]\\r\\n')", 0, true);
  await bridge.interrupt();
  await new Promise((r) => setTimeout(r, 220));
  assert.ok(
    replChunks.join("").includes("[BG_ALIVE]"),
    `Expected background timer to survive interrupt(), got: ${JSON.stringify(replChunks.join(""))}`
  );

  // execCode(..., softReset=true) cancels leftover background timers
  replChunks.length = 0;
  await bridge.execCode("_mock_bg_print(0.18, '[BG_KILLED_EXEC]\\r\\n')", 0, true);
  await bridge.execCode("print('AFTER_RESET')", 0, true);
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(
    !replChunks.join("").includes("[BG_KILLED_EXEC]"),
    `Expected softReset=true execCode to cancel leftover bg timer, got: ${JSON.stringify(replChunks.join(""))}`
  );

  // softReset(true) cancels leftover background timers
  replChunks.length = 0;
  await bridge.execCode("_mock_bg_print(0.18, '[BG_KILLED_SR]\\r\\n')", 0, true);
  await bridge.softReset(true);
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(
    !replChunks.join("").includes("[BG_KILLED_SR]"),
    `Expected softReset(true) to cancel leftover bg timer, got: ${JSON.stringify(replChunks.join(""))}`
  );
  console.log("[10] Background jobs, softResetBeforeRun, interrupt vs softReset & busy/idle OK");

  // 11. Python sidecar helper unit checks (strip_friendly_repl_banner & is_uart_interference_error)
  const venvPython = path.join(rootDir, ".venv", "Scripts", "python.exe");
  const pyExe = fs.existsSync(venvPython) ? venvPython : "python";
  const pyCheck = spawnSync(
    pyExe,
    [
      "-c",
      [
        "import importlib.util, sys",
        "spec = importlib.util.spec_from_file_location('bridge_mod', sys.argv[1])",
        "m = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(m)",
        "assert m.strip_friendly_repl_banner('\\r\\nMicroPython v1.24.0 on 2025-01-01; ESP32\\r\\nType \"help()\" for more information.\\r\\n>>> ') == ''",
        "assert m.strip_friendly_repl_banner('>\\r\\nMicroPython v1.24.0 on 2025-01-01; ESP32\\r\\nType \"help()\" for more information.\\r\\n>>> ') == ''",
        "assert m.strip_friendly_repl_banner('>>> ') == ''",
        "before_after = m.strip_friendly_repl_banner('[IRQ] A\\r\\nMicroPython v1.24.0 on 2025-01-01; ESP32\\r\\nType \"help()\" for more information.\\r\\n>>> [IRQ] B\\r\\n')",
        "assert '[IRQ] A' in before_after and '[IRQ] B' in before_after, repr(before_after)",
        "assert m.is_uart_interference_error(RuntimeError('could not enter raw repl')) is True",
        "assert m.is_uart_interference_error(SyntaxError('invalid syntax'), detect_eval_interference=True) is True",
        "assert m.is_uart_interference_error(SyntaxError('invalid syntax'), detect_eval_interference=False) is False",
        "if m.TransportError is not None: assert m.is_uart_interference_error(m.TransportError('boom')) is True",
        "if m.TransportExecError is not None: assert m.is_uart_interference_error(m.TransportExecError(1, 'err')) is False",
        "assert m.is_uart_interference_error(m.SerialException('port gone')) is False",
        "import threading",
        "class DummySerial:",
        "    is_open = True",
        "    in_waiting = 0",
        "    def __init__(self): self.writes = []",
        "    def write(self, d): self.writes.append(d)",
        "    def flush(self): pass",
        "    def read(self, n): return b''",
        "class DummyTransport:",
        "    def __init__(self):",
        "        self.serial = DummySerial()",
        "        self.use_raw_paste = True",
        "        self.attempts = 0",
        "        self.entered = []",
        "    def enter_raw_repl(self, soft_reset=False, timeout_overall=10): self.entered.append(soft_reset)",
        "    def exit_raw_repl(self): pass",
        "    def read_until(self, min_num_bytes, ending, timeout=None, timeout_overall=None): return b'>>> '",
        "    def exec_raw_no_follow(self, code):",
        "        self.attempts += 1",
        "        if self.attempts == 1:",
        "            self.use_raw_paste = False",
        "            raise RuntimeError(\"could not exec command (response: b'ra')\")",
        "s = object.__new__(m.RealSerialSession)",
        "s.port = 'COM3'; s.baudrate = 115200; s._on_repl_data = None; s._pending_repl_leftover = ''; s._closed = False",
        "s._write_lock = threading.Lock(); s.transport = DummyTransport()",
        "s._exec_raw_no_follow_robust('print(1)')",
        "assert s.transport.attempts == 2, s.transport.attempts",
        "assert s.transport.use_raw_paste is True, 'use_raw_paste should be restored'",
        "assert s.transport.entered == [False], s.transport.entered",
        "s.transport.serial.writes.clear()",
        "try:",
        "    def _fail_non_paste(): raise RuntimeError(\"could not exec command (response: b'ra')\")",
        "    s._in_raw_repl(_fail_non_paste)",
        "except m.UartInterferenceError:",
        "    pass",
        "assert all(b'\\x04' not in w for w in s.transport.serial.writes), s.transport.serial.writes",
        "s.transport.serial.writes.clear()",
        "try:",
        "    def _fail_paste(): raise RuntimeError('unexpected read during raw paste')",
        "    s._in_raw_repl(_fail_paste)",
        "except m.UartInterferenceError:",
        "    pass",
        "assert any(b'\\x04' in w for w in s.transport.serial.writes), s.transport.serial.writes",
        "print('PY_HELPERS_OK')",
      ].join("\n"),
      bridgePath,
    ],
    { encoding: "utf-8" }
  );
  assert.equal(pyCheck.status, 0, `Python helper check failed: ${pyCheck.stderr || pyCheck.stdout}`);
  assert.ok(
    (pyCheck.stdout + pyCheck.stderr).includes("PY_HELPERS_OK"),
    `Expected PY_HELPERS_OK in output, got stdout=${pyCheck.stdout} stderr=${pyCheck.stderr}`
  );
  console.log("[11] Python sidecar banner-strip & UART-interference helpers OK");

  // 12. Delete temp file and disconnect
  await bridge.removeFile("/test_mvp.py");
  await bridge.disconnect();
  console.log("[12] fs/rm + device/disconnect OK. State transitions:", states);

  bridge.dispose();
  console.log("\nALL MVP BRIDGE TESTS PASSED.");
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
