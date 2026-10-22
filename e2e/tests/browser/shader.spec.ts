// The animated background (client.ts) costs CPU on every frame: on an
// iPhone about 60% of the main thread while idle. So it stops while an
// upload runs (upload page), while the page is hidden, and when the person
// asked for reduced motion (then it shows one still frame, the same dithered
// look, never a bare dark page). Both pages that have it are tested: the
// upload page and the download page.
//
// "Stopped" is measured twice over: animation frames the page asks for
// (every requestAnimationFrame callback is counted from page load), and
// whether the background changes (two screenshots of a corner of the
// background, 1 s apart, byte for byte). Each test first checks that the
// same measurement sees the animation running, so a background that never
// rendered cannot pass.

import type { Page, Route } from "@playwright/test";
import { expect, logIn, MiB, randomFile, shareLink, test, uploadViaApi } from "../../lib/index.js";

const CORNER = { x: 0, y: 0, width: 160, height: 160 };

async function countFrames(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __frames: number };
    w.__frames = 0;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) =>
      raf((time) => {
        w.__frames++;
        callback(time);
      });
  });
}

/** Animation frames over `ms`, and whether the background's corner changed meanwhile. */
async function activity(page: Page, ms = 1000): Promise<{ frames: number; changed: boolean }> {
  const frames = () => page.evaluate(() => (window as unknown as { __frames: number }).__frames);
  const before = await page.screenshot({ clip: CORNER });
  const start = await frames();
  await page.waitForTimeout(ms);
  const end = await frames();
  const after = await page.screenshot({ clip: CORNER });
  return { frames: end - start, changed: !before.equals(after) };
}

async function expectRunning(page: Page, what: string): Promise<void> {
  await expect
    .poll(() => activity(page), { message: `${what}: the background animates`, timeout: 15_000 })
    .toEqual({ frames: expect.any(Number), changed: true });
  expect((await activity(page)).frames, `${what}: frames per second`).toBeGreaterThan(10);
}

async function expectStopped(page: Page, what: string): Promise<void> {
  // Give a pause a moment to take effect (one frame may still be on its way).
  await page.waitForTimeout(300);
  const seen = await activity(page);
  expect(seen.frames, `${what}: animation frames in 1 s`).toBeLessThanOrEqual(1);
  expect(seen.changed, `${what}: the background changed`).toBe(false);
}

async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((hide) => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (hide ? "hidden" : "visible"),
    });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hide });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

async function downloadPage(page: Page): Promise<void> {
  const { url } = await uploadViaApi({
    filename: "background.txt",
    data: new TextEncoder().encode("still"),
  });
  await page.goto(url);
}

const PAGES = {
  upload: (page: Page) => logIn(page),
  download: downloadPage,
} as const;

test.describe("the animated background", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await countFrames(page);
  });
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  for (const [name, open] of Object.entries(PAGES)) {
    test(`stops while the ${name} page is hidden, and goes on when it is shown again`, async ({
      page,
    }) => {
      await open(page);
      await expectRunning(page, "visible");
      await setHidden(page, true);
      await expectStopped(page, "hidden");
      await setHidden(page, false);
      await expectRunning(page, "visible again");
    });

    test(`is one still frame on the ${name} page with reduced motion, not a bare page`, async ({
      page,
    }) => {
      // The same page with motion first: the measurement sees it run.
      await open(page);
      await expectRunning(page, "with motion");

      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.reload();
      if (name === "upload") {
        await expect(page.getByRole("button", { name: "Choose files" })).toBeEnabled();
      }
      await expect(page.locator("#shader-bg canvas")).toHaveCount(1);
      await page.waitForTimeout(2000); // the still is drawn once the shader is ready
      await expectStopped(page, "reduced motion");
      const still = await page.screenshot({ clip: CORNER });
      await page.addStyleTag({ content: "#shader-bg{visibility:hidden}" });
      const bare = await page.screenshot({ clip: CORNER });
      expect(still.equals(bare), "the still frame is drawn, not the bare page").toBe(false);
    });
  }

  test("stops while an upload runs and goes on once it is done", async ({ page, tmp }) => {
    const file = await randomFile(tmp, 51 * MiB, "background busy.bin");
    await logIn(page);
    await expectRunning(page, "idle");

    const held: Route[] = [];
    await page.route("**/api/uploads/*/parts/*", (route) => {
      if (new URL(route.request().url()).pathname.endsWith("/parts/2")) held.push(route);
      else return route.fallback();
    });
    await page.locator("#file-input").setInputFiles(file.path);
    await expect(page.locator("#state-uploading")).toBeVisible();
    await expect.poll(() => held.length, { message: "part 2 in flight" }).toBeGreaterThan(0);
    await expectStopped(page, "uploading");

    await held[0]!.fallback();
    await shareLink(page);
    await expectRunning(page, "done");
  });
});
