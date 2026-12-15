import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";

export type FlashMethod = "esptool" | "uf2";
export type BoardFamily = "esp" | "rp2";

export interface FirmwareBoardProfile {
  id: string;
  label: string;
  family: BoardFamily;
  method: FlashMethod;
  esptoolChip?: string;
  flashOffset?: string;
  fileExtension: ".bin" | ".uf2";
  description: string;
}

export const FIRMWARE_BOARDS: FirmwareBoardProfile[] = [
  {
    id: "ESP32_GENERIC",
    label: "ESP32 (Generic)",
    family: "esp",
    method: "esptool",
    esptoolChip: "esp32",
    flashOffset: "0x1000",
    fileExtension: ".bin",
    description: "Classic ESP32 DevKit / WROOM / WROVER (offset 0x1000)",
  },
  {
    id: "ESP32_GENERIC_S3",
    label: "ESP32-S3",
    family: "esp",
    method: "esptool",
    esptoolChip: "esp32s3",
    flashOffset: "0x0",
    fileExtension: ".bin",
    description: "ESP32-S3 DevKit / N8R8 / N16R8 (offset 0x0)",
  },
  {
    id: "ESP32_GENERIC_S2",
    label: "ESP32-S2",
    family: "esp",
    method: "esptool",
    esptoolChip: "esp32s2",
    flashOffset: "0x1000",
    fileExtension: ".bin",
    description: "ESP32-S2 / Mini / FeatherS2 (offset 0x1000)",
  },
  {
    id: "ESP32_GENERIC_C3",
    label: "ESP32-C3",
    family: "esp",
    method: "esptool",
    esptoolChip: "esp32c3",
    flashOffset: "0x0",
    fileExtension: ".bin",
    description: "ESP32-C3 RISC-V / SuperMini (offset 0x0)",
  },
  {
    id: "ESP32_GENERIC_C6",
    label: "ESP32-C6",
    family: "esp",
    method: "esptool",
    esptoolChip: "esp32c6",
    flashOffset: "0x0",
    fileExtension: ".bin",
    description: "ESP32-C6 Wi-Fi 6 / Zigbee / Thread (offset 0x0)",
  },
  {
    id: "ESP8266_GENERIC",
    label: "ESP8266",
    family: "esp",
    method: "esptool",
    esptoolChip: "esp8266",
    flashOffset: "0x0",
    fileExtension: ".bin",
    description: "ESP8266 / NodeMCU / D1 Mini (offset 0x0)",
  },
  {
    id: "RPI_PICO",
    label: "Raspberry Pi Pico",
    family: "rp2",
    method: "uf2",
    fileExtension: ".uf2",
    description: "RP2040 (BOOTSEL UF2 mass-storage drive)",
  },
  {
    id: "RPI_PICO_W",
    label: "Raspberry Pi Pico W",
    family: "rp2",
    method: "uf2",
    fileExtension: ".uf2",
    description: "RP2040 + Wi-Fi/BLE (BOOTSEL UF2 mass-storage drive)",
  },
  {
    id: "RPI_PICO2",
    label: "Raspberry Pi Pico 2",
    family: "rp2",
    method: "uf2",
    fileExtension: ".uf2",
    description: "RP2350 (BOOTSEL UF2 mass-storage drive)",
  },
  {
    id: "RPI_PICO2_W",
    label: "Raspberry Pi Pico 2 W",
    family: "rp2",
    method: "uf2",
    fileExtension: ".uf2",
    description: "RP2350 + Wi-Fi/BLE (BOOTSEL UF2 mass-storage drive)",
  },
];

export interface FirmwareRelease {
  version: string;
  date: string;
  filename: string;
  url: string;
  variant?: string;
  isPreview: boolean;
}

export interface DetectedEspChip {
  chip: string;
  boardId: string;
  rawName: string;
}

export interface Uf2Drive {
  mountPath: string;
  label: string;
  model?: string;
  boardHint?: string;
}

