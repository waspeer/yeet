// The upload page on a bad connection, as seen on a real iPhone (Safari, 5G
// and wifi): the retry note must go away once the upload recovers; a part
// (or a JSON request) that goes silent without an error must be aborted and
// sent again instead of hanging forever.
//
// Silence is simulated with page.route() holding a request without ever
// answering it. The page's test hook (`window.__yeetE2E`, see
// docs/design/api.md, "Upload page module") lowers the stall timeouts so the
// tests take seconds.

import type { Page, Request, Route } from "@playwright/test";
import {
  downloadSha256,
  eventually,
  expect,
  logIn,
  MiB,
  KiB,
  randomFile,
  shareLink,
  test,
} from "../../lib/index.js";

const HICCUP = "The connection hiccupped. Trying again…";

function partNumber(request: Request): number | null {
  const match = new URL(request.url()).pathname.match(/^\/api\/uploads\/[^/]+\/parts\/(\d+)$/);
  return request.method() === "PUT" && match ? Number(match[1]) : null;
}

async function setHook(page: Page, hook: Record<string, number>): Promise<void> {
  await page.addInitScript((value) => {
    (window as unknown as { __yeetE2E: unknown }).__yeetE2E = value;
  }, hook);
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

  test("a part that stalls (no progress, no answer) is aborted and sent again", async ({
    page,
    tmp,
  }) => {
    await setHook(page, { stallMs: 2000 });
    const file = await randomFile(tmp, 300 * KiB, "stall once.bin");
    await logIn(page);
    const attempts: number[] = [];
    await page.route("**/api/uploads/*/parts/*", (route) => {
      attempts.push(Date.now());
      // The first attempt goes silent: never answered, never failed.
      if (attempts.length === 1) return;
      return route.fallback();
    });
    await page.locator("#file-input").setInputFiles(file.path);
    await expect(page.locator("#up-note")).toHaveText(HICCUP, { timeout: 10_000 });

    const url = await shareLink(page, 20_000);
    expect(attempts).toHaveLength(2);
    // Aborted after 2 s without progress, sent again after the backoff (1 s ± 25%).
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(2000 + 700);
    expect(await downloadSha256(url)).toEqual({ sha256: file.sha256, size: file.size });
  });

  test("a part that keeps stalling counts against the attempts and fails as a network error", async ({
    page,
    tmp,
  }) => {
    test.setTimeout(60_000);
    await setHook(page, { stallMs: 1500 });
    const file = await randomFile(tmp, 50 * KiB, "always silent.bin");
    await logIn(page);
    let attempts = 0;
    await page.route("**/api/uploads/*/parts/*", () => {
      attempts++; // never answered
    });
    await page.locator("#file-input").setInputFiles(file.path);
    await expect(page.locator("#error-message")).toHaveText(
      "The connection to the server was lost, so the upload stopped. Check your internet connection and try again.",
      { timeout: 40_000 },
    );
    expect(attempts).toBe(4);
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  test("a complete that stalls is sent again, at the earliest 5 s after it was given up", async ({
    page,
    tmp,
  }) => {
    test.setTimeout(60_000);
    await setHook(page, { completeTimeoutMs: 2000 });
    const file = await randomFile(tmp, 10 * KiB, "complete silent.bin");
    await logIn(page);
    const completes: number[] = [];
    await page.route("**/api/uploads/*/complete", (route) => {
      completes.push(Date.now());
      if (completes.length === 1) return; // never answered
      return route.fallback();
    });
    await page.locator("#file-input").setInputFiles(file.path);
    const url = await shareLink(page, 30_000);
    expect(completes).toHaveLength(2);
    expect(completes[1]! - completes[0]!).toBeGreaterThanOrEqual(2000 + 5000 - 100);
    expect(await downloadSha256(url)).toEqual({ sha256: file.sha256, size: file.size });
  });
});
