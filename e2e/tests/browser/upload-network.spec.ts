// The upload page on a bad connection, as seen on a real iPhone (Safari, 5G
// and wifi): the retry note must go away once the upload recovers.

import type { Request, Route } from "@playwright/test";
import {
  downloadSha256,
  eventually,
  expect,
  logIn,
  MiB,
  randomFile,
  shareLink,
  test,
} from "../../lib/index.js";

const HICCUP = "The connection hiccupped. Trying again…";

function partNumber(request: Request): number | null {
  const match = new URL(request.url()).pathname.match(/^\/api\/uploads\/[^/]+\/parts\/(\d+)$/);
  return request.method() === "PUT" && match ? Number(match[1]) : null;
}

test.describe("upload page on a bad connection", () => {
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("the retry note goes away once the retried part is through", async ({ page, tmp }) => {
    // Two parts: part 1 fails once, part 2 is held, so the upload is still
    // running when part 1's second attempt has gone through.
    const file = await randomFile(tmp, 51 * MiB, "hiccup.bin");
    await logIn(page);
    let failed = false;
    const held: Route[] = [];
    await page.route("**/api/uploads/*/parts/*", (route) => {
      const n = partNumber(route.request());
      if (n === 1 && !failed) {
        failed = true;
        return route.abort("connectionreset");
      }
      if (n === 2) {
        held.push(route);
        return;
      }
      return route.fallback();
    });
    const part1 = page.waitForResponse((res) => partNumber(res.request()) === 1 && res.ok());
    await page.locator("#file-input").setInputFiles(file.path);
    await expect(page.locator("#up-note")).toHaveText(HICCUP);
    await part1;

    await expect(page.locator("#up-note")).toHaveText("");
    await expect(page.locator("#state-uploading")).toBeVisible();
    await eventually(() => held.length > 0, { message: "part 2 in flight" });
    await held[0]!.fallback();
    const url = await shareLink(page);
    expect(await downloadSha256(url)).toEqual({ sha256: file.sha256, size: file.size });
  });
});
