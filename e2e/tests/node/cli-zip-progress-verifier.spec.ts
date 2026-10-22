// Independent verifier of the progress line fixes (packages/cli/src/transfer.ts,
// packages/cli/src/upload-zip.ts): gaps left by cli-zip-progress.spec.ts,
// found with mutants of the CLI.
//
// - progressLine(), displayWidth() and truncate() on their own: emoji (ZWJ
//   sequences, flags), combining marks and fullwidth names at every width;
//   the percentage always kept; the order things are left out in; no
//   grapheme ever split by "…".
// - Progress in-process, on a fake terminal: what it shows never goes back,
//   the width read at every draw, a redraw on resize (and none after done),
//   nothing at all when stderr is not a terminal, control characters in the
//   name, the done line, the floor of the percentage.
// - The CLI end to end: piped output stays plain (stdout is the URL only),
//   the URL on its own row on a terminal, and a line that fits after a
//   resize while the CLI waits for a slow part.

import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  displayWidth,
  printable,
  Progress,
  progressLine,
  truncate,
} from "../../../packages/cli/src/transfer.js";
import {
  cli,
  CLI_PRELOAD,
  expect,
  expectExitCode,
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

const ESC = "\x1b";

/** Wide: emoji and the East Asian wide blocks (whole blocks, to be safe). */
const WIDE =
  /\p{Extended_Pictographic}|[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︐-︙︰-﹯＀-｠￠-￦\u{1f000}-\u{1faff}\u{20000}-\u{3fffd}]/u;
const ZERO = /[\p{Mn}\p{Me}\p{Cf}]/u;

/**
 * The most columns a terminal gives `s`, worked out independently of the
 * CLI: 2 for a wide code point, 0 for a combining mark or joiner (a terminal
 * that shows a ZWJ sequence unjoined shows each emoji, each counted here).
 */
const refWidth = (s: string) =>
  [...s].reduce((n, ch) => n + (ZERO.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1), 0);

const graphemes = (s: string) =>
  Array.from(
    new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s),
    (g) => g.segment,
  );

const LABELS = [
  "Springtime guitars 春のギター 🎸🎸 final mix.zip",
  "🎸🎸🎸🎸🎸🎸🎸🎸🎸🎸🎸🎸🎸🎸🎸🎸🎸🎸.zip",
  "👨‍👩‍👧‍👦 family 👩🏽‍💻 photos 👨‍👩‍👧‍👦👨‍👩‍👧‍👦.zip",
  "🇳🇱🇧🇪🇩🇪🇫🇷🇯🇵 flags of the tour.zip",
  "café résumé näive Ǹ combining marks.zip",
  "日本語のファイル名がとても長いアーカイブです.zip",
  "한국어 파일 이름이 아주 깁니다 정말로.zip",
  "ＦＵＬＬＷＩＤＴＨ　ＮＡＭＥ.zip",
  "plain-ascii-name-that-is-quite-long-indeed-and-longer.zip",
  "x",
];

const FIELDS = [
  { pct: " 42%", sizes: "1.2 MB / 3.0 MB", rate: "800.0 KB/s", note: "file 3 of 12" },
  { pct: "100%", sizes: "393.2 KB / 393.2 KB", rate: "12.3 MB/s", note: "" },
  { pct: "  0%", sizes: "0 B / 9.9 GB", rate: "0 B/s", note: "file 1 of 1000" },
];

