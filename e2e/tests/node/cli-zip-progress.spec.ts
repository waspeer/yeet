// The progress line on a terminal (packages/cli/src/transfer.ts), against
// the stand-in server, with the CLI on a pseudo-terminal (macOS script(1))
// of a given width:
//
// - it never writes a line wider than the terminal, so `\r` updates stay on
//   one row instead of wrapping and piling up rows (also after a resize, and
//   with wide CJK and emoji names);
// - the percentage never goes backwards: not when a part fails and is
//   retried (its bytes were counted, then taken back), and not when a zip's
//   compression ratio changes from file to file;
// - the percentage of a zip made while it uploads follows the upload, not
//   how far the zip has read ahead.

import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  CLI_PRELOAD,
  eventually,
  expect,
  fileWith,
  KiB,
  MiB,
  newConfigHome,
  randomFile,
  server,
  sleep,
  standIn,
  test,
  type Recorded,
  type StandIn,
} from "../../lib/index.js";

test.skip(process.platform !== "darwin", "uses macOS script(1) for a pseudo-terminal");

/**
 * Run `yeet <args>` against `s` on a pseudo-terminal `cols` columns wide
 * (set with stty before the CLI starts; `later` is a shell command run a
 * second later, e.g. another stty). Returns the exit code and everything
 * written to the terminal; `onOutput` gets what was written so far.
 */
async function onTerminal(
  s: StandIn,
  cols: number,
  args: string[],
  {
    later = "",
    env = {},
    onOutput = () => {},
  }: { later?: string; env?: Record<string, string>; onOutput?: (all: string) => void } = {},
) {
  const home = await newConfigHome();
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    ...s.env,
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    COLUMNS: String(cols),
    NO_COLOR: "1",
  };
  // Playwright sets FORCE_COLOR for its workers, and Node warns when both are set.
  delete childEnv.FORCE_COLOR;
  // Without job control the CLI stays in the terminal's foreground process
  // group, so a later `stty cols` sends it SIGWINCH like a real resize.
  const shell =
    `stty cols ${cols} rows 24; "$0" "$@" & pid=$!; ` +
    (later ? `sleep 1; ${later}; ` : "") +
    `wait $pid`;
  const child = spawn(
    "/usr/bin/script",
    [
      "-q",
      "/dev/null",
      "/bin/sh",
      "-c",
      shell,
      process.execPath,
      "--import",
      CLI_PRELOAD,
      server.cliPath,
      ...args,
    ],
    {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  let out = "";
  child.stdout.setEncoding("utf-8").on("data", (c: string) => onOutput((out += c)));
  try {
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { code, out };
  } finally {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // exited
    }
  }
}

const ESC = "\x1b";

/** Escape sequences (CSI) left out: what a terminal shows of `s`. */
const visible = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, "g"), "");

/** Wide characters: emoji, and CJK, kana, Hangul and fullwidth forms (whole blocks, to be safe). */
const WIDE =
  /\p{Extended_Pictographic}|[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f000}-\u{1faff}\u{20000}-\u{3fffd}]/u;

/** Columns `s` takes: 2 for a wide character, 1 for any other code point (never fewer). */
const width = (s: string) => [...s].reduce((n, ch) => n + (WIDE.test(ch) ? 2 : 1), 0);

/**
 * The progress lines in `out`, as shown: each is drawn as `\r`, an erase
 * (`ESC[K` or `ESC[2K`) and the line, up to the next `\r` or `\n`.
 */
const progressLines = (out: string) =>
  out
    .split("\r")
    .filter((s) => new RegExp(`^${ESC}\\[[0-2]?K.`).test(s))
    .map((s) => visible(s.split("\n")[0]!));

/**
 * The rows `out` fills on a terminal `cols` columns wide: text wraps at the
 * edge, `\r` returns to the start of the current row, `\n` starts a new one.
 */
function screenRows(out: string, cols: number): number {
  let rows = 1;
  let col = 0;
  for (const ch of visible(out)) {
    if (ch === "\r" || ch === "\n") {
      if (ch === "\n") rows++;
      col = 0;
    } else if (ch >= " ") {
      const w = width(ch);
      if (col + w > cols) {
        rows++;
        col = 0;
      }
      col += w;
    }
  }
  return rows;
}

/** The percentages of the Zipping line and of the upload's, each in the order they were drawn. */
const percentages = (out: string) => {
  const phases: Record<"zipping" | "upload", number[]> = { zipping: [], upload: [] };
  for (const row of progressLines(out)) {
    const m = row.match(/ (\d+)%( |$)/);
    if (m) phases[row.startsWith("Zipping ") ? "zipping" : "upload"].push(Number(m[1]));
  }
  return phases;
};

/** Draw the progress line at every change, not at most every 100 ms (a test hook). */
const UNTHROTTLED = { YEET_TEST_PROGRESS_UNTHROTTLED: "1" };

