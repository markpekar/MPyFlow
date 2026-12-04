import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as https from "node:https";
import * as path from "node:path";

export const UNIVERSAL_STUBS_PACKAGE = "micropython-stdlib-stubs";

/**
 * mpremote versions this extension has been verified against (bridge.py uses
 * mpremote internals such as SerialTransport and the private mip._install_package).
 *
 * To adopt a new mpremote release:
 *   1. Install it into .venv and run `npm test`.
 *   2. Run `node scripts/test-hardware.mjs COMx` on real boards.
 *   3. Raise MPREMOTE_TESTED_MAX_EXCLUSIVE and note it in CHANGELOG.md.
 */
export const MPREMOTE_TESTED_MIN = "1.29.0";
/** Exclusive upper bound; pre-releases of this version (e.g. 1.30.0rc0) are excluded too. */
export const MPREMOTE_TESTED_MAX_EXCLUSIVE = "1.30.0";
/** pip requirement used when installing mpremote into the managed venv. */
export const MPREMOTE_PIP_SPEC = `mpremote>=${MPREMOTE_TESTED_MIN},<${MPREMOTE_TESTED_MAX_EXCLUSIVE}`;

/** Extracts the numeric release segment, e.g. "1.30.0rc0.post101" -> [1, 30, 0]. */
function parseReleaseSegment(version: string): number[] | null {
  const m = /^\s*v?(\d+(?:\.\d+)*)/i.exec(version || "");
  if (!m) {
    return null;
  }
  return m[1].split(".").map((n) => parseInt(n, 10));
}

function compareRelease(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/**
 * True if `version` lies inside [MPREMOTE_TESTED_MIN, MPREMOTE_TESTED_MAX_EXCLUSIVE),
 * following PEP 440 ordering for pre-releases (1.30.0rc0 < 1.30.0, 1.29.0rc1 < 1.29.0).
 */
export function isMpremoteVersionTested(
  version: string,
  min = MPREMOTE_TESTED_MIN,
  maxExclusive = MPREMOTE_TESTED_MAX_EXCLUSIVE
): boolean {
  const rel = parseReleaseSegment(version);
  const minRel = parseReleaseSegment(min);
  const maxRel = parseReleaseSegment(maxExclusive);
  if (!rel || !minRel || !maxRel) {
    return false;
  }
  const suffix = version.trim().replace(/^v?\d+(?:\.\d+)*/i, "");
  const isPreRelease = /^[.\-_]?(a|alpha|b|beta|c|rc|pre|preview|dev)/i.test(suffix);

  const vsMin = compareRelease(rel, minRel);
  if (vsMin < 0 || (vsMin === 0 && isPreRelease)) {
    return false;
  }
  return compareRelease(rel, maxRel) < 0;
}

/** Returns the mpremote version installed for `pythonPath`, or null if it is not importable. */
export async function getInstalledMpremoteVersion(pythonPath: string): Promise<string | null> {
  try {
    const res = await runProcess(pythonPath, [
      "-c",
      "import mpremote\n" +
        "try:\n" +
        "    from importlib.metadata import version\n" +
        "    print(version('mpremote'))\n" +
        "except Exception:\n" +
        "    print(getattr(mpremote, '__version__', 'unknown'))\n",
    ]);
    const out = res.stdout.trim();
    return res.code === 0 && out ? out : null;
  } catch {
    return null;
  }
}

export const SUPPORTED_STUBS_PACKAGES = [
  "auto",
  "micropython-stdlib-stubs",
  "micropython-esp32-stubs",
  "micropython-esp8266-stubs",
  "micropython-rp2-stubs",
  "micropython-stm32-stubs",
  "micropython-samd-stubs",
  "micropython-unix-stubs",
] as const;

/**
 * Maps MicroPython `sys.platform` values reported by any mpremote-supported board
 * to the corresponding PyPI stubs package, with universal stdlib fallback.
 */
export function resolveStubsPackageForPlatform(platform: string): string {
  const p = (platform || "").trim().toLowerCase();
  if (p.startsWith("esp32")) {
    return "micropython-esp32-stubs";
  }
  if (p.startsWith("esp8266")) {
    return "micropython-esp8266-stubs";
  }
  if (p === "rp2" || p.startsWith("rp2040") || p.startsWith("rp2350") || p.includes("pico")) {
    return "micropython-rp2-stubs";
  }
  if (p === "pyboard" || p.startsWith("stm32")) {
    return "micropython-stm32-stubs";
  }
  if (p.startsWith("samd")) {
    return "micropython-samd-stubs";
  }
  if (p === "unix" || p === "linux" || p === "darwin") {
    return "micropython-unix-stubs";
  }
  return UNIVERSAL_STUBS_PACKAGE;
}

export interface EnvSetupOptions {
  /** Base system Python command used to bootstrap the local venv (e.g. "python", "python3", "py"). */
  basePython: string;
  /** Directory where the managed local Python venv will be created. */
  venvDir: string;
  /** Root directory holding per-port typings subdirectories (e.g. <root>/<stubsPackage>). */
  typingsRootDir: string;
  /** PyPI package name for MicroPython stubs, or "auto" for universal + auto-detect on connect. */
  stubsPackage: string;
  /** If true (default), auto-download standalone Python via uv when no system Python 3 + venv is found. */
  autoDownloadPython?: boolean;
  /** Force reinstall even if marker/packages already exist. */
  force?: boolean;
  /** Progress/log callback. */
  onLog?: (message: string) => void;
}

export interface ManagedEnvironment {
  venvDir: string;
  pythonPath: string;
  typingsRootDir: string;
  stubsDir: string;
  stubsPackage: string;
  createdNow: boolean;
}

interface EnvMarker {
  version: number;
  createdAt: string;
}

interface StubsMarker {
  version: number;
  stubsPackage: string;
  installedAt: string;
}

const MARKER_VERSION = 2;

export function getVenvPythonPath(venvDir: string): string {
  return process.platform === "win32"
    ? path.join(venvDir, "Scripts", "python.exe")
    : path.join(venvDir, "bin", "python");
}

/**
 * Fast, synchronous check for an already-installed managed Python venv on disk.
 * Never spawns processes or downloads anything — safe for instant startup device checks.
 */
export function getExistingManagedEnvironment(
  venvDir: string,
  typingsRootDir: string,
  stubsPackage: string
): ManagedEnvironment | null {
  const pythonPath = getVenvPythonPath(venvDir);
  if (!fs.existsSync(pythonPath)) {
    return null;
  }
  const resolvedPkg = stubsPackage === "auto" ? UNIVERSAL_STUBS_PACKAGE : stubsPackage;
  const stubsDir = path.join(typingsRootDir, resolvedPkg);
  return {
    venvDir,
    pythonPath,
    typingsRootDir,
    stubsDir,
    stubsPackage: resolvedPkg,
    createdNow: false,
  };
}

function runProcess(
  command: string,
  args: string[],
  onLog?: (line: string) => void
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8");
      stdout += text;
      if (onLog) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) {
            onLog(line);
          }
        }
      }
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8");
      stderr += text;
      if (onLog) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) {
            onLog(line);
          }
        }
      }
    });

    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/**
 * Finds a working system Python executable capable of running `python -m venv`.
 * Returns null if no suitable system Python is installed.
 */
