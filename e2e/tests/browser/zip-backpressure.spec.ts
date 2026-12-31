// Backpressure of the zip in the browsers (docs/design/zip.md,
// "Backpressure"): with the engine's own CompressionStream, as the upload
// page uses it, a deflated file is read only a few chunks ahead of what is
// taken from the zip, and the upload page stops reading while its parts wait.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  eventually,
  expect,
  logIn,
  MiB,
  randomFile,
  setFolder,
  sleep,
  test,
} from "../../lib/index.js";
import { zipHarnessPage } from "../../zip/runtime/page.js";

/** Chunks that wait in the counting transform and the compressor, at most (measured: 2 to 3). */
const CHUNKS_AHEAD = 4;
/** What the upload page reads at a time (SLICE in packages/worker/src/upload/worker.ts). */
const SLICE = 4 * MiB;

test("a deflated entry is not read ahead of a reader that stops", async ({ page }) => {
  test.setTimeout(120_000);
  await zipHarnessPage(page);
  const size = 96 * MiB;
  for (const chunk of [64 * 1024, SLICE]) {
    const r = await page.evaluate(
      ([s, c, take]) => (globalThis as any).zipHarness.readAhead(s, c, take),
      [size, chunk, 8 * MiB] as const,
    );
    expect(r.read - r.taken, JSON.stringify(r)).toBeLessThanOrEqual(CHUNKS_AHEAD * chunk);
    expect(r.totalRead).toBe(size);
    expect(r.zipSize).toBeGreaterThan(size);
  }
});

test("the upload page stops reading while its parts are held", async ({ page, tmp }) => {
  test.setTimeout(60_000);
  const root = join(tmp, "Held");
  await mkdir(root);
  await randomFile(root, 96 * MiB, "noise.bin");
  await logIn(page);
  // Count the bytes the upload's Web Worker reads from the file.
  await page.route("**/upload-worker.js", async (route) => {
    const response = await route.fetch();
    const counter = `self.bytesRead = 0; {
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = async function () {
        const buffer = await read.call(this);
        self.bytesRead += buffer.byteLength;
        return buffer;
      };
    }\n`;
    await route.fulfill({ response, body: counter + (await response.text()) });
  });
  // An upload with small parts that never get an answer.
  const partSize = 4 * MiB;
  await page.route("**/api/uploads", (route) =>
    route.fulfill({ status: 201, json: { id: "held", part_size: partSize } }),
  );
  await page.route("**/api/uploads/held", (route) => route.fulfill({ json: {} }));
  let held = 0;
  await page.route("**/api/uploads/held/parts/*", () => void held++);
  await setFolder(page.locator("#folder-input"), root);
  await eventually(() => held === 2, { message: "two parts in flight" });
  const bytesRead = () =>
    page.workers()[0]!.evaluate(() => (self as unknown as { bytesRead: number }).bytesRead);
  let read = -1;
  while (read !== (await bytesRead())) {
    read = await bytesRead();
    await sleep(500);
  }
  expect(held).toBe(2);
  expect(read).toBeGreaterThanOrEqual(2 * partSize);
  expect(read).toBeLessThanOrEqual(2 * partSize + CHUNKS_AHEAD * SLICE);
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
