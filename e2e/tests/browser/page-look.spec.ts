// What a real iPhone showed that desktop engines hide:
//
// - iOS Safari draws a button whose `color` the page does not set in the
//   system blue (its UA stylesheet), so Cancel had blue text. Desktop
//   engines default to black, so the test stands in for iOS's UA rule with
//   a cascade layer (which, like a UA rule, loses to every unlayered page
//   rule): any button or link that still comes out blue takes its colour
//   from the "browser", not from the page.
// - Dates followed the phone's language ("19 januari 2027" between English
//   labels). The pages are English, so their dates must be too, whatever the
//   browser's locale: tested with Playwright's `locale: "nl-NL"`.

import type { Page } from "@playwright/test";
import {
  expect,
  KiB,
  logIn,
  openAccountMenu,
  randomFile,
  shareLink,
  test,
  uploadViaApi,
} from "../../lib/index.js";

const SYSTEM_BLUE = "rgb(0, 122, 255)";
const IOS_UA = `@layer ios-ua {
  button, button:disabled, input[type=button], input[type=submit], a, a:visited { color: ${SYSTEM_BLUE}; }
}`;

/** Every button and link in the document (hidden states included), with its computed colour. */
async function colours(page: Page): Promise<{ what: string; color: string }[]> {
  await page.addStyleTag({ content: IOS_UA });
  return page.evaluate(() =>
    [...document.querySelectorAll("button, a, input[type=button], input[type=submit]")].map(
      (el) => ({
        what: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.className ? `.${String(el.className).replace(/ /g, ".")}` : ""} "${(el.textContent ?? "").trim().slice(0, 24)}"${(el as HTMLButtonElement).disabled ? " (disabled)" : ""}`,
        color: getComputedStyle(el).color,
      }),
    ),
  );
}

function expectNoSystemBlue(found: { what: string; color: string }[], where: string): void {
  expect(found.length, `${where}: no buttons found`).toBeGreaterThan(0);
  const blue = found.filter((f) => f.color === SYSTEM_BLUE).map((f) => f.what);
  expect(blue, `${where}: buttons or links in the system colour`).toEqual([]);
  const other = found.filter((f) => !["rgb(0, 0, 0)", "rgb(255, 255, 255)"].includes(f.color));
  expect(other, `${where}: buttons or links in another colour`).toEqual([]);
}

test.describe("no button or link in the system's colour", () => {
  test("the welcome page", async ({ page }) => {
    await page.goto("/");
    expectNoSystemBlue(await colours(page), "/");
  });

  test("the login page", async ({ page }) => {
    await page.goto("/upload");
    expectNoSystemBlue(await colours(page), "login");
  });

  test("the upload page, every state's buttons, disabled ones too", async ({ page }) => {
    await logIn(page);
    // Disabled buttons too (Choose files is, until the page script is ready).
    await page.evaluate(() => {
      (document.getElementById("choose") as HTMLButtonElement).disabled = true;
      (document.getElementById("cancel") as HTMLButtonElement).disabled = true;
    });
    await openAccountMenu(page);
    expectNoSystemBlue(await colours(page), "upload");
  });

  test("the download page, with and without a password", async ({ page }) => {
    for (const password of [undefined, "pw"]) {
      const { url } = await uploadViaApi({
        filename: "colours.txt",
        data: new TextEncoder().encode("hello"),
        ...(password ? { password } : {}),
      });
      await page.goto(url);
      expectNoSystemBlue(await colours(page), `download${password ? " (password)" : ""}`);
    }
  });
});

test.describe("dates in English whatever the browser's language", () => {
  test.use({ locale: "nl-NL" });

  test("the account menu's session end", async ({ page }) => {
    await logIn(page);
    expect(await page.evaluate(() => navigator.language)).toBe("nl-NL");
    await openAccountMenu(page);
    const shown = (await page.locator("#session-end").textContent())!.trim();
    // 90 days from the login, in the browser's zone (±1 day for the clock).
    const candidates = await page.evaluate(() =>
      [-1, 0, 1].map((days) =>
        new Date(Date.now() + (90 + days) * 86_400_000).toLocaleDateString("en-US", {
          year: "numeric",
          month: "long",
          day: "numeric",
        }),
      ),
    );
    expect(candidates, `shown: "${shown}"`).toContain(shown);
    expect(shown).toMatch(
      /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}$/,
    );
  });

  test("the done state's expiry", async ({ page, tmp }) => {
    const file = await randomFile(tmp, 10 * KiB, "datum.bin");
    await logIn(page);
    await page.locator("#file-input").setInputFiles(file.path);
    await shareLink(page);
    await expect(page.locator("#done-expiry")).toHaveText(
      /^Works for 30 days, until (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, \d{4}\.$/,
    );
  });

  test("the download page's expiry", async ({ page }) => {
    const { url } = await uploadViaApi({
      filename: "datum.txt",
      data: new TextEncoder().encode("hallo"),
      expiresInSeconds: 30 * 86_400,
    });
    await page.goto(url);
    await expect(page.locator(".meta")).toContainText(
      /Expires on (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, \d{4}/,
    );
  });
});
