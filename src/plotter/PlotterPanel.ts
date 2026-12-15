import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { DeviceStateEvent, MpremoteBridge } from "../bridge/MpremoteBridge";
import { ExtensionLogger } from "../utils/ExtensionLogger";
import { PlotSample, PlotterStreamParser, samplesToCsv } from "./PlotterParser";

const MAX_SAMPLES = 5000;
const BATCH_INTERVAL_MS = 40;
const HZ_WINDOW_MS = 2000;

const DEMO_SCRIPT = [
  "import math",
  "import time",
  "",
  "t = 0.0",
  "while True:",
  "    print(\"sin:\", round(math.sin(t), 4), \"cos:\", round(math.cos(t), 4))",
  "    t += 0.15",
  "    time.sleep_ms(50)",
  "",
].join("\n");

/**
 * Manages the Live Serial Plotter WebviewPanel alongside MPyFlow Terminal.
 * Subscribes to `execOutput` and `replData` without stealing or closing the serial port.
 */
export class PlotterPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private readonly execParser = new PlotterStreamParser();
  private readonly replParser = new PlotterStreamParser();

  private samples: PlotSample[] = [];
  private channels: string[] = [];
  private channelSet = new Set<string>();
  private pendingBatch: PlotSample[] = [];
  private recentTimestamps: number[] = [];

  private paused = false;
  private autoClearOnRun = false;
  private listenersAttached = false;
  private flushTimer: NodeJS.Timeout | undefined;

  private readonly onExecOutputBound: (chunk: string) => void;
  private readonly onReplDataBound: (chunk: string) => void;
  private readonly onDeviceStateBound: (ev: DeviceStateEvent) => void;

  constructor(
    private readonly bridge: MpremoteBridge,
    private readonly logger: ExtensionLogger
  ) {
    this.onExecOutputBound = (chunk: string) => {
      const parsed = this.execParser.feed(chunk);
      if (parsed.length > 0) {
        this.pushSamples(parsed);
      }
    };
    this.onReplDataBound = (chunk: string) => {
      const parsed = this.replParser.feed(chunk);
      if (parsed.length > 0) {
        this.pushSamples(parsed);
      }
    };
    this.onDeviceStateBound = (ev: DeviceStateEvent) => {
      this.postMessage({
        type: "deviceState",
        state: ev.state,
        port: ev.port,
      });
    };
  }

  public open(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside, true);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "espMpremote.plotter",
      "MPyFlow Plotter",
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      }
    );
    this.panel = panel;
    panel.iconPath = new vscode.ThemeIcon("graph-line");
    panel.webview.html = this.buildHtml(panel.webview);

    this.attachListeners();
    this.startFlushTimer();

    panel.webview.onDidReceiveMessage((msg) => {
      void this.handleMessage(msg);
    });

    panel.onDidDispose(() => {
      this.stopFlushTimer();
      this.detachListeners();
      if (this.panel === panel) {
        this.panel = undefined;
      }
    });
  }

  public notifyRunStarted(): void {
    this.execParser.reset();
    if (this.autoClearOnRun) {
      this.clearBuffer();
      this.postMessage({ type: "cleared" });
    }
  }

  public dispose(): void {
    this.stopFlushTimer();
    this.detachListeners();
    const p = this.panel;
    this.panel = undefined;
    p?.dispose();
  }

  private attachListeners(): void {
    if (this.listenersAttached) {
      return;
    }
    this.listenersAttached = true;
    this.bridge.on("execOutput", this.onExecOutputBound);
    this.bridge.on("replData", this.onReplDataBound);
    this.bridge.on("deviceState", this.onDeviceStateBound);
  }

  private detachListeners(): void {
    if (!this.listenersAttached) {
      return;
    }
    this.listenersAttached = false;
    this.bridge.off("execOutput", this.onExecOutputBound);
    this.bridge.off("replData", this.onReplDataBound);
    this.bridge.off("deviceState", this.onDeviceStateBound);
  }

  private startFlushTimer(): void {
    if (this.flushTimer) {
      return;
    }
    this.flushTimer = setInterval(() => {
      this.flushBatch();
    }, BATCH_INTERVAL_MS);
  }

  private stopFlushTimer(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  private pushSamples(incoming: PlotSample[]): void {
    if (this.paused || incoming.length === 0) {
      return;
    }
    const now = Date.now();
    for (const sample of incoming) {
      for (const key of Object.keys(sample.values)) {
        if (!this.channelSet.has(key)) {
          this.channelSet.add(key);
          this.channels.push(key);
        }
      }
      this.samples.push(sample);
      this.pendingBatch.push(sample);
      this.recentTimestamps.push(now);
    }

    if (this.samples.length > MAX_SAMPLES) {
      this.samples.splice(0, this.samples.length - MAX_SAMPLES);
    }
    if (this.pendingBatch.length > MAX_SAMPLES) {
      this.pendingBatch.splice(0, this.pendingBatch.length - MAX_SAMPLES);
    }
    this.pruneTimestamps(now);
  }

  private pruneTimestamps(now: number): void {
    const cutoff = now - HZ_WINDOW_MS;
    while (this.recentTimestamps.length > 0 && this.recentTimestamps[0] < cutoff) {
      this.recentTimestamps.shift();
    }
  }

  private computeHz(now = Date.now()): number {
    this.pruneTimestamps(now);
    if (this.recentTimestamps.length < 2) {
      return this.recentTimestamps.length;
    }
    const spanMs = Math.max(250, now - this.recentTimestamps[0]);
    return Math.round((this.recentTimestamps.length / spanMs) * 1000);
  }

  private flushBatch(): void {
    if (!this.panel || this.pendingBatch.length === 0) {
      return;
    }
    const batch = this.pendingBatch;
    this.pendingBatch = [];
    this.postMessage({
      type: "samples",
      samples: batch,
      channels: this.channels,
      hz: this.computeHz(),
    });
  }

  private clearBuffer(): void {
    this.samples = [];
    this.channels = [];
    this.channelSet.clear();
    this.pendingBatch = [];
    this.recentTimestamps = [];
    this.execParser.reset();
    this.replParser.reset();
  }

  private postMessage(payload: Record<string, unknown>): void {
    if (!this.panel) {
      return;
    }
    void this.panel.webview.postMessage(payload);
  }

  private async handleMessage(msg: unknown): Promise<void> {
    if (!msg || typeof msg !== "object") {
      return;
    }
    const data = msg as { type?: string; value?: unknown };
    switch (data.type) {
      case "ready": {
        this.pendingBatch = [];
        this.postMessage({
          type: "init",
          state: this.bridge.connectionState,
          port: this.bridge.currentPort,
          samples: this.samples,
          channels: this.channels,
          paused: this.paused,
          autoClearOnRun: this.autoClearOnRun,
          hz: this.computeHz(),
        });
        break;
      }
      case "togglePause": {
        this.paused = !this.paused;
        if (!this.paused) {
          this.execParser.reset();
          this.replParser.reset();
        }
        this.postMessage({ type: "pauseState", paused: this.paused });
        break;
      }
      case "clear": {
        this.clearBuffer();
        this.postMessage({ type: "cleared" });
        break;
      }
      case "setAutoClear": {
        this.autoClearOnRun = Boolean(data.value);
        break;
      }
      case "exportCsv": {
        await this.exportCsv();
        break;
      }
      case "copyDemo": {
        await vscode.env.clipboard.writeText(DEMO_SCRIPT);
        vscode.window.showInformationMessage(
          "Copied MicroPython sine/cosine plotter demo script to clipboard."
        );
        break;
      }
      default:
        break;
    }
  }

  private async exportCsv(): Promise<void> {
    if (this.samples.length === 0) {
      vscode.window.showWarningMessage("No plot samples to export yet.");
      return;
    }
    const wsFolder = vscode.workspace.workspaceFolders?.[0];
    const defaultName = `mpyflow-plot-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
    const defaultUri = wsFolder
      ? vscode.Uri.file(path.join(wsFolder.uri.fsPath, defaultName))
      : undefined;

    const targetUri = await vscode.window.showSaveDialog({
      defaultUri,
      filters: { CSV: ["csv"] },
      saveLabel: "Export Plot CSV",
    });
    if (!targetUri) {
      return;
    }

    try {
      const csv = samplesToCsv(this.samples, this.channels);
      fs.writeFileSync(targetUri.fsPath, csv, "utf-8");
      this.logger.log(`[plotter] Exported ${this.samples.length} samples to ${targetUri.fsPath}`);
      vscode.window.showInformationMessage(
        `Exported ${this.samples.length} sample(s) to ${path.basename(targetUri.fsPath)}`
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Failed to export CSV: ${errMsg}`);
    }
  }

  private buildHtml(_webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <title>MPyFlow Plotter</title>
  <style>
    :root {
      color-scheme: light dark;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--vscode-editor-background, #1e1e1e);
      color: var(--vscode-editor-foreground, #d4d4d4);
      font-family: var(--vscode-font-family, system-ui, -apple-system, sans-serif);
      font-size: 12px;
    }
    .app {
      display: flex;
      flex-direction: column;
      height: 100vh;
      width: 100%;
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
      background: var(--vscode-sideBar-background, rgba(128,128,128,0.06));
    }
    .group {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 8px;
      border-radius: 999px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
      font-weight: 500;
      white-space: nowrap;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--vscode-descriptionForeground, #888);
    }
    .dot.live { background: #22c55e; }
    .dot.paused { background: #f59e0b; }
    button, select {
      background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.18));
      color: var(--vscode-button-secondaryForeground, var(--vscode-editor-foreground, #e2e8f0));
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.28));
      border-radius: 4px;
      padding: 4px 9px;
      font-size: 12px;
      cursor: pointer;
      font-family: inherit;
    }
    button:hover, select:hover {
      background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.28));
    }
    button.primary {
      background: var(--vscode-button-background, #0e639c);
      color: var(--vscode-button-foreground, #ffffff);
      border-color: transparent;
    }
    button.primary:hover {
      background: var(--vscode-button-hoverBackground, #1177bb);
    }
    label.check {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      cursor: pointer;
      color: var(--vscode-descriptionForeground, #9ca3af);
      user-select: none;
    }
    .legend {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      min-height: 32px;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
    }
    .legend-empty {
      color: var(--vscode-descriptionForeground, #888);
    }
    .ch-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      border-radius: 4px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.28));
      background: transparent;
      cursor: pointer;
      font-variant-numeric: tabular-nums;
    }
    .ch-pill.hidden-ch {
      opacity: 0.42;
      text-decoration: line-through;
    }
    .ch-swatch {
      width: 10px;
      height: 10px;
      border-radius: 2px;
      flex-shrink: 0;
    }
    .ch-stats {
      color: var(--vscode-descriptionForeground, #9ca3af);
      font-size: 11px;
    }
    .stage {
      position: relative;
      flex: 1 1 auto;
      min-height: 0;
      width: 100%;
    }
    canvas {
      display: block;
      width: 100%;
      height: 100%;
    }
    .empty-overlay {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      pointer-events: none;
    }
    .empty-card {
      pointer-events: auto;
      max-width: 460px;
      padding: 16px 18px;
      border-radius: 8px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
      background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
    }
    .empty-card h3 {
      margin: 0 0 6px 0;
      font-size: 14px;
    }
    .empty-card p {
      margin: 0 0 10px 0;
      color: var(--vscode-descriptionForeground, #9ca3af);
      line-height: 1.45;
    }
    .empty-card pre {
      margin: 0 0 12px 0;
      padding: 8px 10px;
      border-radius: 4px;
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.14));
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
      overflow-x: auto;
    }
    .tooltip {
      position: absolute;
      pointer-events: none;
      display: none;
      padding: 6px 8px;
      border-radius: 4px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.35));
      background: var(--vscode-editorWidget-background, #252526);
      color: var(--vscode-editor-foreground, #e2e8f0);
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      z-index: 10;
    }
  </style>
</head>
<body>
  <div class="app">
    <div class="toolbar">
      <div class="group">
        <span class="status-pill"><span id="statusDot" class="dot"></span><span id="statusText">Disconnected</span></span>
        <button id="pauseBtn">Pause</button>
        <button id="clearBtn">Clear</button>
      </div>
      <div class="group">
        <label class="check">Window
          <select id="windowSelect">
            <option value="50">50 pts</option>
            <option value="100">100 pts</option>
            <option value="250" selected>250 pts</option>
            <option value="500">500 pts</option>
            <option value="1000">1000 pts</option>
          </select>
        </label>
        <button id="yLockBtn" title="Toggle Auto-scale Y vs Locked Y range">Auto Y</button>
        <label class="check" title="Clear chart when starting a new script run">
          <input id="autoClearCheck" type="checkbox" />
          Auto-clear on run
        </label>
        <button id="exportBtn">Export CSV</button>
      </div>
    </div>
    <div id="legend" class="legend">
      <span class="legend-empty">Waiting for numeric print() output...</span>
    </div>
    <div id="stage" class="stage">
      <canvas id="plotCanvas"></canvas>
      <div id="tooltip" class="tooltip"></div>
      <div id="emptyOverlay" class="empty-overlay">
        <div class="empty-card">
          <h3>Live Serial Plotter</h3>
          <p>Run any MicroPython script (<strong>F5</strong>) or timer printing numbers while keeping REPL active:</p>
          <pre>print("temp:", 23.5, "hum:", 48.2)
print(120, 240, 360)
print(f"&gt;adc:{adc_val}")</pre>
          <button id="copyDemoBtn" class="primary">Copy Demo Script (sin / cos)</button>
        </div>
      </div>
    </div>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const PALETTE = [
      "#38bdf8", "#f472b6", "#4ade80", "#fbbf24",
      "#a78bfa", "#fb7185", "#2dd4bf", "#fb923c"
    ];

    const state = {
      connState: "offline",
      port: null,
      paused: false,
      autoClearOnRun: false,
      hz: 0,
      samples: [],
      channels: [],
      hiddenChannels: new Set(),
      windowSize: 250,
      lockY: false,
      lockedRange: null,
      hoverIdx: -1,
      hoverX: 0,
      hoverY: 0,
    };

    const statusDot = document.getElementById("statusDot");
    const statusText = document.getElementById("statusText");
    const pauseBtn = document.getElementById("pauseBtn");
    const clearBtn = document.getElementById("clearBtn");
    const windowSelect = document.getElementById("windowSelect");
    const yLockBtn = document.getElementById("yLockBtn");
    const autoClearCheck = document.getElementById("autoClearCheck");
    const exportBtn = document.getElementById("exportBtn");
    const copyDemoBtn = document.getElementById("copyDemoBtn");
    const legendEl = document.getElementById("legend");
    const emptyOverlay = document.getElementById("emptyOverlay");
    const stage = document.getElementById("stage");
    const canvas = document.getElementById("plotCanvas");
    const tooltip = document.getElementById("tooltip");
    const ctx = canvas.getContext("2d");

    let needsDraw = true;
    let lastLegendTs = 0;

    function colorFor(idx) {
      return PALETTE[idx % PALETTE.length];
    }

    function updateStatusUi() {
      statusDot.className = "dot";
      if (!state.port || state.connState === "offline") {
        statusText.textContent = "Disconnected";
      } else if (state.paused) {
        statusDot.classList.add("paused");
        statusText.textContent = "Paused (" + state.port + ")";
      } else {
        statusDot.classList.add("live");
        const hzLabel = state.hz > 0 ? " · " + state.hz + " Hz" : "";
        statusText.textContent = "Live (" + state.port + hzLabel + ")";
      }
      pauseBtn.textContent = state.paused ? "Resume" : "Pause";
    }

    function formatVal(v) {
      if (v === undefined || v === null || !Number.isFinite(v)) return "—";
      if (Math.abs(v) >= 1000 || Number.isInteger(v)) return String(Math.round(v * 100) / 100);
      return v.toFixed(3).replace(/\.?0+$/, "");
    }

    function renderLegend(force) {
      const now = Date.now();
      if (!force && now - lastLegendTs < 120) return;
      lastLegendTs = now;

      if (state.channels.length === 0) {
        legendEl.innerHTML = '<span class="legend-empty">Waiting for numeric print() output...</span>';
        return;
      }

      const visible = getVisibleSamples();
      const frag = document.createDocumentFragment();
      state.channels.forEach((ch, idx) => {
        let latest = null;
        let minV = Infinity;
        let maxV = -Infinity;
        for (let i = 0; i < visible.length; i++) {
          const val = visible[i].values[ch];
          if (typeof val === "number" && Number.isFinite(val)) {
            latest = val;
            if (val < minV) minV = val;
            if (val > maxV) maxV = val;
          }
        }

        const pill = document.createElement("button");
        pill.className = "ch-pill" + (state.hiddenChannels.has(ch) ? " hidden-ch" : "");
        pill.title = "Click to toggle channel visibility";
        pill.onclick = () => {
          if (state.hiddenChannels.has(ch)) state.hiddenChannels.delete(ch);
          else state.hiddenChannels.add(ch);
          renderLegend(true);
          scheduleDraw();
        };

        const swatch = document.createElement("span");
        swatch.className = "ch-swatch";
        swatch.style.background = colorFor(idx);

        const nameSpan = document.createElement("span");
        nameSpan.textContent = ch + ": " + formatVal(latest);

        const statsSpan = document.createElement("span");
        statsSpan.className = "ch-stats";
        if (Number.isFinite(minV) && Number.isFinite(maxV)) {
          statsSpan.textContent = "[" + formatVal(minV) + " .. " + formatVal(maxV) + "]";
        }

        pill.appendChild(swatch);
        pill.appendChild(nameSpan);
        pill.appendChild(statsSpan);
        frag.appendChild(pill);
      });
      legendEl.innerHTML = "";
      legendEl.appendChild(frag);
    }

    function getVisibleSamples() {
      if (state.samples.length <= state.windowSize) return state.samples;
      return state.samples.slice(state.samples.length - state.windowSize);
    }

    function computeYRange(visible) {
      if (state.lockY && state.lockedRange) {
        return state.lockedRange;
      }
      let minV = Infinity;
      let maxV = -Infinity;
      for (let i = 0; i < visible.length; i++) {
        const vals = visible[i].values;
        for (let c = 0; c < state.channels.length; c++) {
          const ch = state.channels[c];
          if (state.hiddenChannels.has(ch)) continue;
          const v = vals[ch];
          if (typeof v === "number" && Number.isFinite(v)) {
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
          }
        }
      }
      if (!Number.isFinite(minV) || !Number.isFinite(maxV)) {
        return { min: -1, max: 1 };
      }
      if (minV === maxV) {
        const pad = Math.max(1, Math.abs(minV) * 0.1);
        return { min: minV - pad, max: maxV + pad };
      }
      const pad = (maxV - minV) * 0.1;
      const range = { min: minV - pad, max: maxV + pad };
      if (state.lockY) state.lockedRange = range;
      return range;
    }

    function scheduleDraw() {
      needsDraw = true;
    }

    function resizeCanvas() {
      const rect = stage.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.floor(rect.width * dpr));
      canvas.height = Math.max(1, Math.floor(rect.height * dpr));
      scheduleDraw();
    }

    function draw() {
      if (needsDraw) {
        needsDraw = false;
        const dpr = window.devicePixelRatio || 1;
        const w = canvas.width / dpr;
        const h = canvas.height / dpr;

        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, w, h);

        const visible = getVisibleSamples();
        emptyOverlay.style.display = state.samples.length === 0 ? "flex" : "none";

        const padLeft = 56;
        const padRight = 14;
        const padTop = 14;
        const padBottom = 22;
        const plotW = Math.max(10, w - padLeft - padRight);
        const plotH = Math.max(10, h - padTop - padBottom);

        const styles = getComputedStyle(document.documentElement);
        const fg = styles.getPropertyValue("--vscode-descriptionForeground").trim() || "#9ca3af";
        const gridColor = "rgba(128, 128, 128, 0.2)";

        const yRange = computeYRange(visible);
        const ySpan = Math.max(1e-9, yRange.max - yRange.min);

        // Grid & Y labels
        ctx.font = "11px " + (styles.getPropertyValue("--vscode-font-family") || "sans-serif");
        ctx.fillStyle = fg;
        ctx.strokeStyle = gridColor;
        ctx.lineWidth = 1;
        const ticks = 4;
        for (let t = 0; t <= ticks; t++) {
          const frac = t / ticks;
          const y = padTop + frac * plotH;
          const val = yRange.max - frac * ySpan;
          ctx.beginPath();
          ctx.moveTo(padLeft, Math.round(y) + 0.5);
          ctx.lineTo(padLeft + plotW, Math.round(y) + 0.5);
          ctx.stroke();
          ctx.textAlign = "right";
          ctx.textBaseline = "middle";
          ctx.fillText(formatVal(val), padLeft - 6, y);
        }

        // Polylines
        const n = visible.length;
        if (n > 0) {
          const xFor = (i) =>
            n === 1 ? padLeft + plotW / 2 : padLeft + (i / (n - 1)) * plotW;
          const yFor = (v) => padTop + (1 - (v - yRange.min) / ySpan) * plotH;

          state.channels.forEach((ch, chIdx) => {
            if (state.hiddenChannels.has(ch)) return;
            ctx.strokeStyle = colorFor(chIdx);
            ctx.lineWidth = 1.75;
            ctx.beginPath();
            let started = false;
            for (let i = 0; i < n; i++) {
              const v = visible[i].values[ch];
              if (typeof v !== "number" || !Number.isFinite(v)) {
                started = false;
                continue;
              }
              const x = xFor(i);
              const y = yFor(v);
              if (!started) {
                ctx.moveTo(x, y);
                started = true;
              } else {
                ctx.lineTo(x, y);
              }
            }
            ctx.stroke();
          });

          // Crosshair & tooltip
          if (state.hoverIdx >= 0 && state.hoverIdx < n) {
            const hx = xFor(state.hoverIdx);
            ctx.strokeStyle = fg;
            ctx.lineWidth = 1;
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.moveTo(hx, padTop);
            ctx.lineTo(hx, padTop + plotH);
            ctx.stroke();
            ctx.setLineDash([]);

            const s = visible[state.hoverIdx];
            const lines = ["# " + (state.samples.length - n + state.hoverIdx + 1)];
            state.channels.forEach((ch, idx) => {
              if (state.hiddenChannels.has(ch)) return;
              if (s.values[ch] !== undefined) {
                lines.push(ch + ": " + formatVal(s.values[ch]));
              }
            });
            tooltip.textContent = lines.join("  |  ");
            tooltip.style.display = "block";
            const tx = Math.min(w - tooltip.offsetWidth - 8, Math.max(8, hx + 10));
            const ty = Math.max(8, Math.min(h - tooltip.offsetHeight - 8, state.hoverY - 12));
            tooltip.style.left = tx + "px";
            tooltip.style.top = ty + "px";
          } else {
            tooltip.style.display = "none";
          }
        } else {
          tooltip.style.display = "none";
        }

        ctx.restore();
      }
      requestAnimationFrame(draw);
    }

    canvas.addEventListener("mousemove", (ev) => {
      const rect = canvas.getBoundingClientRect();
      const x = ev.clientX - rect.left;
      const y = ev.clientY - rect.top;
      const visible = getVisibleSamples();
      const padLeft = 56;
      const padRight = 14;
      const plotW = Math.max(10, rect.width - padLeft - padRight);
      if (visible.length === 0 || x < padLeft || x > padLeft + plotW) {
        state.hoverIdx = -1;
      } else if (visible.length === 1) {
        state.hoverIdx = 0;
      } else {
        const frac = (x - padLeft) / plotW;
        state.hoverIdx = Math.max(0, Math.min(visible.length - 1, Math.round(frac * (visible.length - 1))));
      }
      state.hoverX = x;
      state.hoverY = y;
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", () => {
      state.hoverIdx = -1;
      tooltip.style.display = "none";
      scheduleDraw();
    });

    pauseBtn.onclick = () => vscode.postMessage({ type: "togglePause" });
    clearBtn.onclick = () => vscode.postMessage({ type: "clear" });
    exportBtn.onclick = () => vscode.postMessage({ type: "exportCsv" });
    copyDemoBtn.onclick = () => vscode.postMessage({ type: "copyDemo" });
    autoClearCheck.onchange = () => vscode.postMessage({ type: "setAutoClear", value: autoClearCheck.checked });
    windowSelect.onchange = () => {
      state.windowSize = Number(windowSelect.value) || 250;
      renderLegend(true);
      scheduleDraw();
    };
    yLockBtn.onclick = () => {
      state.lockY = !state.lockY;
      if (state.lockY) {
        state.lockedRange = computeYRange(getVisibleSamples());
        yLockBtn.textContent = "Lock Y";
        yLockBtn.classList.add("primary");
      } else {
        state.lockedRange = null;
        yLockBtn.textContent = "Auto Y";
        yLockBtn.classList.remove("primary");
      }
      scheduleDraw();
    };

    window.addEventListener("message", (ev) => {
      const msg = ev.data;
      if (!msg || !msg.type) return;
      if (msg.type === "init") {
        state.connState = msg.state || "offline";
        state.port = msg.port || null;
        state.samples = msg.samples || [];
        state.channels = msg.channels || [];
        state.paused = Boolean(msg.paused);
        state.autoClearOnRun = Boolean(msg.autoClearOnRun);
        state.hz = msg.hz || 0;
        autoClearCheck.checked = state.autoClearOnRun;
        updateStatusUi();
        renderLegend(true);
        scheduleDraw();
      } else if (msg.type === "samples") {
        if (Array.isArray(msg.samples)) {
          for (let i = 0; i < msg.samples.length; i++) {
            state.samples.push(msg.samples[i]);
          }
          if (state.samples.length > ${MAX_SAMPLES}) {
            state.samples.splice(0, state.samples.length - ${MAX_SAMPLES});
          }
        }
        if (Array.isArray(msg.channels)) {
          state.channels = msg.channels;
        }
        state.hz = msg.hz || 0;
        updateStatusUi();
        renderLegend(false);
        scheduleDraw();
      } else if (msg.type === "deviceState") {
        state.connState = msg.state || "offline";
        state.port = msg.port || null;
        if (state.connState === "offline") state.hz = 0;
        updateStatusUi();
      } else if (msg.type === "pauseState") {
        state.paused = Boolean(msg.paused);
        updateStatusUi();
      } else if (msg.type === "cleared") {
        state.samples = [];
        state.channels = [];
        state.hiddenChannels.clear();
        state.lockedRange = null;
        state.hz = 0;
        state.hoverIdx = -1;
        updateStatusUi();
        renderLegend(true);
        scheduleDraw();
      }
    });

    new ResizeObserver(resizeCanvas).observe(stage);
    resizeCanvas();
    requestAnimationFrame(draw);
    vscode.postMessage({ type: "ready" });
  </script>
</body>
</html>`;
  }
}