/** Answer every part `ms` late, so the upload takes long enough to draw many progress lines. */
const slowParts = (ms: number) => async (r: Recorded) => {
  if (r.method === "PUT") await sleep(ms);
};

/** A folder `<tmp>/<name>` of `files` files of `size` random bytes each. */
async function folder(tmp: string, name: string, files: number, size: number) {
  const root = join(tmp, name);
  await mkdir(root, { recursive: true });
  for (let i = 1; i <= files; i++) await randomFile(root, size, `take ${i}.bin`);
  return root;
}

const LONG_NAME = "Springtime guitars 春のギター 🎸🎸 final mix";

test.describe("yeet upload: the progress line fits the terminal", () => {
  for (const cols of [40, 80]) {
    test(`at ${cols} columns no write is wider than the terminal`, async ({ tmp }) => {
      const root = await folder(tmp, LONG_NAME, 4, 96 * KiB);
      const s = await standIn(32 * KiB, slowParts(80));
      try {
        const { code, out } = await onTerminal(s, cols, ["upload", "--store", root], {
          env: UNTHROTTLED,
        });
        expect(code, out).toBe(0);
        const progress = progressLines(out);
        expect(progress.length, out).toBeGreaterThan(3);
        for (const row of progress) expect(width(row), JSON.stringify(row)).toBeLessThan(cols);
        // `\r` returns to the start of the row, so lines that fit stay on one
        // row: from the first progress line to the last, the screen has one.
        const drawn = out.slice(out.indexOf("\r\x1b["), out.lastIndexOf("\r\x1b["));
        expect(screenRows(drawn, cols), out).toBe(1);
        if (cols === 80) {
          // Room for everything: the name (shortened), the sizes and the speed.
          expect(
            progress.some((row) => /\/s( |$)/.test(row)),
            out,
          ).toBe(true);
        }
        expect(out).toContain("http://127.0.0.1/up1/stand-in.zip");
      } finally {
        await s.close();
      }
    });
  }

  test("after the terminal shrinks, the lines shrink too", async ({ tmp }) => {
    const root = await folder(tmp, LONG_NAME, 8, 96 * KiB);
    const s = await standIn(32 * KiB, slowParts(250));
    try {
      const { code, out } = await onTerminal(s, 100, ["upload", "--store", root], {
        later: "stty cols 40; printf '\\nRESIZED\\n'",
        env: UNTHROTTLED,
      });
      expect(code, out).toBe(0);
      const at = out.indexOf("RESIZED");
      expect(at, out).toBeGreaterThan(0);
      const before = progressLines(out.slice(0, at));
      const after = progressLines(out.slice(at));
      expect(
        before.some((row) => width(row) >= 40),
        out,
      ).toBe(true);
      expect(after.length, out).toBeGreaterThan(0);
      for (const row of after) expect(width(row), JSON.stringify(row)).toBeLessThan(40);
    } finally {
      await s.close();
    }
  });

  test("while zipping to a temporary file, the Zipping line fits too", async ({ tmp }) => {
    const root = join(tmp, LONG_NAME);
    await mkdir(root);
    await randomFile(root, 2 * MiB, "slow.bin");
    await fileWith(root, "notes.txt", "yeet ".repeat(4000));
    const s = await standIn(64 * KiB);
    try {
      const { code, out } = await onTerminal(s, 40, ["upload", root], {
        env: {
          YEET_TEST_MAX_UNSIZED_PARTS: "1",
          YEET_STUB_SLOW_READ_MS: "300",
          TMPDIR: tmp,
          ...UNTHROTTLED,
        },
      });
      expect(code, out).toBe(0);
      const progress = progressLines(out);
      expect(
        progress.some((row) => row.startsWith("Zipping ")),
        out,
      ).toBe(true);
      for (const row of progress) expect(width(row), JSON.stringify(row)).toBeLessThan(40);
    } finally {
      await s.close();
    }
  });
});

