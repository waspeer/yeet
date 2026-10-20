// The upload page at phone width (an iPhone SE's 375 × 667 CSS pixels), in
// every engine: no sideways scrolling, touch-size targets (44 px, Apple's
// minimum), fields at 16 px (iOS Safari zooms into smaller ones on focus),
// and the file picker behind "Choose file". Playwright's engines on the
// desktop are not iOS Safari: the real phone is a human test.

import type { Route } from "@playwright/test";
import {
  accountButton,
  downloadSha256,
  expect,
  expectPhoneLayout,
  KiB,
  logIn,
  openAccountMenu,
  randomFile,
  server,
  shareLink,
  test,
} from "../../lib/index.js";

test.use({ viewport: { width: 375, height: 667 } });

test.describe("upload page at phone width", () => {
  test("login, idle and done fit the screen with touch-size targets", async ({ page, tmp }) => {
    await page.goto("/upload");
    await expectPhoneLayout(page, "login");

    await logIn(page);
    await expectPhoneLayout(page, "idle");

    // A long name must wrap, not widen the page.
    const file = await randomFile(tmp, 10 * KiB, `${"a-very-long-file-name-".repeat(6)}.wav`);
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Choose file" }).click();
    await (await chooser).setFiles(file.path);
    const url = await shareLink(page);
    expect(url.startsWith(server.baseURL)).toBe(true);
    await expectPhoneLayout(page, "done");
    expect(await downloadSha256(url)).toEqual({ sha256: file.sha256, size: file.size });
  });

  test("the account menu fits the screen, closed and open, clear of the window", async ({
    page,
  }) => {
    await logIn(page);
    const button = accountButton(page);
    await expectPhoneLayout(page, "menu closed");
    const box = (await button.boundingBox())!;
    const win = (await page.locator(".win").boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    expect(box.y + box.height).toBeLessThanOrEqual(win.y);

    await openAccountMenu(page);
    await expectPhoneLayout(page, "menu open");
    const menu = (await page.getByRole("menu", { name: "Account" }).boundingBox())!;
    expect(menu.x).toBeGreaterThanOrEqual(0);
    expect(menu.x + menu.width).toBeLessThanOrEqual(375);
    for (const row of await page
      .locator("#account-menu .menu-info, #account-menu .menu-item")
      .all()) {
      expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
  });

  test("the account button is a 44 px square, clear of a window taller than the screen", async ({
    page,
  }) => {
    await logIn(page);
    const button = accountButton(page);
    // The shared phone CSS gives every button 44 px of height; the width is the menu's own.
    const box = (await button.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);

    // On a short screen the window no longer floats in the middle: it starts
    // at the body's top padding, which must clear the button.
    await page.setViewportSize({ width: 375, height: 420 });
    const win = (await page.locator(".win").boundingBox())!;
    expect(win.height).toBeGreaterThan(420 - 2 * 16);
    const short = (await button.boundingBox())!;
    expect(short.y + short.height).toBeLessThanOrEqual(win.y);
  });

  test("the uploading and error states fit the screen", async ({ page, tmp }) => {
    const file = await randomFile(tmp, 10 * KiB, "refused.bin");
    await logIn(page);
    const held: Route[] = [];
    await page.route("**/api/uploads/*/parts/*", (route) => void held.push(route));
    await page.locator("#file-input").setInputFiles(file.path);
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await expectPhoneLayout(page, "uploading");
    // The part is refused: the error state.
    await held[0]!.fulfill({ status: 413, json: { error: "Part larger than part_size" } });
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
    await expectPhoneLayout(page, "error");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });
});
