// Shared by the single-file upload (index.ts) and the zip upload
// (upload-zip.ts): part concurrency, the progress line and the part body.

/** Parts uploaded at the same time. Each holds one part (up to 50 MiB) in memory. */
export const CONCURRENCY = 3;

export function formatSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** The e2e tests' hook: YEET_TEST_PROGRESS_UNTHROTTLED=1 draws the progress line at every change. */
const UNTHROTTLED = process.env.YEET_TEST_PROGRESS_UNTHROTTLED === "1";

/**
 * Code points a terminal shows two columns wide: East Asian Wide and
 * Fullwidth (Hangul Jamo, CJK, kana, Hangul syllables, fullwidth forms) and
 * the emoji blocks. Extended_Pictographic below covers the rest of the emoji.
 */
const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f1e6, 0x1f1ff],
  [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff],
  [0x20000, 0x3fffd],
];

const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}]$/u;
const PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;

/** Columns one code point takes: 0 (combining marks, joiners), 1 or 2. */
function codePointWidth(ch: string): number {
  const cp = ch.codePointAt(0)!;
  if (cp < 0x300) return 1;
  if (ZERO_WIDTH.test(ch)) return 0;
  if (PICTOGRAPHIC.test(ch)) return 2;
  for (const [lo, hi] of WIDE) if (cp >= lo && cp <= hi) return 2;
  return 1;
}

/**
 * The columns `s` takes on a terminal, on the safe side: wide characters
 * count 2, and an emoji sequence (a flag, a family joined with ZWJ) counts
 * each of its emoji, at least what any terminal shows. `s` must hold no
 * control characters (see printable()).
 */
export function displayWidth(s: string): number {
  let width = 0;
  for (const ch of s) width += codePointWidth(ch);
  return width;
}

/** `s` with control characters (a newline in a file name) shown as "?", so it stays one row. */
export const printable = (s: string) => s.replace(/\p{Cc}/gu, "?");

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** `s` cut to at most `width` columns, ending in "…" when cut; never splits a character. */
export function truncate(s: string, width: number): string {
  if (displayWidth(s) <= width) return s;
  if (width < 1) return "";
  let out = "";
  let used = 0;
  for (const { segment } of graphemes.segment(s)) {
    const w = displayWidth(segment);
    if (used + w > width - 1) break;
    out += segment;
    used += w;
  }
  return out + "…";
}

/** A label is shortened to this many columns before anything else is left out. */
const MIN_LABEL = 12;

/**
 * The progress line in at most `width` columns. In full it reads
 * `name  42%  1.2 MB / 3.0 MB  800 KB/s  file 3 of 12`. When that is too
 * wide, the name is shortened (to MIN_LABEL columns), then the note, the
 * speed and the sizes are left out, in that order, and the name is shortened
 * further; the percentage stays as long as anything does.
 */
export function progressLine(
  width: number,
  label: string,
  fields: { pct: string; sizes: string; rate: string; note: string },
): string {
  const optional = [fields.sizes, fields.rate, fields.note].filter(Boolean);
  for (let keep = optional.length; keep >= 0; keep--) {
    const rest = ["", fields.pct, ...optional.slice(0, keep)].join("  ");
    const room = width - displayWidth(rest);
    if (displayWidth(label) <= room || room >= MIN_LABEL || (keep === 0 && room >= 2)) {
      return truncate(label, room) + rest;
    }
  }
  return truncate(fields.pct.trim(), width);
}

/**
 * The progress line on stderr (only when it is a terminal), redrawn in place
 * with `\r`: `name  42%  1.2 MB / 3.0 MB  800 KB/s`.
 *
 * - It is never wider than the terminal (read at every draw, and redrawn
 *   when the terminal is resized): a line that wrapped would leave a row
 *   behind at every update, as `\r` only returns to the start of the last.
 * - What it shows never goes back: a part that fails and is retried takes
 *   its bytes back with add(), and the line stalls until the retry has sent
 *   as much again.
 */
export class Progress {
  /** Bytes as last reported, which may go back (a retried part). */
  private sent = 0;
  /** The most bytes reported so far: what the line shows. */
  private shown = 0;
  private readonly started = Date.now();
  private lastDraw = 0;
  private readonly enabled = process.stderr.isTTY;
  private readonly label: string;
  private readonly onResize = () => this.draw();
  /** Text after the rate, e.g. "file 3 of 12". */
  note = "";

  constructor(
    label: string,
    private readonly total: number,
  ) {
    this.label = printable(label);
    if (this.enabled) process.stderr.on("resize", this.onResize);
  }

  add(bytes: number): void {
    this.set(this.sent + bytes);
  }

  set(bytes: number): void {
    this.sent = bytes;
    if (bytes <= this.shown) return;
    this.shown = bytes;
    if (UNTHROTTLED || Date.now() - this.lastDraw > 100) this.draw();
  }

  /** The terminal's width now (asked at every draw), or 80 when it is not known. */
  private columns(): number {
    let columns = 0;
    try {
      columns = process.stderr.getWindowSize?.()[0] ?? 0;
    } catch {
      // Not known: below.
    }
    return columns > 0 ? columns : process.stderr.columns || 80;
  }

  draw(): void {
    if (!this.enabled) return;
    this.lastDraw = Date.now();
    const shown = Math.min(this.shown, this.total);
    const pct = this.total ? Math.floor((shown / this.total) * 100) : 100;
    const seconds = Math.max((Date.now() - this.started) / 1000, 0.001);
    // One column to spare: some terminals wrap as soon as the last one is written.
    const line = progressLine(this.columns() - 1, this.label, {
      pct: `${String(pct).padStart(3)}%`,
      sizes: `${formatSize(shown)} / ${formatSize(this.total)}`,
      rate: `${formatSize(shown / seconds)}/s`,
      note: printable(this.note),
    });
    process.stderr.write(`\r\x1b[2K${line}`);
  }

  done(): void {
    if (!this.enabled) return;
    process.stderr.off("resize", this.onResize);
    process.stderr.write("\r\x1b[2K");
  }
}

/** Wrap a buffer in a stream that reports bytes as fetch pulls them. */
export function countingStream(
  buffer: Uint8Array,
  onChunk: (bytes: number) => void,
): ReadableStream {
  const CHUNK = 256 * 1024;
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= buffer.length) {
        controller.close();
        return;
      }
      const chunk = buffer.subarray(offset, offset + CHUNK);
      offset += chunk.length;
      onChunk(chunk.length);
      controller.enqueue(chunk);
    },
  });
}