function runCommand(
  command: string,
  args: string[],
  onLine?: (line: string) => void
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    const forward = (chunk: Buffer, isErr: boolean) => {
      const text = chunk.toString("utf-8");
      if (isErr) {
        stderr += text;
      } else {
        stdout += text;
      }
      if (onLine) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) {
            onLine(line);
          }
        }
      }
    };

    proc.stdout.on("data", (chunk: Buffer) => forward(chunk, false));
    proc.stderr.on("data", (chunk: Buffer) => forward(chunk, true));
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function fetchText(url: string, maxRedirects = 5, timeoutMs = 15000): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { "User-Agent": "mpyflow-vscode" } },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location &&
          maxRedirects > 0
        ) {
          const nextUrl = new URL(res.headers.location, url).toString();
          res.resume();
          fetchText(nextUrl, maxRedirects - 1, timeoutMs).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} fetching ${url}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
        res.on("error", reject);
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms fetching ${url}`));
    });
    req.on("error", reject);
  });
}

/**
 * Parse micropython.org board download HTML into sorted FirmwareRelease entries,
 * filtering strictly by `board.fileExtension` and `${board.id}-` prefix.
 */
export function parseMicroPythonDownloadHtml(
  html: string,
  board: FirmwareBoardProfile,
  includePreview = false
): FirmwareRelease[] {
  const re = /\/resources\/firmware\/([^"'\s<>]+)/g;
  const seen = new Set<string>();
  const releases: FirmwareRelease[] = [];

  for (const match of html.matchAll(re)) {
    const rawRelPath = match[1];
    const filename = path.posix.basename(rawRelPath);
    if (seen.has(filename)) {
      continue;
    }
    if (!filename.startsWith(`${board.id}-`) || !filename.endsWith(board.fileExtension)) {
      continue;
    }
    seen.add(filename);

    const stem = filename.slice(board.id.length + 1, -board.fileExtension.length);
    const metaMatch = /^(?:(.+?)-)?(\d{8})-(v\d+\.\d+\.\d+(?:[.-].+)?)$/.exec(stem);
    const variant = metaMatch?.[1] || undefined;
    const date = metaMatch?.[2] || "";
    const version = metaMatch?.[3] || stem;
    const isPreview = /preview/i.test(filename);

    releases.push({
      version,
      date,
      filename,
      url: `https://micropython.org/resources/firmware/${rawRelPath}`,
      variant,
      isPreview,
    });
  }

  const stable = releases.filter((r) => !r.isPreview);
  const filtered = !includePreview && stable.length > 0 ? stable : releases;

  filtered.sort((a, b) => {
    const aHasVar = a.variant ? 1 : 0;
    const bHasVar = b.variant ? 1 : 0;
    if (aHasVar !== bHasVar) {
      return aHasVar - bHasVar;
    }
    if (a.date !== b.date) {
      return b.date.localeCompare(a.date);
    }
    return b.version.localeCompare(a.version);
  });

  return filtered.slice(0, 12);
}

export async function fetchBoardReleases(
  board: FirmwareBoardProfile,
  timeoutMs = 15000
): Promise<FirmwareRelease[]> {
  const url = `https://micropython.org/download/${board.id}/`;
  const html = await fetchText(url, 5, timeoutMs);
  return parseMicroPythonDownloadHtml(html, board, false);
}

