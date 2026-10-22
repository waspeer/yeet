// Screenshots of the upload page in each state, at desktop and phone width,
// for a person to judge the look: e2e/screenshots/2c/<engine>/
// (git-ignored, overwritten by every run). Login, idle, uploading (part 2
// of 2 held), "choose the file again" (the file taken away mid-upload, see
// upload-resume.spec.ts) and done (after continuing). The test also checks
// that each state is the one shown.

import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Request, Route } from "@playwright/test";
import {
  accountButton,
  dropTree,
  eventually,
  expect,
  logIn,
  MiB,
  openAccountMenu,
  randomFile,
  setFolder,
  shareLink,
  test,
  uploadViaApi,
} from "../../lib/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../screenshots/2c");
const WIDTHS = { desktop: { width: 1280, height: 800 }, phone: { width: 375, height: 667 } };

function isPart(request: Request, n: number): boolean {
  const match = new URL(request.url()).pathname.match(/^\/api\/uploads\/[^/]+\/parts\/(\d+)$/);
  return request.method() === "PUT" && !!match && Number(match[1]) === n;
}

test("screenshots of every state", async ({ page, tmp, browserName }) => {
  test.setTimeout(120_000);
  const dir = join(ROOT, browserName);
  await mkdir(dir, { recursive: true });
  const shoot = async (state: string) => {
    for (const [name, size] of Object.entries(WIDTHS)) {
      await page.setViewportSize(size);
      await page.screenshot({ path: join(dir, `${state}-${name}.png`), fullPage: true });
    }
    await page.setViewportSize(WIDTHS.desktop);
  };

  await page.goto("/upload");
  await expect(page.getByRole("button", { name: "Log in" })).toBeVisible();
  await shoot("1-login");

  await logIn(page);
  await page.getByLabel("Password (optional)").fill("velvet tractor");
  await shoot("2-idle");

  const file = await randomFile(tmp, 60 * MiB, "Final mix (master) v3.wav");
  const held: Route[] = [];
  await page.route("**/api/uploads/*/parts/*", (route) => {
    if (isPart(route.request(), 2)) held.push(route);
    else return route.fallback();
  });
  const part1 = page.waitForResponse((res) => isPart(res.request(), 1) && res.ok());
  await page.locator("#file-input").setInputFiles(file.path);
  await part1;
  await eventually(() => held.length > 0, { message: "part 2 in flight" });
  await expect(page.locator("#percent")).toHaveText("83%");
  await shoot("3-uploading");

  await rename(file.path, `${file.path}.away`);
  await held[0]!.abort("connectionreset");
  await expect(page.getByRole("button", { name: "Choose the file again" })).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await rename(`${file.path}.away`, file.path);
  await shoot("4-choose-again");

  await page.locator("#file-input").setInputFiles(file.path);
  await shareLink(page);
  await shoot("5-done");
});

// Round 2C+2: the states of zip uploads, to e2e/screenshots/2c2/<engine>/:
// idle (Choose files, Choose folder), a selection refused (a name
// collision), the warning before a selection too large to compress safely
// is stored (the limit lowered with the page's test hook), a folder being
// zipped and uploaded (part 2 held), its files lost (choose the folder
// again), and done.
test("screenshots of the zip states", async ({ page, tmp, browserName }) => {
  test.setTimeout(120_000);
  const dir = join(dirname(ROOT), "2c2", browserName);
  await mkdir(dir, { recursive: true });
  const shoot = async (state: string) => {
    for (const [name, size] of Object.entries(WIDTHS)) {
      await page.setViewportSize(size);
      await page.screenshot({ path: join(dir, `${state}-${name}.png`), fullPage: true });
    }
    await page.setViewportSize(WIDTHS.desktop);
  };
  await page.addInitScript(() => {
    (window as unknown as { __yeetE2E: unknown }).__yeetE2E = { maxUnsizedParts: 1 };
  });

  await logIn(page);
  await expect(page.getByRole("button", { name: "Choose folder" })).toBeVisible();
  await shoot("1-idle");

  await dropTree(page, [
    {
      name: "Stems",
      mtime: Date.now(),
      children: [
        { name: "Kick.wav", text: "a" },
        { name: "kick.wav", text: "b" },
      ],
    },
  ]);
  await expect(page.locator("#idle-error")).toBeVisible();
  await shoot("2-collision");

  const root = join(tmp, "Session – Final mix (v3)");
  await mkdir(join(root, "drums"), { recursive: true });
  await randomFile(root, 40 * MiB, "Final mix (master) v3.wav");
  await randomFile(join(root, "drums"), 15 * MiB, "kick.wav");
  await randomFile(join(root, "drums"), 5 * MiB, "snare.wav");
  await setFolder(page.locator("#folder-input"), root);
  await expect(page.getByRole("button", { name: "Upload anyway" })).toBeVisible();
  await shoot("3-too-large-warning");

  const held: Route[] = [];
  await page.route("**/api/uploads/*/parts/*", (route) => {
    if (isPart(route.request(), 2)) held.push(route);
    else return route.fallback();
  });
  const part1 = page.waitForResponse((res) => isPart(res.request(), 1) && res.ok());
  await page.getByRole("button", { name: "Upload anyway" }).click();
  await part1;
  await eventually(() => held.length > 0, { message: "part 2 in flight" });
  await expect(page.locator("#up-files")).toHaveText(/^File 3 of 3: /);
  await shoot("4-zip-progress");

  const snare = join(root, "drums", "snare.wav");
  await rename(snare, `${snare}.away`);
  await held[0]!.abort("connectionreset");
  await expect(page.getByRole("button", { name: "Choose the folder again" })).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await rename(`${snare}.away`, snare);
  await shoot("5-choose-folder-again");

  await setFolder(page.locator("#folder-input"), root);
  await shareLink(page, 60_000);
  await shoot("6-done");
});

