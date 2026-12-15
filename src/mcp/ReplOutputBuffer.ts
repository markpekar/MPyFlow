import { MpremoteBridge } from "../bridge/MpremoteBridge";

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_SINGLE_RE = /\x1b[@-Z\\-_]/g;

/**
 * Strip ANSI/VT escape sequences from MicroPython REPL and terminal streams.
 */
export function stripAnsi(text: string): string {
  if (!text) {
    return "";
  }
  return text
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_SINGLE_RE, "");
}

export interface ReplRecentOptions {
  maxLines?: number;
  maxChars?: number;
}

export interface ReplRecentResult {
  text: string;
  totalLines: number;
  truncated: boolean;
}

/**
 * Bounded tail buffer capturing live REPL, script execution, and mip output
 * from MpremoteBridge for non-blocking AI agent inspection.
 */
export class ReplOutputBuffer {
  private buf = "";

  constructor(private readonly maxChars = 65536) {}

  public attach(bridge: MpremoteBridge): () => void {
    const onData = (chunk: string): void => {
      this.append(chunk);
    };
    bridge.on("replData", onData);
    bridge.on("execOutput", onData);
    bridge.on("mipOutput", onData);
    return () => {
      bridge.off("replData", onData);
      bridge.off("execOutput", onData);
      bridge.off("mipOutput", onData);
    };
  }

  public append(text: string): void {
    const cleaned = stripAnsi(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (!cleaned) {
      return;
    }
    this.buf += cleaned;
    if (this.buf.length > this.maxChars) {
      let sliced = this.buf.slice(this.buf.length - this.maxChars);
      const firstNl = sliced.indexOf("\n");
      if (firstNl >= 0 && firstNl < 256 && firstNl + 1 < sliced.length) {
        sliced = sliced.slice(firstNl + 1);
      }
      this.buf = sliced;
    }
  }

  public getRecent(options: ReplRecentOptions = {}): ReplRecentResult {
    const rawMaxLines = typeof options.maxLines === "number" ? Math.floor(options.maxLines) : 100;
    const maxLines = Math.min(1000, Math.max(1, Number.isFinite(rawMaxLines) ? rawMaxLines : 100));

    const rawMaxChars =
      typeof options.maxChars === "number" ? Math.floor(options.maxChars) : 32768;
    const maxChars = Math.min(
      this.maxChars,
      Math.max(256, Number.isFinite(rawMaxChars) ? rawMaxChars : 32768)
    );

    if (!this.buf) {
      return { text: "", totalLines: 0, truncated: false };
    }

    const lines = this.buf.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    const totalLines = lines.length;
    let truncated = totalLines > maxLines;
    const selected = truncated ? lines.slice(totalLines - maxLines) : lines;
    let text = selected.join("\n");

    if (text.length > maxChars) {
      text = text.slice(text.length - maxChars);
      const nl = text.indexOf("\n");
      if (nl >= 0 && nl + 1 < text.length) {
        text = text.slice(nl + 1);
      }
      truncated = true;
    }

    return { text, totalLines, truncated };
  }

  public clear(): void {
    this.buf = "";
  }

  public get size(): number {
    return this.buf.length;
  }
}
