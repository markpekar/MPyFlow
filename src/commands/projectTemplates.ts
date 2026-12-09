import * as fs from "node:fs";
import * as path from "node:path";

export interface ProjectTemplate {
  id: string;
  label: string;
  description: string;
  detail: string;
  bootPy: string;
  mainPy: string;
}

const DEFAULT_MPYIGNORE = [
  "# MPyFlow project sync ignore rules",
  ".git",
  ".vscode",
  ".venv",
  "venv",
  "node_modules",
  "__pycache__",
  "dist",
  ".pytest_cache",
  ".mypy_cache",
  ".gitignore",
  ".mpyignore",
  "*.pyc",
  "",
].join("\n");

const DEFAULT_BOOT_PY = [
  "# boot.py -- executed on every power-up or hard reset",
  "import gc",
  "",
  "gc.collect()",
  "",
].join("\n");

export const PROJECT_TEMPLATES: ProjectTemplate[] = [
  {
    id: "blank",
    label: "$(file-code) Blank Project",
    description: "Minimal boot.py, main.py, and .mpyignore",
    detail: "Clean starting point with board memory summary in main.py",
    bootPy: DEFAULT_BOOT_PY,
    mainPy: [
      "import gc",
      "import sys",
      "",
      "gc.collect()",
      "print(\"MPyFlow ready on\", sys.platform, \"| free RAM:\", gc.mem_free(), \"bytes\")",
      "",
    ].join("\n"),
  },
  {
    id: "blink",
    label: "$(lightbulb) LED Blink",
    description: "Toggle an onboard LED pin in a loop",
    detail: "Uses machine.Pin and time.sleep_ms (adjust pin number for your board)",
    bootPy: DEFAULT_BOOT_PY,
    mainPy: [
      "from machine import Pin",
      "import time",
      "",
      "LED_PIN = 2  # ESP32 DevKit: 2, Pico: 'LED', Pico W: 'LED'",
      "led = Pin(LED_PIN, Pin.OUT)",
      "",
      "while True:",
      "    led.value(not led.value())",
      "    print(\"LED:\", led.value())",
      "    time.sleep_ms(500)",
      "",
    ].join("\n"),
  },
  {
    id: "wifi",
    label: "$(radio-tower) Wi-Fi Station",
    description: "Connect ESP32 / Pico W to a Wi-Fi network",
    detail: "Non-blocking deadline loop with network.WLAN(network.STA_IF)",
    bootPy: DEFAULT_BOOT_PY,
    mainPy: [
      "import network",
      "import time",
      "",
      "WIFI_SSID = \"YOUR_SSID\"",
      "WIFI_PASSWORD = \"YOUR_PASSWORD\"",
      "",
      "def connect_wifi(ssid, password, timeout_ms=15000):",
      "    wlan = network.WLAN(network.STA_IF)",
      "    wlan.active(True)",
      "    if not wlan.isconnected():",
      "        print(\"Connecting to\", ssid, \"...\")",
      "        wlan.connect(ssid, password)",
      "        deadline = time.ticks_add(time.ticks_ms(), timeout_ms)",
      "        while not wlan.isconnected() and time.ticks_diff(deadline, time.ticks_ms()) > 0:",
      "            time.sleep_ms(250)",
      "    if wlan.isconnected():",
      "        print(\"Wi-Fi connected:\", wlan.ifconfig())",
      "    else:",
      "        print(\"Wi-Fi connection timed out\")",
      "    return wlan",
      "",
      "connect_wifi(WIFI_SSID, WIFI_PASSWORD)",
      "",
    ].join("\n"),
  },
  {
    id: "i2c-scanner",
    label: "$(circuit-board) I2C Bus Scanner",
    description: "Scan I2C bus and list connected sensor addresses",
    detail: "Uses machine.I2C (defaults to bus 0, SCL=22, SDA=21)",
    bootPy: DEFAULT_BOOT_PY,
    mainPy: [
      "from machine import I2C, Pin",
      "",
      "i2c = I2C(0, scl=Pin(22), sda=Pin(21), freq=400000)",
      "devices = i2c.scan()",
      "",
      "if devices:",
      "    print(\"Found I2C devices:\", [hex(addr) for addr in devices])",
      "else:",
      "    print(\"No I2C devices found. Check wiring, pull-ups, and SCL/SDA pins.\")",
      "",
    ].join("\n"),
  },
  {
    id: "asyncio",
    label: "$(sync) Asyncio Tasks",
    description: "Concurrent cooperative multitasking with asyncio",
    detail: "Works on both modern asyncio and legacy uasyncio firmware",
    bootPy: DEFAULT_BOOT_PY,
    mainPy: [
      "try:",
      "    import asyncio",
      "except ImportError:",
      "    import uasyncio as asyncio",
      "",
      "async def heartbeat(interval_ms):",
      "    count = 0",
      "    while True:",
      "        count += 1",
      "        print(\"heartbeat #\", count)",
      "        await asyncio.sleep_ms(interval_ms)",
      "",
      "async def sensor_poll(interval_ms):",
      "    while True:",
      "        print(\"polling sensor...\")",
      "        await asyncio.sleep_ms(interval_ms)",
      "",
      "async def main():",
      "    await asyncio.gather(heartbeat(1000), sensor_poll(2500))",
      "",
      "asyncio.run(main())",
      "",
    ].join("\n"),
  },
];

export function scaffoldMicroPythonProject(
  targetDir: string,
  templateId: string,
  overwriteMain = false
): { created: string[]; skipped: string[] } {
  const template =
    PROJECT_TEMPLATES.find((t) => t.id === templateId) ?? PROJECT_TEMPLATES[0];

  fs.mkdirSync(targetDir, { recursive: true });
  const created: string[] = [];
  const skipped: string[] = [];

  const files: Array<{ name: string; content: string; allowOverwrite: boolean }> = [
    { name: ".mpyignore", content: DEFAULT_MPYIGNORE, allowOverwrite: false },
    { name: "boot.py", content: template.bootPy, allowOverwrite: false },
    { name: "main.py", content: template.mainPy, allowOverwrite: overwriteMain },
  ];

  for (const file of files) {
    const dest = path.join(targetDir, file.name);
    if (fs.existsSync(dest) && !file.allowOverwrite) {
      skipped.push(file.name);
      continue;
    }
    fs.writeFileSync(dest, file.content, "utf-8");
    created.push(file.name);
  }

  return { created, skipped };
}
