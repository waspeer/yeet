// The animated background (client.ts) on a browser that can draw it with
// neither WebGPU nor WebGL (both switched off before the page loads): the
// pages must still work. three.js's WebGL backend then throws on its null
// context ("getSupportedExtensions"), uncaught, inside the library (the
// Solid component of before did so too, once); any other uncaught error
// fails the test.

import type { Page } from "@playwright/test";
import { expect, logIn, test, uploadViaApi } from "../../lib/index.js";

const NO_CONTEXT = /getSupportedExtensions/;

async function withoutGpu(page: Page): Promise<string[]> {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "gpu", { configurable: true, get: () => undefined });
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      kind: string,
      ...rest: unknown[]
    ) {
      if (/webgl|webgpu/.test(kind)) return null;
      return (original as (...args: unknown[]) => unknown).call(this, kind, ...rest);
    } as typeof original;
  });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  return errors;
}

function expectOnlyNoContext(errors: string[]): void {
  expect(errors.filter((message) => !NO_CONTEXT.test(message))).toEqual([]);
}

test.describe("the background without WebGPU or WebGL", () => {
  test("the download page still works", async ({ page }) => {
    const errors = await withoutGpu(page);
    const { url } = await uploadViaApi({
      filename: "no-gpu.txt",
      data: new TextEncoder().encode("no gpu"),
    });
    await page.goto(url);
    expect(await page.evaluate(() => (navigator as { gpu?: unknown }).gpu)).toBeUndefined();
    // Past the 5 s after which client.ts applies its conditions anyway.
    await page.waitForTimeout(6000);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download" }).click(),
    ]);
    expect(download.suggestedFilename()).toBe("no-gpu.txt");
    expect(await download.failure()).toBeNull();
    expectOnlyNoContext(errors);
  });

  test("the upload page still works", async ({ page }) => {
    const errors = await withoutGpu(page);
    await logIn(page);
    await page.waitForTimeout(6000);
    await expect(page.getByRole("button", { name: "Choose file" })).toBeEnabled();
    await expect(page.locator("#shader-bg canvas")).toHaveCount(1);
    expectOnlyNoContext(errors);
  });
});