export async function findBasePython(preferred: string): Promise<string | null> {
  const candidates =
    process.platform === "win32"
      ? [preferred, "python", "py", "python3"]
      : [preferred, "python3", "python"];

  const unique = [...new Set(candidates.filter(Boolean))];
  for (const cmd of unique) {
    try {
      const res = await runProcess(cmd, ["-c", "import sys, venv; print(sys.executable)"]);
      if (res.code === 0 && res.stdout.trim()) {
        return cmd;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function getUvReleaseAsset(): { url: string; archiveName: string; isZip: boolean } {
  const platform = process.platform;
  const arch = process.arch;

  if (platform === "win32") {
    const target = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
    return {
      url: `https://github.com/astral-sh/uv/releases/latest/download/uv-${target}.zip`,
      archiveName: `uv-${target}.zip`,
      isZip: true,
    };
  }
  if (platform === "darwin") {
    const target = arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
    return {
      url: `https://github.com/astral-sh/uv/releases/latest/download/uv-${target}.tar.gz`,
      archiveName: `uv-${target}.tar.gz`,
      isZip: false,
    };
  }
  const target = arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
  return {
    url: `https://github.com/astral-sh/uv/releases/latest/download/uv-${target}.tar.gz`,
    archiveName: `uv-${target}.tar.gz`,
    isZip: false,
  };
}

function downloadFile(
  url: string,
  destPath: string,
  maxRedirects = 5,
  timeoutMs = 30000
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { "User-Agent": "esp-mpremote-vscode" } },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location &&
          maxRedirects > 0
        ) {
          res.resume();
          downloadFile(res.headers.location, destPath, maxRedirects - 1, timeoutMs).then(
            resolve,
            reject
          );
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
          return;
        }
        const out = fs.createWriteStream(destPath);
        res.pipe(out);
        out.on("finish", () => out.close(() => resolve()));
        out.on("error", (err) => reject(err));
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms downloading ${url}`));
    });
    req.on("error", reject);
  });
}

function findFileRecursive(dir: string, targetName: string): string | null {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, targetName);
      if (found) {
        return found;
      }
    } else if (entry.name.toLowerCase() === targetName.toLowerCase()) {
      return full;
    }
  }
  return null;
}

/**
 * Finds an existing `uv` binary or downloads it into `<storageRoot>/bin/`
 * so we can bootstrap a standalone Python 3.12 venv without system Python or admin rights.
 */
export async function ensureUvBinary(
  storageRoot: string,
  onLog?: (message: string) => void
): Promise<string> {
  const log = onLog ?? (() => {});
  const exeName = process.platform === "win32" ? "uv.exe" : "uv";

  // 1. Check if uv is already on PATH
  try {
    const check = await runProcess("uv", ["--version"]);
    if (check.code === 0) {
      log(`[env] Found system uv: ${check.stdout.trim()}`);
      return "uv";
    }
  } catch {
    // not on PATH
  }

  // 2. Check our managed bin folder
  const binDir = path.join(storageRoot, "bin");
  const managedUv = path.join(binDir, exeName);
  if (fs.existsSync(managedUv)) {
    return managedUv;
  }

  // 3. Download official uv binary
  fs.mkdirSync(binDir, { recursive: true });
  const asset = getUvReleaseAsset();
  const archivePath = path.join(binDir, asset.archiveName);
  const extractDir = path.join(binDir, "_uv_extract");
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });

  log(`[env] No system Python found. Downloading standalone bootstrapper (${asset.archiveName})...`);
  await downloadFile(asset.url, archivePath);

  if (asset.isZip) {
    const unzip = await runProcess("powershell", [
      "-NoProfile",
      "-Command",
      `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
    ]);
    if (unzip.code !== 0) {
      throw new Error(`Failed to extract uv archive: ${unzip.stderr}`);
    }
  } else {
    const untar = await runProcess("tar", ["-xzf", archivePath, "-C", extractDir]);
    if (untar.code !== 0) {
      throw new Error(`Failed to extract uv archive: ${untar.stderr}`);
    }
  }

  const foundExe = findFileRecursive(extractDir, exeName);
  if (!foundExe) {
    throw new Error(`Downloaded uv archive did not contain ${exeName}`);
  }
  fs.copyFileSync(foundExe, managedUv);
  if (process.platform !== "win32") {
    fs.chmodSync(managedUv, 0o755);
  }
  fs.rmSync(archivePath, { force: true });
  fs.rmSync(extractDir, { recursive: true, force: true });

  log(`[env] Standalone uv ready at ${managedUv}`);
  return managedUv;
}

