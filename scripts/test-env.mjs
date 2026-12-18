import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const {
  ensureManagedEnvironment,
  ensureStubsPackage,
  resolveStubsPackageForPlatform,
} = require(path.join(rootDir, "dist", "env", "EnvironmentManager.js"));
const {
  configureWorkspaceMicroPythonIntelliSense,
  isMicroPythonWorkspaceFolder,
} = require(path.join(rootDir, "dist", "env", "IntelliSenseConfigurator.js"));
const { MpremoteBridge } = require(
  path.join(rootDir, "dist", "bridge", "MpremoteBridge.js")
);

async function main() {
  // 0. Verify platform -> stubs mapping for any mpremote-supported board
  assert.equal(resolveStubsPackageForPlatform("esp32"), "micropython-esp32-stubs");
  assert.equal(resolveStubsPackageForPlatform("esp32-mock"), "micropython-esp32-stubs");
  assert.equal(resolveStubsPackageForPlatform("esp8266"), "micropython-esp8266-stubs");
  assert.equal(resolveStubsPackageForPlatform("rp2"), "micropython-rp2-stubs");
  assert.equal(resolveStubsPackageForPlatform("pyboard"), "micropython-stm32-stubs");
  assert.equal(resolveStubsPackageForPlatform("stm32"), "micropython-stm32-stubs");
  assert.equal(resolveStubsPackageForPlatform("samd"), "micropython-samd-stubs");
  assert.equal(resolveStubsPackageForPlatform("unix"), "micropython-unix-stubs");
  assert.equal(resolveStubsPackageForPlatform("custom-mcu"), "micropython-stdlib-stubs");
  console.log("[0] Platform -> stubs mapping verified for all MicroPython ports.");

  const venvDir = path.join(rootDir, ".venv");
  const typingsRootDir = path.join(rootDir, ".venv", "typings-ports");

  // 1. Default 'auto' mode installs universal micropython-stdlib-stubs initially
  console.log("\n=== [1] Creating/verifying local Python venv + universal MicroPython stubs (auto) ===");
  const env = await ensureManagedEnvironment({
    basePython: process.platform === "win32" ? "python" : "python3",
    venvDir,
    typingsRootDir,
    stubsPackage: "auto",
    onLog: (line) => console.log(" ", line),
  });

  assert.ok(fs.existsSync(env.pythonPath), `Expected venv python at ${env.pythonPath}`);
  assert.equal(env.stubsPackage, "micropython-stdlib-stubs");
  console.log("[OK] Local Python:", env.pythonPath);
  console.log("[OK] Universal stubs dir:", env.stubsDir);

  // 2. Connect via MpremoteBridge, auto-detect board platform, and switch stubs
  console.log("\n=== [2] Auto-detecting board on connect & switching stubs cleanly ===");
  const bridge = new MpremoteBridge(env.pythonPath, path.join(rootDir, "python", "bridge.py"));
  bridge.start();
  await bridge.connect("mock://esp32-mvp", 115200);
  const info = await bridge.getDeviceInfo();
  const detectedPkg = resolveStubsPackageForPlatform(info.platform);
  console.log(`[OK] Connected platform='${info.platform}' -> detected stubs='${detectedPkg}'`);
  assert.equal(detectedPkg, "micropython-esp32-stubs");

  const boardStubs = await ensureStubsPackage(
    env.pythonPath,
    env.typingsRootDir,
    detectedPkg,
    false,
    (line) => console.log(" ", line)
  );
  const stubEntries = fs.readdirSync(boardStubs.stubsDir);
  assert.ok(stubEntries.some((f) => f.startsWith("machine")), "Expected machine stub");
  assert.ok(stubEntries.some((f) => f.startsWith("network")), "Expected network stub");

  // 3. Verify IntelliSense switcher replaces old typings/* path & preserves user paths
  const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "esp-mpremote-ws-"));
  try {
    // Initial universal config + custom user path
    fs.mkdirSync(path.join(tmpWorkspace, ".vscode"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpWorkspace, ".vscode", "settings.json"),
      JSON.stringify({ "python.analysis.extraPaths": ["./my_custom_lib"] }, null, 2)
    );

    configureWorkspaceMicroPythonIntelliSense(
      tmpWorkspace,
      env.pythonPath,
      env.stubsDir,
      env.typingsRootDir
    );
    const switched = configureWorkspaceMicroPythonIntelliSense(
      tmpWorkspace,
      env.pythonPath,
      boardStubs.stubsDir,
      env.typingsRootDir
    );
    const saved = JSON.parse(fs.readFileSync(switched.settingsPath, "utf-8"));
    assert.equal(saved["python.analysis.stubPath"], switched.stubsDir);
    assert.deepEqual(saved["python.analysis.extraPaths"], [switched.stubsDir, "./my_custom_lib"]);
    assert.deepEqual(saved["python.analysis.typeshedPaths"], [switched.stubsDir]);
    console.log("[OK] Switched .vscode/settings.json cleanly (preserved user extraPaths):", saved);

    // 4. Verify JSONC (// comments, /* block comments */, // inside URL string, trailing commas)
    const jsoncSettings = [
      "{",
      "  // line comment",
      "  /* block comment */",
      '  "editor.tabSize": 2,',
      '  "custom.url": "https://example.com/a//b",',
      '  "python.analysis.extraPaths": [',
      '    "./keep_me", // inline comment',
      "  ],",
      "}",
    ].join("\n");
    fs.writeFileSync(switched.settingsPath, jsoncSettings, "utf-8");
    const jsoncRes = configureWorkspaceMicroPythonIntelliSense(
      tmpWorkspace,
      env.pythonPath,
      boardStubs.stubsDir,
      env.typingsRootDir
    );
    assert.ok(!jsoncRes.skipped, `Expected JSONC settings.json to parse cleanly, got: ${jsoncRes.warning}`);
    const savedJsonc = JSON.parse(fs.readFileSync(switched.settingsPath, "utf-8"));
    assert.equal(savedJsonc["editor.tabSize"], 2);
    assert.equal(savedJsonc["custom.url"], "https://example.com/a//b");
    assert.deepEqual(savedJsonc["python.analysis.extraPaths"], [jsoncRes.stubsDir, "./keep_me"]);
    console.log("[OK] Preserved user settings in JSONC .vscode/settings.json.");

    // 5. Verify unparseable settings.json is skipped and never wiped
    const corruptRaw = '{ "editor.tabSize": 4, BROKEN_JSON ';
    fs.writeFileSync(switched.settingsPath, corruptRaw, "utf-8");
    const corruptRes = configureWorkspaceMicroPythonIntelliSense(
      tmpWorkspace,
      env.pythonPath,
      boardStubs.stubsDir,
      env.typingsRootDir
    );
    assert.equal(corruptRes.skipped, true);
    assert.equal(fs.readFileSync(switched.settingsPath, "utf-8"), corruptRaw);
    console.log("[OK] Unparseable .vscode/settings.json skipped safely without data loss.");

    // 6. Verify MicroPython workspace recognition guard (ordinary Python vs MicroPython markers)
    const guardBase = fs.mkdtempSync(path.join(os.tmpdir(), "esp-guard-"));
    try {
      const plainPyDir = path.join(guardBase, "plain-python");
      const mpyIgnoreDir = path.join(guardBase, "has-mpyignore");
      const bootPyDir = path.join(guardBase, "has-boot");
      const managedStubDir = path.join(guardBase, "has-managed-stub");
      const managedExtraDir = path.join(guardBase, "has-managed-extra");
      const managedTypeshedDir = path.join(guardBase, "has-managed-typeshed");
      const unrelatedCfgDir = path.join(guardBase, "unrelated-settings");
      const prefixCollisionDir = path.join(guardBase, "prefix-collision");
      for (const d of [
        plainPyDir,
        mpyIgnoreDir,
        bootPyDir,
        managedStubDir,
        managedExtraDir,
        managedTypeshedDir,
        unrelatedCfgDir,
        prefixCollisionDir,
      ]) {
        fs.mkdirSync(d, { recursive: true });
      }
      fs.writeFileSync(path.join(plainPyDir, "app.py"), "print('hi')\n", "utf-8");
      fs.writeFileSync(path.join(mpyIgnoreDir, ".mpyignore"), "*.log\n", "utf-8");
      fs.writeFileSync(path.join(bootPyDir, "boot.py"), "# boot\n", "utf-8");

      const rootNorm = env.typingsRootDir.replace(/\\/g, "/");
      fs.mkdirSync(path.join(managedStubDir, ".vscode"), { recursive: true });
      fs.writeFileSync(
        path.join(managedStubDir, ".vscode", "settings.json"),
        `{\n  // managed JSONC\n  "python.analysis.stubPath": "${rootNorm}/micropython-esp32-stubs",\n}\n`,
        "utf-8"
      );
      fs.mkdirSync(path.join(managedExtraDir, ".vscode"), { recursive: true });
      fs.writeFileSync(
        path.join(managedExtraDir, ".vscode", "settings.json"),
        JSON.stringify({ "python.analysis.extraPaths": [env.stubsDir] }),
        "utf-8"
      );
      fs.mkdirSync(path.join(managedTypeshedDir, ".vscode"), { recursive: true });
      fs.writeFileSync(
        path.join(managedTypeshedDir, ".vscode", "settings.json"),
        JSON.stringify({ "python.analysis.typeshedPaths": [env.stubsDir] }),
        "utf-8"
      );
      fs.mkdirSync(path.join(unrelatedCfgDir, ".vscode"), { recursive: true });
      fs.writeFileSync(
        path.join(unrelatedCfgDir, ".vscode", "settings.json"),
        JSON.stringify({ "python.analysis.stubPath": "./typings", "python.analysis.extraPaths": ["./src"] }),
        "utf-8"
      );
      fs.mkdirSync(path.join(prefixCollisionDir, ".vscode"), { recursive: true });
      fs.writeFileSync(
        path.join(prefixCollisionDir, ".vscode", "settings.json"),
        JSON.stringify({ "python.analysis.stubPath": `${rootNorm}-other/micropython-esp32-stubs` }),
        "utf-8"
      );

      assert.equal(isMicroPythonWorkspaceFolder(plainPyDir, env.typingsRootDir), false);
      assert.equal(isMicroPythonWorkspaceFolder(unrelatedCfgDir, env.typingsRootDir), false);
      assert.equal(isMicroPythonWorkspaceFolder(prefixCollisionDir, env.typingsRootDir), false);
      assert.equal(isMicroPythonWorkspaceFolder(mpyIgnoreDir, env.typingsRootDir), true);
      assert.equal(isMicroPythonWorkspaceFolder(bootPyDir, env.typingsRootDir), true);
      assert.equal(isMicroPythonWorkspaceFolder(managedStubDir, env.typingsRootDir), true);
      assert.equal(isMicroPythonWorkspaceFolder(managedExtraDir, env.typingsRootDir), true);
      assert.equal(isMicroPythonWorkspaceFolder(managedTypeshedDir, env.typingsRootDir), true);
      console.log("[OK] isMicroPythonWorkspaceFolder() distinguishes plain Python vs MicroPython repos.");
    } finally {
      fs.rmSync(guardBase, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpWorkspace, { recursive: true, force: true });
  }

  await bridge.disconnect();
  bridge.dispose();

  console.log("\nALL UNIVERSAL MICROPYTHON + AUTO-DETECT STUBS TESTS PASSED.");
}

main().catch((err) => {
  console.error("ENV TEST FAILED:", err);
  process.exit(1);
});
