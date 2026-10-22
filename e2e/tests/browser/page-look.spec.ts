// What a real iPhone showed that desktop engines hide:
//
// - iOS Safari draws a button whose `color` the page does not set in the
//   system blue (its UA stylesheet), so Cancel had blue text. Desktop
//   engines default to black, so the test stands in for iOS's UA rule with
//   a cascade layer (which, like a UA rule, loses to every unlayered page
//   rule): any button or link that still comes out blue takes its colour
//   from the "browser", not from the page.

import type { Page } from "@playwright/test";
import { expect, logIn, openAccountMenu, test, uploadViaApi } from "../../lib/index.js";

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