/**
 * Ensures a specific MicroPython stubs package is installed in its isolated folder
 * `<typingsRootDir>/<stubsPackage>`. Switching between different boards is cached and clean.
 */
export async function ensureStubsPackage(
  pythonPath: string,
  typingsRootDir: string,
  stubsPackage: string,
  force = false,
  onLog?: (message: string) => void
): Promise<{ stubsDir: string; stubsPackage: string; installedNow: boolean }> {
  const log = onLog ?? (() => {});
  const resolvedPkg = stubsPackage === "auto" ? UNIVERSAL_STUBS_PACKAGE : stubsPackage;
  const stubsDir = path.join(typingsRootDir, resolvedPkg);
  const markerPath = path.join(stubsDir, ".stubs-marker.json");

  if (!force && fs.existsSync(markerPath)) {
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, "utf-8")) as StubsMarker;
      if (marker.version === MARKER_VERSION && marker.stubsPackage === resolvedPkg) {
        log(`[env] Using cached MicroPython stubs '${resolvedPkg}' at ${stubsDir}`);
        return { stubsDir, stubsPackage: resolvedPkg, installedNow: false };
      }
    } catch {
      // fall through and reinstall
    }
  }

  fs.mkdirSync(stubsDir, { recursive: true });
  log(`[env] Installing MicroPython stubs '${resolvedPkg}' into ${stubsDir}...`);
  const res = await runProcess(
    pythonPath,
    [
      "-m",
      "pip",
      "install",
      "--upgrade",
      "--no-user",
      "--disable-pip-version-check",
      "--target",
      stubsDir,
      resolvedPkg,
    ],
    log
  );
  if (res.code !== 0) {
    throw new Error(
      `Failed to install MicroPython stubs '${resolvedPkg}' (exit ${res.code}): ${res.stderr}`
    );
  }

  const marker: StubsMarker = {
    version: MARKER_VERSION,
    stubsPackage: resolvedPkg,
    installedAt: new Date().toISOString(),
  };
  fs.writeFileSync(markerPath, JSON.stringify(marker, null, 2), "utf-8");

  return { stubsDir, stubsPackage: resolvedPkg, installedNow: true };
}

/**
 * Fast, read-only check for an already-installed managed local Python venv.
 * Never downloads Python, never runs pip, and never modifies disk.
 */
