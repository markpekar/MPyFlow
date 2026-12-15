export interface PlotSample {
  ts: number;
  values: Record<string, number>;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const NUMBER_TOKEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const NAMED_PAIR_RE =
  /([A-Za-z_][A-Za-z0-9_.\-/]*)\s*[:=]\s*(?:([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*:\s*)?([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
const SEP_RE = /(?:\s*[,;\t]\s*|\s+)/y;
const MAX_LINE_BUFFER = 16384;

/**
 * Remove ANSI terminal escape sequences from a string.
 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function parsePositionalNumbers(text: string): Record<string, number> | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  const tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
  if (tokens.length === 0) {
    return null;
  }
  const values: Record<string, number> = {};
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!NUMBER_TOKEN_RE.test(tok)) {
      return null;
    }
    const num = Number(tok);
    if (!Number.isFinite(num)) {
      return null;
    }
    values[`ch${i + 1}`] = num;
  }
  return values;
}

function parseNamedPairs(text: string): Record<string, number> | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  const values: Record<string, number> = {};
  let pos = 0;
  let count = 0;

  while (pos < trimmed.length) {
    if (count > 0) {
      SEP_RE.lastIndex = pos;
      const sepMatch = SEP_RE.exec(trimmed);
      if (!sepMatch) {
        return null;
      }
      pos = SEP_RE.lastIndex;
    }
    NAMED_PAIR_RE.lastIndex = pos;
    const match = NAMED_PAIR_RE.exec(trimmed);
    if (!match) {
      return null;
    }
    const key = match[1];
    // match[3] holds the final value (even for Teleplot >name:ts:val)
    const num = Number(match[3]);
    if (!Number.isFinite(num)) {
      return null;
    }
    values[key] = num;
    count++;
    pos = NAMED_PAIR_RE.lastIndex;
  }

  return count > 0 ? values : null;
}

/**
 * Parse a single line of MicroPython stdout/REPL output into numeric plot channels.
 * Returns null for non-numeric text, logs, banners, or tracebacks.
 */
export function parsePlotLine(rawLine: string): Record<string, number> | null {
  let line = stripAnsi(rawLine).replace(/\r/g, "").trim();
  while (line.startsWith(">>>") || line.startsWith("...")) {
    line = line.slice(3).trim();
  }
  if (!line) {
    return null;
  }

  // Teleplot format: >name:val or >name:ts:val (optionally multiple pairs)
  if (line.startsWith(">")) {
    const body = line.slice(1).trim();
    return parseNamedPairs(body);
  }

  // Python tuple or list of numbers: (1.5, -2.5) or [100, 200]
  if (
    (line.startsWith("(") && line.endsWith(")")) ||
    (line.startsWith("[") && line.endsWith("]"))
  ) {
    const inner = line.slice(1, -1).trim();
    if (!inner) {
      return null;
    }
    return parsePositionalNumbers(inner);
  }

  // Named pairs: temp:23.5 hum:48.2 | temp: 23.5, hum: 48.2 | ax=0.12 ay=-0.98
  const named = parseNamedPairs(line);
  if (named) {
    return named;
  }

  // Positional numbers: 23.5 | 23.5, 48.2 | 10 20 30
  return parsePositionalNumbers(line);
}

/**
 * Stateful line-buffering parser for fragmented serial/stdout chunks.
 */
export class PlotterStreamParser {
  private buffer = "";

  public feed(chunk: string, now = Date.now()): PlotSample[] {
    if (!chunk) {
      return [];
    }
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_BUFFER) {
      const lastNl = this.buffer.lastIndexOf("\n");
      this.buffer = lastNl >= 0 ? this.buffer.slice(lastNl + 1) : this.buffer.slice(-4096);
    }

    const samples: PlotSample[] = [];
    let start = 0;
    while (true) {
      const nlIdx = this.buffer.indexOf("\n", start);
      if (nlIdx < 0) {
        break;
      }
      const line = this.buffer.slice(start, nlIdx);
      start = nlIdx + 1;
      const values = parsePlotLine(line);
      if (values) {
        samples.push({ ts: now, values });
      }
    }
    if (start > 0) {
      this.buffer = this.buffer.slice(start);
    }
    return samples;
  }

  public reset(): void {
    this.buffer = "";
  }
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Serialize plot samples and channel names to RFC-4180 CSV.
 */
export function samplesToCsv(samples: PlotSample[], channels: string[]): string {
  const header = ["timestamp_ms", ...channels].map(escapeCsvCell).join(",");
  const rows = samples.map((s) => {
    const cols = [String(s.ts)];
    for (const ch of channels) {
      const v = s.values[ch];
      cols.push(v !== undefined && Number.isFinite(v) ? String(v) : "");
    }
    return cols.join(",");
  });
  return [header, ...rows].join("\n") + "\n";
}
