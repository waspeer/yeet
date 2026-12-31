// Must-test item 13 (docs/design/zip.md), browsers: the Worker copy of zip.ts
// (the one the upload page bundles) builds the fixture zips in Chromium, WebKit
// and Firefox with the browser defaults (CompressionStream, crc32Js), from
// real File objects and from plain streams; Node validates them with check.py
// and the local readers.

import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixtureEntries } from "../../zip/fixtures.js";
import { zipHarnessPage } from "../../zip/runtime/page.js";
import { withScratch } from "../../zip/scratch.js";
import { failures, manifestOf, validateZip } from "../../zip/validate.js";

test("fixture zips built in the page pass check.py and the local readers", async ({ page }) => {
  test.setTimeout(120_000);
  await zipHarnessPage(page);
  const formats = await page.evaluate(() => (globalThis as any).zipHarness.formats());
  expect(formats["deflate-raw"]).toBe(true);
  await withScratch(async (dir) => {
    for (const [sizes, viaFiles, compress] of [
      ["known", true, true],
      ["unknown", false, true],
      ["mixed", false, true],
      ["known", true, false],
    ] as const) {
      const { base64 } = await page.evaluate(
        ([s, f, c]) => (globalThis as any).zipHarness.zip(s, f, c),
        [sizes, viaFiles, compress] as const,
      );
      const path = join(dir, `${sizes}-${viaFiles}-${compress}.zip`);
      await writeFile(path, Buffer.from(base64 as string, "base64"));
      const results = await validateZip(path, await manifestOf(fixtureEntries({ sizes })), {
        readers: ["unzip -t", "unzip -x", "python zipfile", "bsdtar (stdin)", "structural"],
      });
      expect(
        failures(results),
        `sizes ${sizes}, File objects ${viaFiles}, compress ${compress}`,
      ).toEqual([]);
    }
  });
});