// Round 2D: the welcome page on /, to e2e/screenshots/2d/<engine>/, at
// desktop and phone width.
test("screenshots of the welcome page", async ({ page, browserName }) => {
  const dir = join(dirname(ROOT), "2d", browserName);
  await mkdir(dir, { recursive: true });
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Upload files" })).toBeVisible();
  for (const [name, size] of Object.entries(WIDTHS)) {
    await page.setViewportSize(size);
    await page.screenshot({ path: join(dir, `welcome-${name}.png`), fullPage: true });
  }
});

// The account menu of the upload page (top right, outside the window),
// closed and open, to e2e/screenshots/menu/<engine>/, at desktop and phone
// width.
test("screenshots of the account menu", async ({ page, browserName }) => {
  const dir = join(dirname(ROOT), "menu", browserName);
  await mkdir(dir, { recursive: true });
  await logIn(page);
  for (const [name, size] of Object.entries(WIDTHS)) {
    await page.setViewportSize(size);
    await expect(accountButton(page)).toHaveAttribute("aria-expanded", "false");
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(dir, `menu-closed-${name}.png`), fullPage: true });
    if (name === "desktop") {
      await accountButton(page).hover();
      await page.screenshot({ path: join(dir, `menu-hover-${name}.png`), fullPage: true });
    }
    await openAccountMenu(page);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(dir, `menu-open-${name}.png`), fullPage: true });
    await page.keyboard.press("Escape");
    // No focus ring on the button in the next "closed" shot.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  }

  // The bare icon over the dark parts of the background too: a close-up of
  // the corner, light (the shader as drawn) and dark (the shader hidden, so
  // the page's #222 shows), at both widths.
  for (const [name, size] of Object.entries(WIDTHS)) {
    await page.setViewportSize(size);
    await page.mouse.move(0, 0);
    const clip = { x: size.width - 80, y: 0, width: 80, height: 70 };
    await page.screenshot({ path: join(dir, `icon-light-${name}.png`), clip });
    await page.addStyleTag({ content: "#shader-bg{visibility:hidden}" });
    await page.screenshot({ path: join(dir, `icon-dark-${name}.png`), clip });
    await page.addStyleTag({ content: "#shader-bg{visibility:visible}" });
  }
});

// The background with motion and as the still frame it becomes with
// reduced motion (the same dithered look, standing still), on the upload
// and the download page, to e2e/screenshots/shader/<engine>/, at desktop
// and phone width.
test("screenshots of the still background", async ({ page, browserName }) => {
  const dir = join(dirname(ROOT), "shader", browserName);
  await mkdir(dir, { recursive: true });
  const { url } = await uploadViaApi({
    filename: "Final mix (master) v3.wav",
    data: new TextEncoder().encode("still"),
  });
  const shoot = async (name: string) => {
    for (const [width, size] of Object.entries(WIDTHS)) {
      await page.setViewportSize(size);
      await page.waitForTimeout(500); // a resize draws a new frame
      await page.screenshot({ path: join(dir, `${name}-${width}.png`), fullPage: true });
    }
    await page.setViewportSize(WIDTHS.desktop);
  };
  for (const motion of ["no-preference", "reduce"] as const) {
    await page.emulateMedia({ reducedMotion: motion });
    const label = motion === "reduce" ? "still" : "animated";
    const state = motion === "reduce" ? "paused" : "running";
    if (motion === "reduce") await page.goto("/upload");
    else await logIn(page);
    await expect(page.getByRole("button", { name: "Choose files" })).toBeEnabled();
    await expect(page.locator("#shader-bg")).toHaveAttribute("data-shader", state);
    await shoot(`upload-${label}`);
    await page.goto(url);
    await expect(page.getByRole("button", { name: "Download" })).toBeVisible();
    await expect(page.locator("#shader-bg")).toHaveAttribute("data-shader", state);
    await shoot(`download-${label}`);
  }
});