export function downloadFirmwareFile(
  url: string,
  destPath: string,
  onProgress?: (downloaded: number, total: number | null) => void,
  timeoutMs = 60000,
  maxRedirects = 5
): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const partPath = `${destPath}.part`;

    const req = https.get(
      url,
      { headers: { "User-Agent": "mpyflow-vscode" } },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location &&
          maxRedirects > 0
        ) {
          const nextUrl = new URL(res.headers.location, url).toString();
          res.resume();
          downloadFirmwareFile(nextUrl, destPath, onProgress, timeoutMs, maxRedirects - 1).then(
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

        const totalHeader = res.headers["content-length"];
        const total = totalHeader ? parseInt(totalHeader, 10) : null;
        let downloaded = 0;

        const out = fs.createWriteStream(partPath);
        res.on("data", (chunk: Buffer) => {
          downloaded += chunk.length;
          onProgress?.(downloaded, Number.isFinite(total) ? total : null);
        });
        res.pipe(out);
        out.on("finish", () => {
          out.close((closeErr) => {
            if (closeErr) {
              fs.rmSync(partPath, { force: true });
              reject(closeErr);
              return;
            }
            try {
              fs.renameSync(partPath, destPath);
              resolve();
            } catch (renameErr) {
              fs.rmSync(partPath, { force: true });
              reject(renameErr);
            }
          });
        });
        out.on("error", (err) => {
          fs.rmSync(partPath, { force: true });
          reject(err);
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms downloading ${url}`));
    });
    req.on("error", (err) => {
      fs.rmSync(partPath, { force: true });
      reject(err);
    });
  });
}

export async function isEsptoolInstalled(pythonPath: string): Promise<boolean> {
  try {
    const res = await runCommand(pythonPath, ["-c", "import esptool; print('OK')"]);
    return res.code === 0 && res.stdout.includes("OK");
  } catch {
    return false;
  }
}

export async function ensureEsptool(
  pythonPath: string,
  onLog?: (line: string) => void
): Promise<{ installedNow: boolean }> {
  if (await isEsptoolInstalled(pythonPath)) {
    return { installedNow: false };
  }
  onLog?.("[flasher] Installing esptool into local Python environment...");
  const res = await runCommand(
    pythonPath,
    ["-m", "pip", "install", "--upgrade", "--disable-pip-version-check", "esptool"],
    onLog
  );
  if (res.code !== 0) {
    throw new Error(`Failed to install esptool (exit ${res.code}): ${res.stderr || res.stdout}`);
  }
  return { installedNow: true };
}

const ESP_CHIP_MATCHERS: Array<{ pattern: RegExp; chip: string; boardId: string; rawName: string }> = [
  { pattern: /\bESP32-S3\b/i, chip: "esp32s3", boardId: "ESP32_GENERIC_S3", rawName: "ESP32-S3" },
  { pattern: /\bESP32-S2\b/i, chip: "esp32s2", boardId: "ESP32_GENERIC_S2", rawName: "ESP32-S2" },
  { pattern: /\bESP32-C3\b/i, chip: "esp32c3", boardId: "ESP32_GENERIC_C3", rawName: "ESP32-C3" },
  { pattern: /\bESP32-C6\b/i, chip: "esp32c6", boardId: "ESP32_GENERIC_C6", rawName: "ESP32-C6" },
  { pattern: /\bESP8266\b/i, chip: "esp8266", boardId: "ESP8266_GENERIC", rawName: "ESP8266" },
  { pattern: /\bESP32\b/i, chip: "esp32", boardId: "ESP32_GENERIC", rawName: "ESP32" },
];

export function parseEsptoolChipOutput(output: string): DetectedEspChip | null {
  const relevantLines = output
    .split(/\r?\n/)
    .filter((l) => /Detecting chip type|Chip is/i.test(l))
    .join("\n");
  const haystack = relevantLines || output;
  for (const m of ESP_CHIP_MATCHERS) {
    if (m.pattern.test(haystack)) {
      return { chip: m.chip, boardId: m.boardId, rawName: m.rawName };
    }
  }
  return null;
}

export function parseEsptoolProgress(line: string): number | null {
  const match = /\((\d{1,3})\s*%\)/.exec(line);
  if (!match) {
    return null;
  }
  const pct = parseInt(match[1], 10);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
    return null;
  }
  return pct;
}

export function buildEsptoolEraseArgs(port: string, chip: string): string[] {
  return ["-m", "esptool", "--chip", chip, "--port", port, "erase_flash"];
}

export function buildEsptoolWriteArgs(
  port: string,
  chip: string,
  offset: string,
  binPath: string,
  baudrate = 460800
): string[] {
  return [
    "-m",
    "esptool",
    "--chip",
    chip,
    "--port",
    port,
    "--baud",
    String(baudrate),
    "write_flash",
    "-z",
    offset,
    binPath,
  ];
}

export async function detectEspChip(
  pythonPath: string,
  port: string,
  onLog?: (line: string) => void
): Promise<DetectedEspChip | null> {
  const res = await runCommand(pythonPath, ["-m", "esptool", "--port", port, "chip_id"], onLog);
  const combined = `${res.stdout}\n${res.stderr}`;
  if (res.code !== 0) {
    return parseEsptoolChipOutput(combined);
  }
  return parseEsptoolChipOutput(combined);
}

export interface FlashEspOptions {
  pythonPath: string;
  port: string;
  chip: string;
  offset: string;
  binPath: string;
  eraseFlash: boolean;
  baudrate?: number;
  onLog?: (line: string) => void;
  onProgress?: (pct: number, stage: string) => void;
}

export async function flashEspFirmware(options: FlashEspOptions): Promise<void> {
  const {
    pythonPath,
    port,
    chip,
    offset,
    binPath,
    eraseFlash,
    baudrate = 460800,
    onLog,
    onProgress,
  } = options;

  if (eraseFlash) {
    onProgress?.(0, "Erasing flash...");
    const eraseRes = await runCommand(pythonPath, buildEsptoolEraseArgs(port, chip), onLog);
    if (eraseRes.code !== 0) {
      throw new Error(
        `esptool erase_flash failed (exit ${eraseRes.code}): ${eraseRes.stderr || eraseRes.stdout}`
      );
    }
  }

  onProgress?.(0, `Writing firmware at ${offset}...`);
  const writeRes = await runCommand(
    pythonPath,
    buildEsptoolWriteArgs(port, chip, offset, binPath, baudrate),
    (line) => {
      onLog?.(line);
      const pct = parseEsptoolProgress(line);
      if (pct !== null) {
        onProgress?.(pct, `Flashing ${pct}%...`);
      }
    }
  );
  if (writeRes.code !== 0) {
    throw new Error(
      `esptool write_flash failed (exit ${writeRes.code}): ${writeRes.stderr || writeRes.stdout}`
    );
  }
}

function defaultUf2CandidateRoots(): string[] {
  const roots: string[] = [];
  if (process.platform === "win32") {
    for (let code = 68; code <= 90; code++) {
      roots.push(`${String.fromCharCode(code)}:\\`);
    }
    return roots;
  }
  const parents =
    process.platform === "darwin"
      ? ["/Volumes"]
      : [
          `/media/${os.userInfo().username}`,
          `/run/media/${os.userInfo().username}`,
          "/media",
          "/mnt",
        ];
  for (const parent of parents) {
    try {
      for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          roots.push(path.join(parent, entry.name));
        }
      }
    } catch {
      // directory absent or inaccessible
    }
  }
  return roots;
}

/**
 * Scan mounted volumes for UF2 bootloader drives containing `INFO_UF2.TXT`.
 */
export function detectUf2Drives(candidateRoots?: string[]): Uf2Drive[] {
  const roots = candidateRoots ?? defaultUf2CandidateRoots();
  const drives: Uf2Drive[] = [];

  for (const root of roots) {
    try {
      const infoPath = path.join(root, "INFO_UF2.TXT");
      if (!fs.existsSync(infoPath)) {
        continue;
      }
      const txt = fs.readFileSync(infoPath, "utf-8");
      const modelMatch = /^Model:\s*(.+)$/im.exec(txt);
      const boardIdMatch = /^Board-ID:\s*(.+)$/im.exec(txt);
      const model = modelMatch?.[1]?.trim();
      const boardId = boardIdMatch?.[1]?.trim();
      const combined = `${model ?? ""} ${boardId ?? ""}`;
      let boardHint: string | undefined;
      if (/RP2350|Pico 2/i.test(combined)) {
        boardHint = "RPI_PICO2";
      } else if (/RP2040|RPI-RP2|Pico/i.test(combined)) {
        boardHint = "RPI_PICO";
      }
      const label = path.basename(root.replace(/[\\/]+$/, "")) || root;
      drives.push({ mountPath: root, label, model, boardHint });
    } catch {
      // ignore unmounted / unreadable drives
    }
  }

  return drives;
}

/**
 * Copy a `.uf2` firmware image onto a verified BOOTSEL UF2 drive (`INFO_UF2.TXT` present).
 */
export function flashUf2ToDrive(uf2Path: string, mountPath: string): string {
  if (!fs.existsSync(uf2Path)) {
    throw new Error(`UF2 firmware file does not exist: ${uf2Path}`);
  }
  const infoPath = path.join(mountPath, "INFO_UF2.TXT");
  if (!fs.existsSync(infoPath)) {
    throw new Error(
      `Target path '${mountPath}' is not a UF2 bootloader drive (missing INFO_UF2.TXT).`
    );
  }
  const destPath = path.join(mountPath, path.basename(uf2Path));
  fs.copyFileSync(uf2Path, destPath);
  return destPath;
}
