// Backpressure of deflated zip entries (docs/design/zip.md, "Backpressure"):
// what the CLI reads from the files stays within a few chunks of what the
// upload has taken, however large the files are.
//
// Node 24.19 and later hide the bug these tests are for (Duplex.toWeb() and
// CompressionStream took in a whole file while the output waited), so they
// run with Duplex.toWeb() as the older versions have it (lib/old-to-web.mjs).

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Duplex } from "node:stream";
import zlib from "node:zlib";
import { cliZipOptions } from "../../../packages/cli/src/upload-zip.js";
import { stubOldToWeb } from "../../lib/old-to-web.mjs";
import {
  cli,
  eventually,
  expect,
  expectExitCode,
  randomFile,
  sleep,
  standIn,
  test,
} from "../../lib/index.js";
import { countedEntry, MiB, takeAndStop } from "../../zip/backpressure.js";
import { fixtureEntries } from "../../zip/fixtures.js";
import { drain, zip, zipBytes, type ByteTransform } from "../../zip/module.js";
import { checkStructure, manifestOf, manifestOfFiles } from "../../zip/validate.js";

/**
 * The most input that may be read beyond what was taken: chunks of 1 MiB
 * wait in the file's stream, the counting transform (two), the
 * compressor's queue and the compressor.
 */
const READ_AHEAD = 5 * MiB;

test.describe("the CLI's zip options", () => {
  let restore: () => void;
  test.beforeAll(() => {
    restore = stubOldToWeb();
  });
  test.afterAll(() => restore());

  test("a large deflated entry is not read ahead of a consumer that stops", async ({ tmp }) => {
    test.setTimeout(60_000);
    const size = 128 * MiB;
    const source = countedEntry(size, MiB);
    const reader = zip.createZip([source.entry], cliZipOptions(false)).getReader();
    const { chunks, taken, read } = await takeAndStop(reader, source.read, 4 * MiB);
    expect(read).toBeGreaterThanOrEqual(4 * MiB - 64 * 1024);
    expect(read - taken).toBeLessThanOrEqual(READ_AHEAD);
    // Taken up again, it comes out whole.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    expect(source.read()).toBe(size);
    const path = join(tmp, "big.zip");
    await writeFile(path, chunks);
    const result = await checkStructure(path, await manifestOf([countedEntry(size, MiB).entry]));
    expect(result.ok, result.output).toBe(true);
  });

  test("cancelling stops the source, also while the output waits", async () => {
    const source = countedEntry(128 * MiB, MiB);
    const reader = zip.createZip([source.entry], cliZipOptions(false)).getReader();
    const { read } = await takeAndStop(reader, source.read, MiB, 200);
    await reader.cancel();
    await eventually(() => source.cancelled(), { message: "the source cancelled" });
    expect(source.read()).toBe(read);
  });

  for (const reason of [new Error("the disk is gone"), "a string", undefined]) {
    test(`a source that fails with ${String(reason)} fails the zip with it`, async () => {
      let chunks = 0;
      const stream = () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (++chunks > 3) controller.error(reason);
            else controller.enqueue(new Uint8Array(MiB));
          },
        });
      const outcome = await drain(
        zip.createZip([{ path: "a.bin", stream }], cliZipOptions(false)),
      ).then(
        () => "finished",
        (err: unknown) => ({ err }),
      );
      expect(outcome).toEqual({ err: reason });
    });
  }

  test("a compressor that breaks fails its input, which cancels the source", async () => {
    const { readable, writable } = cliZipOptions(false).deflateRaw!();
    const source = countedEntry(8 * MiB, MiB);
    // Not bytes: zlib refuses it.
    const bad = new TransformStream<Uint8Array, Uint8Array>({
      transform: (_, controller) => controller.enqueue({} as Uint8Array),
    });
    const piped = source.entry.stream!().pipeThrough(bad).pipeTo(writable);
    const failed = expect(piped).rejects.toThrow();
    await failed;
    await eventually(() => source.cancelled(), { message: "the source cancelled" });
    await readable.cancel().catch(() => {});
  });
});