test.describe("progressLine, displayWidth, truncate (units)", () => {
  test("no line is wider than asked, for any name and width", () => {
    for (const label of LABELS)
      for (const fields of FIELDS)
        for (let width = 0; width <= 120; width++) {
          const line = progressLine(width, label, fields);
          expect(refWidth(line), `${width}: ${JSON.stringify(line)}`).toBeLessThanOrEqual(width);
          expect(displayWidth(line), `${width}: ${JSON.stringify(line)}`).toBeLessThanOrEqual(
            width,
          );
        }
  });

  test("the percentage is always shown when there is room for it", () => {
    for (const label of LABELS)
      for (const fields of FIELDS)
        for (let width = fields.pct.trim().length; width <= 120; width++) {
          const line = progressLine(width, label, fields);
          expect(line, `${width}: ${JSON.stringify(line)}`).toContain(fields.pct.trim());
        }
  });

  test("the name goes first (to 12 columns), then the note, the speed, the sizes", () => {
    for (const label of LABELS)
      for (const fields of FIELDS)
        for (let width = 4; width <= 120; width++) {
          const line = progressLine(width, label, fields);
          const why = `${width}: ${JSON.stringify(line)}`;
          const has = (s: string) => s !== "" && line.includes(`  ${s}`);
          if (has(fields.note)) expect(has(fields.rate), why).toBe(true);
          if (has(fields.rate)) expect(has(fields.sizes), why).toBe(true);
          const at = line.indexOf(`  ${fields.pct}`);
          if (at < 0) {
            // Too narrow for a name: the percentage alone.
            expect(line, why).toBe(fields.pct.trim());
            continue;
          }
          const name = line.slice(0, at);
          // Shortened to 12 columns at most before a field goes, less the last
          // character if it did not fit (a flag counts 4).
          if (has(fields.sizes)) {
            expect(refWidth(name), why).toBeGreaterThanOrEqual(Math.min(12, refWidth(label)) - 4);
          }
          // The name is only cut when it does not fit.
          if (name !== label) expect(name.endsWith("…"), why).toBe(true);
        }
  });

  test("truncate never splits a character (ZWJ sequences, flags, combining marks)", () => {
    for (const label of LABELS) {
      const all = graphemes(label);
      for (let width = 0; width <= 60; width++) {
        const out = truncate(label, width);
        const why = `${width}: ${JSON.stringify(out)}`;
        expect(refWidth(out), why).toBeLessThanOrEqual(width);
        if (out === label) continue;
        if (width < 1) {
          expect(out, why).toBe("");
          continue;
        }
        expect(out.endsWith("…"), why).toBe(true);
        const kept = graphemes(out.slice(0, -1));
        expect(kept, why).toEqual(all.slice(0, kept.length));
      }
    }
  });

  test("widths: wide 2, combining marks and joiners 0", () => {
    expect(displayWidth("abc")).toBe(3);
    expect(displayWidth("春のギター")).toBe(10);
    expect(displayWidth("한국")).toBe(4);
    expect(displayWidth("ＡＢ")).toBe(4);
    expect(displayWidth("🎸")).toBe(2);
    expect(displayWidth("é")).toBe(1);
    expect(displayWidth("👩‍💻")).toBe(4);
  });

  test("control characters are shown as ?", () => {
    expect(printable("a\nb\rc\td\x1b[0m\x7f\u0085e")).toBe("a?b?c?d?[0m??e");
  });
});

/**
 * Run `fn` with process.stderr made a fake terminal `cols()` columns wide;
 * returns what was written to it.
 */
function onFakeTerminal(
  cols: () => number,
  fn: (writes: string[]) => void,
  { tty = true, getWindowSize = true } = {},
) {
  const stderr = process.stderr as unknown as Record<string, unknown>;
  const saved = new Map(
    ["isTTY", "columns", "getWindowSize", "write"].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(stderr, k),
    ]),
  );
  const writes: string[] = [];
  const define = (k: string, value: unknown) =>
    Object.defineProperty(stderr, k, { value, configurable: true, writable: true });
  define("isTTY", tty);
  define("columns", 0);
  define("getWindowSize", getWindowSize ? () => [cols(), 24] : undefined);
  define("write", (s: string) => (writes.push(String(s)), true));
  try {
    fn(writes);
  } finally {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(stderr, k, d);
      else delete stderr[k];
    }
  }
  return writes;
}

/** The erase each draw starts with. */
const ERASE = "\r" + ESC + "[2K";
const shown = (w: string) => (w.startsWith(ERASE) ? w.slice(ERASE.length) : w);