test.describe("yeet upload: the percentage never goes backwards", () => {
  /**
   * Parts 1-3 answered 200 ms late; the first try of part 4 (the last) 400
   * ms late with a 500, so its bytes are counted, then taken back when it is
   * retried a second later (and succeeds).
   */
  const lastPartFailsOnce = () => {
    let failed = false;
    return async (r: Recorded) => {
      if (r.method !== "PUT") return;
      if (r.path.endsWith("/parts/4") && !failed) {
        failed = true;
        await sleep(400);
        return 500;
      }
      await sleep(200);
    };
  };

  /** The upload's percentages go up to 100 and never back. */
  const expectMonotonic = (out: string) => {
    const { zipping, upload: seen } = percentages(out);
    expect(zipping, out).toEqual([]);
    const message = `percentages ${seen.join(" → ")}`;
    expect(seen.length, message).toBeGreaterThan(2);
    expect(seen.at(-1), message).toBe(100);
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]!, message).toBeGreaterThanOrEqual(seen[i - 1]!);
    }
  };

  test("a zip whose last part fails once and is retried", async ({ tmp }) => {
    const root = join(tmp, "album");
    await mkdir(root);
    await randomFile(root, 4 * 64 * KiB - 1024, "take.bin");
    const s = await standIn(64 * KiB, lastPartFailsOnce());
    try {
      const { code, out } = await onTerminal(s, 80, ["upload", "--store", root], {
        env: UNTHROTTLED,
      });
      expect(code, out).toBe(0);
      expect(s.puts().filter((r) => r.path.endsWith("/parts/4"))).toHaveLength(2);
      expectMonotonic(out);
    } finally {
      await s.close();
    }
  });

  test("one file whose last part fails once and is retried", async ({ tmp }) => {
    const file = await randomFile(tmp, 4 * 64 * KiB - 1024, "take.bin");
    const s = await standIn(64 * KiB, lastPartFailsOnce());
    try {
      const { code, out } = await onTerminal(s, 80, ["upload", file.path], { env: UNTHROTTLED });
      expect(code, out).toBe(0);
      expect(s.puts().filter((r) => r.path.endsWith("/parts/4"))).toHaveLength(2);
      expectMonotonic(out);
    } finally {
      await s.close();
    }
  });

  test("a compressed zip: very compressible files, then incompressible ones", async ({ tmp }) => {
    // The text squeezes about 4 MB into a few KB of zip, the noise none: the
    // share of the input a zip byte stands for changes by a factor of a few
    // hundred along the zip.
    const root = join(tmp, "mixed");
    await mkdir(root);
    await fileWith(root, "a.txt", "yeet ".repeat(800_000));
    await randomFile(root, 512 * KiB, "b.bin");
    await randomFile(root, 512 * KiB, "c.bin");
    // 64 KiB parts: the zip's bound (about 5 MB) is below 99 of them, so it
    // is streamed, not zipped to a temporary file first.
    const s = await standIn(64 * KiB, slowParts(60));
    try {
      const { code, out } = await onTerminal(s, 80, ["upload", root], { env: UNTHROTTLED });
      expect(code, out).toBe(0);
      expect(out).not.toContain("temporary file");
      expectMonotonic(out);
    } finally {
      await s.close();
    }
  });
});

test.describe("yeet upload: the percentage of a compressed zip follows the upload", () => {
  // With Duplex.toWeb() as Node 20 and 22 have it, which hid a zip that read
  // everything ahead (docs/design/zip.md, "Backpressure").
  const env = { ...UNTHROTTLED, YEET_STUB_OLD_TOWEB: "1" };

  test("it does not run ahead while most of the zip is still unsent", async ({ tmp }) => {
    test.setTimeout(60_000);
    const root = join(tmp, "noise");
    await mkdir(root);
    await randomFile(root, 64 * MiB, "take.bin");
    // The server takes parts 1 to 8 (of 65), then nothing until `open()`.
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    let waiting = 0;
    const s = await standIn(MiB, undefined, async (n) => {
      if (n <= 8) return;
      waiting++;
      await gate;
    });
    try {
      let soFar = "";
      const running = onTerminal(s, 80, ["upload", root], {
        env,
        onOutput: (all) => (soFar = all),
      });
      await eventually(() => waiting === 3, { message: "three parts waiting" });
      await sleep(2000);
      const seen = percentages(soFar).upload.at(-1)!;
      open();
      const { code, out } = await running;
      expect(code, out).toBe(0);
      // 8 parts of 64 MiB are 12%. The three that wait may be counted (17%),
      // as they go into the socket, and the zip has read up to 5 MiB ahead (25%).
      expect(seen, out).toBeGreaterThanOrEqual(12);
      expect(seen, out).toBeLessThanOrEqual(25);
      expect(percentages(out).upload.at(-1)).toBe(100);
    } finally {
      open();
      await s.close();
    }
  });

  test("it counts what the uploaded bytes hold, not their share of the zip so far", async ({
    tmp,
  }) => {
    // 36 MB of text becomes about 160 KB of zip, then 6 MiB of noise. The
    // first 256 KiB uploaded hold all of the text: 85% of the input. As a
    // share of the first part (2 MiB) they would be about 12%.
    const root = join(tmp, "mixed");
    await mkdir(root);
    await fileWith(root, "a.txt", "yeet ".repeat(7_200_000));
    await randomFile(root, 6 * MiB, "b.bin");
    const s = await standIn(2 * MiB, slowParts(60));
    try {
      const { code, out } = await onTerminal(s, 80, ["upload", root], { env });
      expect(code, out).toBe(0);
      expect(out).not.toContain("temporary file");
      const seen = percentages(out).upload;
      expect(seen[0], seen.join(" → ")).toBeGreaterThanOrEqual(80);
      expect(seen[0], seen.join(" → ")).toBeLessThan(100);
      expect(seen.at(-1)).toBe(100);
    } finally {
      await s.close();
    }
  });
});
