// Opens a page with the browser harness (browser.ts) in it, for
// tests/browser/zip-*.spec.ts. It is served by page.route() from an https
// origin, so it is a secure context like the real upload page.

import type { Page } from "@playwright/test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ENTRY = fileURLToPath(new URL("browser.ts", import.meta.url));
const WORKER_PACKAGE = fileURLToPath(
  new URL("../../../packages/worker/package.json", import.meta.url),
);
const ORIGIN = "https://zip-harness.test";

let html: string | undefined;
async function harnessPage(): Promise<string> {
  if (!html) {
    // esbuild from packages/worker (the harness installs its dependencies).
    const esbuild = createRequire(WORKER_PACKAGE)("esbuild") as {
      build(options: object): Promise<{ outputFiles: { text: string }[] }>;
    };
    const out = await esbuild.build({
      entryPoints: [ENTRY],
      bundle: true,
      format: "iife",
      target: "es2022",
      write: false,
    });
    html = `<!doctype html><meta charset="utf-8"><title>zip harness</title><script>${out.outputFiles[0]!.text}</script>`;
  }
  return html;
}

/** Load the harness: `window.zipHarness` is there when this resolves. */
export async function zipHarnessPage(page: Page): Promise<void> {
  const body = await harnessPage();
  await page.route(`${ORIGIN}/**`, (route) => route.fulfill({ body, contentType: "text/html" }));
  await page.goto(`${ORIGIN}/`);
}
