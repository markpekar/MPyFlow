import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const { MpremoteBridge } = require(path.join(rootDir, "dist", "bridge", "MpremoteBridge.js"));

async function main() {
  const b = new MpremoteBridge(
    path.join(rootDir, ".venv", "Scripts", "python.exe"),
    path.join(rootDir, "python", "bridge.py")
  );
  b.on("log", (l) => console.error(" ", l));

  const t0 = performance.now();
  const ports = await b.listPorts(false);
  console.log("[1] Hardware ports:", ports.map((p) => `${p.port} (${p.description})`));
  const targetPort = process.argv[2] || ports[0]?.port;
  assert.ok(targetPort, "No real hardware serial port detected");

  const tConn = performance.now();
  await b.connect(targetPort, 115200);
  console.log(`[2] Connected ${targetPort} in ${(performance.now() - tConn).toFixed(1)} ms`);

  const info = await b.getDeviceInfo();
  console.log("[3] device/info:", info);

  const tLs = performance.now();
  const rootFiles = await b.listDir("/");
  console.log(
    `[4] fs/ls / (${(performance.now() - tLs).toFixed(1)} ms):`,
    rootFiles.map((e) => e.name + (e.isDir ? "/" : ""))
  );

  // 5. Temp dir: mkdir -> write -> read -> rename -> recursive rm (leaves board clean!)
  const tmpDir = "/_ext_hw_test";
  const tmpDir2 = "/_ext_hw_test_renamed";
  try { await b.removeFile(tmpDir); } catch {}
  try { await b.removeFile(tmpDir2); } catch {}

  await b.mkdir(tmpDir);
  const payload = Buffer.from("print('HW_ROUNDTRIP_OK')\n", "utf-8");
  const tWr = performance.now();
  await b.writeFile(`${tmpDir}/t.py`, payload);
  const rd = await b.readFile(`${tmpDir}/t.py`);
  assert.equal(rd.toString("utf-8"), payload.toString("utf-8"));
  console.log(`[5] mkdir + write + read roundtrip OK (${(performance.now() - tWr).toFixed(1)} ms)`);

  await b.renameFile(tmpDir, tmpDir2);
  const afterRename = await b.listDir("/");
  assert.ok(afterRename.some((e) => e.name === "_ext_hw_test_renamed"), "Renamed dir missing");
  await b.removeFile(tmpDir2);
  const afterRm = await b.listDir("/");
  assert.ok(!afterRm.some((e) => e.name === "_ext_hw_test_renamed"), "Recursive rmdir failed");
  console.log("[6] rename + recursive rmdir OK (board cleaned)");

  // 7. Run optional custom script if provided via HW_TEST_SCRIPT env var
  const customScriptPath = process.env.HW_TEST_SCRIPT;
  if (customScriptPath && fs.existsSync(customScriptPath)) {
    const customCode = fs.readFileSync(customScriptPath, "utf-8");
    const customRes = await b.execCode(customCode, 10000);
    console.log(`[7] Custom script (${path.basename(customScriptPath)}):`, JSON.stringify(customRes));
  } else {
    const helloRes = await b.execCode("print('Hello World!')\n", 10000);
    console.log("[7] HelloWorld exec:", JSON.stringify(helloRes));
    assert.ok(helloRes.stdout.includes("Hello World!"));
  }

  // 8. Infinite loop with live execOutput streaming + out-of-band interrupt()
  const streamed = [];
  const onOut = (c) => streamed.push(c);
  b.on("execOutput", onOut);
  const loopCode =
    "import time\ni = 0\nwhile True:\n    i += 1\n    print('TICK', i)\n    time.sleep(0.2)\n";
  const loopPromise = b.execCode(loopCode, 0);
  await new Promise((r) => setTimeout(r, 700));
  const tInt = performance.now();
  await b.interrupt();
  const loopRes = await loopPromise;
  b.off("execOutput", onOut);
  const streamText = streamed.join("");
  console.log(
    `[8] Infinite loop streamed: ${JSON.stringify(streamText)}, stopped in ${(performance.now() - tInt).toFixed(1)} ms, stderr: ${JSON.stringify(loopRes.stderr.trim())}`
  );
  assert.ok(streamText.includes("TICK 1"), "Expected live streamed TICK 1");
  assert.ok(loopRes.stderr.includes("KeyboardInterrupt"), "Expected KeyboardInterrupt on stop");

  // 9. Interactive input() inside exec/run!
  const inpStream = [];
  const onInpOut = (c) => inpStream.push(c);
  b.on("execOutput", onInpOut);
  const inpCode = "x = input('SAY:')\nprint('GOT:' + x)\n";
  const inpPromise = b.execCode(inpCode, 10000);
  await new Promise((r) => setTimeout(r, 250));
  b.writeRepl("ESP32S3_OK\r");
  const inpRes = await inpPromise;
  b.off("execOutput", onInpOut);
  console.log("[9] Interactive input() on real board:", JSON.stringify(inpRes.stdout));
  assert.ok(inpRes.stdout.includes("GOT:ESP32S3_OK"), "Expected interactive input() echo on board");

  // 10. Interactive REPL roundtrip
  const replChunks = [];
  b.on("replData", (c) => replChunks.push(c));
  b.writeRepl("\x02");
  await new Promise((r) => setTimeout(r, 150));
  replChunks.length = 0;
  b.writeRepl("21 * 2\r");
  await new Promise((r) => setTimeout(r, 250));
  const replOut = replChunks.join("");
  console.log("[10] Live REPL roundtrip:", JSON.stringify(replOut));
  assert.ok(replOut.includes("42"), "Expected 42 in live REPL output");

  await b.disconnect();
  b.dispose();
  console.log(
    `\nALL 10 REAL HARDWARE TESTS ON ${targetPort} PASSED in ${(performance.now() - t0).toFixed(0)} ms!`
  );
}

main().catch((err) => {
  console.error("HARDWARE TEST FAILED:", err);
  process.exit(1);
});