test.describe("Progress on a fake terminal (units)", () => {
  test("what it shows never goes back, and its speed is of what it shows", () => {
    onFakeTerminal(
      () => 80,
      (writes) => {
        const p = new Progress("a.zip", 1000);
        p.set(500);
        p.set(300); // a part failed: its bytes taken back
        p.draw();
        expect(shown(writes.at(-1)!)).toMatch(/^a\.zip   50%  500 B \/ 1\.0 KB  /);
        p.set(1000);
        p.set(0);
        p.draw();
        expect(shown(writes.at(-1)!)).toMatch(/^a\.zip  100%  1\.0 KB \/ 1\.0 KB  /);
        expect(shown(writes.at(-1)!)).not.toContain(" 0 B/s");
        p.done();
      },
    );
  });

  test("100% only when everything is sent", () => {
    onFakeTerminal(
      () => 80,
      (writes) => {
        const p = new Progress("a.zip", 1000);
        p.set(999);
        p.draw();
        expect(shown(writes.at(-1)!)).toContain(" 99%");
        p.done();
      },
    );
  });

  test("every draw starts with \\r and erases the row; done erases it and leaves nothing", () => {
    const writes = onFakeTerminal(
      () => 80,
      () => {
        const p = new Progress("a.zip", 1000);
        p.set(10);
        p.draw();
        p.done();
      },
    );
    expect(writes.length).toBeGreaterThanOrEqual(2);
    for (const w of writes.slice(0, -1))
      expect(w.startsWith(ERASE) && /^\S/.test(shown(w)), JSON.stringify(w)).toBe(true);
    expect(writes.at(-1)).toBe("\r\x1b[2K");
  });

  test("the width is read at every draw", () => {
    let cols = 100;
    const label = "Springtime guitars 春のギター 🎸🎸 final mix.zip";
    onFakeTerminal(
      () => cols,
      (writes) => {
        const p = new Progress(label, 10 * MiB);
        p.set(MiB);
        p.draw();
        expect(refWidth(shown(writes.at(-1)!))).toBeGreaterThan(40);
        for (cols of [40, 25, 12, 5]) {
          p.draw();
          const line = shown(writes.at(-1)!);
          expect(refWidth(line), JSON.stringify(line)).toBeLessThanOrEqual(cols - 1);
          expect(line).toContain("10%");
        }
        p.done();
      },
    );
  });

  test("without getWindowSize: stderr.columns, else 80", () => {
    onFakeTerminal(
      () => 0,
      (writes) => {
        const p = new Progress("n".repeat(200), 1000);
        p.set(10);
        p.draw();
        expect(refWidth(shown(writes.at(-1)!))).toBe(79);
        p.done();
      },
      { getWindowSize: false },
    );
  });

  test("a resize redraws at once; after done, a resize draws nothing", () => {
    const before = process.stderr.listenerCount("resize");
    onFakeTerminal(
      () => 60,
      (writes) => {
        const p = new Progress("a.zip", 1000);
        p.set(10);
        const n = writes.length;
        process.stderr.emit("resize");
        expect(writes.length).toBe(n + 1);
        expect(writes.at(-1)!.startsWith(ERASE + "a.zip")).toBe(true);
        p.done();
        const m = writes.length;
        process.stderr.emit("resize");
        expect(writes.length).toBe(m);
      },
    );
    expect(process.stderr.listenerCount("resize")).toBe(before);
  });

  test("when stderr is not a terminal it writes nothing at all", () => {
    const before = process.stderr.listenerCount("resize");
    const writes = onFakeTerminal(
      () => 80,
      () => {
        const p = new Progress("a.zip", 1000);
        expect(process.stderr.listenerCount("resize")).toBe(before);
        p.note = "file 1 of 2";
        p.set(10);
        p.draw();
        p.set(1000);
        p.done();
      },
      { tty: false },
    );
    expect(writes).toEqual([]);
  });

  test("a name with control characters stays on one row", () => {
    onFakeTerminal(
      () => 80,
      (writes) => {
        const p = new Progress("two\nlines\r\x1b[31m.zip", 1000);
        p.note = "file\n1";
        p.set(10);
        p.draw();
        const line = shown(writes.at(-1)!);
        for (const c of ["\n", "\r", ESC]) expect(line).not.toContain(c);
        expect(line).toMatch(/^two\?lines\?\?\[31m\.zip /);
        p.done();
      },
    );
  });
});

/**
 * Run `yeet <args>` against `s` on a pseudo-terminal `cols` columns wide
 * (macOS script(1), as in cli-zip-progress.spec.ts); `later` is a shell
 * command run a second later.
 */
async function onTerminal(
  s: StandIn,
  cols: number,
  args: string[],
  { later = "", env = {} }: { later?: string; env?: Record<string, string> } = {},
) {
  const home = await newConfigHome();
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    ...s.env,
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    NO_COLOR: "1",
  };
  delete childEnv.FORCE_COLOR;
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
    { env: childEnv, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  let out = "";
  child.stdout.setEncoding("utf-8").on("data", (c: string) => (out += c));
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

const visible = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, "g"), "");