export function detectExistingManagedEnvironment(
  venvDir: string,
  typingsRootDir: string,
  stubsPackage: string
): ManagedEnvironment | null {
  const pythonPath = getVenvPythonPath(venvDir);
  const markerPath = path.join(venvDir, ".esp-mpremote-env.json");
  if (!fs.existsSync(pythonPath) || !fs.existsSync(markerPath)) {
    return null;
  }
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf-8")) as EnvMarker;
    if (marker.version !== MARKER_VERSION) {
      return null;
    }
  } catch {
    return null;
  }

  const resolvedPkg = stubsPackage === "auto" ? UNIVERSAL_STUBS_PACKAGE : stubsPackage;
  const stubsDir = path.join(typingsRootDir, resolvedPkg);
  return {
    venvDir,
    pythonPath,
    typingsRootDir,
    stubsDir,
    stubsPackage: resolvedPkg,
    createdNow: false,
  };
}

/**
 * Ensures an isolated local Python venv exists with `mpremote` and initial MicroPython stubs installed.
 */
export async function ensureManagedEnvironment(
  options: EnvSetupOptions
): Promise<ManagedEnvironment> {
  const log = options.onLog ?? (() => {});
  const pythonPath = getVenvPythonPath(options.venvDir);
  const markerPath = path.join(options.venvDir, ".esp-mpremote-env.json");

  let venvReady = false;
  if (!options.force && fs.existsSync(pythonPath) && fs.existsSync(markerPath)) {
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, "utf-8")) as EnvMarker;
      if (marker.version === MARKER_VERSION) {
        const installed = await getInstalledMpremoteVersion(pythonPath);
        if (installed && isMpremoteVersionTested(installed)) {
          venvReady = true;
        } else if (installed) {
          log(
            `[env] mpremote ${installed} is outside the tested range ` +
              `(${MPREMOTE_PIP_SPEC}); reinstalling tested version...`
          );
        }
      }
    } catch {
      venvReady = false;
    }
  }

  let createdNow = false;
  if (!venvReady) {
    const storageRoot = path.dirname(options.venvDir);
    fs.mkdirSync(storageRoot, { recursive: true });
    if (options.force || !fs.existsSync(pythonPath)) {
      const basePy = await findBasePython(options.basePython);
      if (basePy) {
        log(`[env] Creating local Python venv at ${options.venvDir} using '${basePy}'...`);
        const venvRes = await runProcess(basePy, ["-m", "venv", options.venvDir], log);
        if (venvRes.code !== 0) {
          throw new Error(`Failed to create Python venv (exit ${venvRes.code}): ${venvRes.stderr}`);
        }
      } else if (options.autoDownloadPython !== false) {
        const uvBin = await ensureUvBinary(storageRoot, log);
        log(`[env] Creating standalone Python 3.12 venv at ${options.venvDir} via uv...`);
        const uvRes = await runProcess(
          uvBin,
          ["venv", "--python", "3.12", "--seed", options.venvDir],
          log
        );
        if (uvRes.code !== 0) {
          throw new Error(
            `Failed to create standalone Python venv via uv (exit ${uvRes.code}): ${uvRes.stderr}`
          );
        }
      } else {
        throw new Error(
          "No working Python 3 with 'venv' found and 'espMpremote.autoDownloadPython' is disabled. " +
            "Install Python 3.10+ or enable autoDownloadPython."
        );
      }
    }

    log(`[env] Installing mpremote (${MPREMOTE_PIP_SPEC}) into local Python venv...`);
    const mpRes = await runProcess(
      pythonPath,
      ["-m", "pip", "install", "--upgrade", "--disable-pip-version-check", MPREMOTE_PIP_SPEC],
      log
    );
    if (mpRes.code !== 0) {
      throw new Error(`Failed to install mpremote (exit ${mpRes.code}): ${mpRes.stderr}`);
    }

    const marker: EnvMarker = {
      version: MARKER_VERSION,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(markerPath, JSON.stringify(marker, null, 2), "utf-8");
    createdNow = true;
  } else {
    log(`[env] Using existing local Python environment: ${pythonPath}`);
  }

  const stubs = await ensureStubsPackage(
    pythonPath,
    options.typingsRootDir,
    options.stubsPackage,
    Boolean(options.force),
    log
  );

  log(`[env] Local Python & MicroPython stubs ('${stubs.stubsPackage}') ready.`);
  return {
    venvDir: options.venvDir,
    pythonPath,
    typingsRootDir: options.typingsRootDir,
    stubsDir: stubs.stubsDir,
    stubsPackage: stubs.stubsPackage,
    createdNow: createdNow || stubs.installedNow,
  };
}