test.describe("the zlib stream behind the CLI's compressor", () => {
  const real = Object.getOwnPropertyDescriptor(zlib, "createDeflateRaw")!;
  let deflate: zlib.DeflateRaw;
  test.beforeAll(() => {
    Object.defineProperty(zlib, "createDeflateRaw", {
      ...real,
      value: (options: zlib.ZlibOptions) => (deflate = real.value(options)),
    });
  });
  test.afterAll(() => {
    Object.defineProperty(zlib, "createDeflateRaw", real);
  });

  test("is destroyed when the output is cancelled, and a source that waits is cancelled", async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const output = source.pipeThrough(cliZipOptions(false).deflateRaw!());
    await sleep(20);
    await output.cancel();
    expect(deflate.destroyed).toBe(true);
    await eventually(() => cancelled, { message: "the source cancelled" });
  });

  test("is destroyed when the source fails", async () => {
    const stream = () =>
      new ReadableStream<Uint8Array>({
        pull() {
          throw new Error("the disk is gone");
        },
      });
    await expect(
      drain(zip.createZip([{ path: "a.bin", stream }], cliZipOptions(false))),
    ).rejects.toThrow("the disk is gone");
    expect(deflate.destroyed).toBe(true);
  });

  test("fails both sides with its own error, also while neither waits", async () => {
    const { readable, writable } = cliZipOptions(false).deflateRaw!();
    const writer = writable.getWriter();
    const closed = expect(writer.closed).rejects.toThrow("zlib broke");
    deflate.destroy(new Error("zlib broke"));
    await closed;
    await expect(readable.getReader().read()).rejects.toThrow("zlib broke");
  });
});

test("the CLI's zip is byte for byte the one Duplex.toWeb(zlib) made", async () => {
  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const options = cliZipOptions(false);
  const before = () =>
    Duplex.toWeb(zlib.createDeflateRaw({ level: 1 })) as unknown as ByteTransform;
  for (const sizes of ["known", "unknown", "mixed"] as const) {
    const now = await zipBytes(fixtureEntries({ sizes }), options);
    const then = await zipBytes(fixtureEntries({ sizes }), { ...options, deflateRaw: before });
    expect(sha(now), sizes).toBe(sha(then));
  }
});

test("yeet upload reads no further than the parts it holds, while the server takes none", async ({
  tmp,
}) => {
  test.setTimeout(60_000);
  const file = await randomFile(tmp, 64 * MiB, "counted.bin");
  const other = await randomFile(tmp, 1024, "other.txt");
  const log = join(tmp, "read.log");
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  let arrived = 0;
  const s = await standIn(MiB, undefined, async () => {
    arrived++;
    await gate;
  });
  try {
    const running = cli(["upload", file.path, other.path], {
      env: { ...s.env, YEET_STUB_READ_LOG: log, YEET_STUB_OLD_TOWEB: "1" },
      stubs: true,
      timeoutMs: 50_000,
    });
    await eventually(() => arrived === 3, { message: "three parts waiting" });
    const readSoFar = async () => Number(await readFile(log, "utf-8"));
    let read = -1;
    while (read !== (await readSoFar())) {
      read = await readSoFar();
      await sleep(500);
    }
    open();
    const result = await running;
    // Three parts of 1 MiB in flight, and none being cut.
    expect(read).toBeGreaterThanOrEqual(3 * MiB - 64 * 1024);
    expect(read).toBeLessThanOrEqual(3 * MiB + READ_AHEAD);
    expectExitCode(result, 0);
    expect(s.completes()).toHaveLength(1);
    const path = join(tmp, "uploaded.zip");
    await writeFile(path, s.zip());
    const manifest = await manifestOfFiles([
      { path: "counted.bin", source: file.path },
      { path: "other.txt", source: other.path },
    ]);
    const checked = await checkStructure(path, manifest);
    expect(checked.ok, checked.output).toBe(true);
  } finally {
    open();
    await s.close();
  }
});