/** The progress lines in `out` as drawn: `\r`, an erase, then text up to the next `\r` or `\n`. */
const progressLines = (out: string) =>
  out
    .split("\r")
    .filter((s) => new RegExp(`^${ESC}\\[[0-2]?K.`).test(s))
    .map((s) => visible(s.split("\n")[0]!));

/** What each row of the screen ends up showing (`\r` goes back to the row's start). */
const screen = (out: string) =>
  out
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((row) => {
      let shownRow = "";
      for (const part of row.split("\r")) {
        const text = visible(part);
        shownRow =
          part.startsWith(ESC + "[K") || part.startsWith(ESC + "[2K")
            ? text
            : text + shownRow.slice(text.length);
      }
      return shownRow;
    });

const URL = "http://127.0.0.1/up1/stand-in.zip";

test.describe("yeet upload: the progress line, end to end (verifier)", () => {
  test("piped: stderr has no \\r and no escapes, stdout is the URL alone", async ({ tmp }) => {
    const root = join(tmp, "album");
    await mkdir(root);
    await randomFile(root, 200 * KiB, "a.bin");
    await randomFile(root, 200 * KiB, "b.bin");
    for (const args of [
      ["upload", join(root, "a.bin")],
      ["upload", root],
      ["upload", "--store", root],
    ]) {
      const s = await standIn(64 * KiB);
      try {
        const r = await cli(args, { env: { ...s.env, YEET_TEST_PROGRESS_UNTHROTTLED: "1" } });
        expectExitCode(r, 0);
        expect(r.stdout).toBe(`${URL}\n`);
        expect(r.stderr).not.toContain("\r");
        expect(r.stderr).not.toContain(ESC);
      } finally {
        await s.close();
      }
    }
  });

  test.describe(() => {
    test.skip(process.platform !== "darwin", "uses macOS script(1) for a pseudo-terminal");

    test("on a terminal the URL ends up on a row of its own", async ({ tmp }) => {
      const root = join(tmp, "Springtime guitars 春のギター 🎸🎸 final mix");
      await mkdir(root);
      for (let i = 1; i <= 3; i++) await randomFile(root, 96 * KiB, `take ${i}.bin`);
      const file = await randomFile(tmp, 200 * KiB, "one take.bin");
      for (const args of [
        ["upload", "--store", root],
        ["upload", root],
        ["upload", file.path],
      ]) {
        const s = await standIn(32 * KiB, async (r: Recorded) => {
          if (r.method === "PUT") await sleep(30);
        });
        try {
          const { code, out } = await onTerminal(s, 40, args, {
            env: { YEET_TEST_PROGRESS_UNTHROTTLED: "1" },
          });
          expect(code, out).toBe(0);
          expect(progressLines(out).length, out).toBeGreaterThan(1);
          expect(screen(out), out).toContain(URL);
        } finally {
          await s.close();
        }
      }
    });

    test("after a resize while a part is slow to answer, the line fits", async ({ tmp }) => {
      // One part, answered 3 s late, and the terminal shrunk while the CLI
      // waits for it: what is drawn from then on fits the new width. (That
      // a resize redraws at once is pinned by the unit test above: here
      // the line is drawn again after the resize without it too.)
      const file = await randomFile(
        tmp,
        60 * KiB,
        "Springtime guitars 春のギター 🎸🎸 final mix.wav",
      );
      const s = await standIn(64 * KiB, async (r: Recorded) => {
        if (r.method === "PUT") await sleep(3000);
      });
      try {
        const { code, out } = await onTerminal(s, 100, ["upload", file.path], {
          later: "printf '\\nRESIZING\\n'; stty cols 40",
        });
        expect(code, out).toBe(0);
        const at = out.indexOf("RESIZING");
        expect(at, out).toBeGreaterThan(0);
        expect(
          progressLines(out.slice(0, at)).some((row) => refWidth(row) >= 40),
          out,
        ).toBe(true);
        const after = progressLines(out.slice(at));
        expect(after.length, out).toBeGreaterThan(0);
        for (const row of after) expect(refWidth(row), JSON.stringify(row)).toBeLessThan(40);
      } finally {
        await s.close();
      }
    });
  });
});
