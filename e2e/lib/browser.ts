// Helpers for driving the browser upload page (/upload).

import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  expect,
  type ElementHandle,
  type FileChooser,
  type Locator,
  type Page,
} from "@playwright/test";
import { server } from "./env.js";

/**
 * Pick a folder on a `webkitdirectory` input (a locator, or the file
 * chooser the page opened), and resolve once the page has its files.
 *
 * Not `setInputFiles(dir)` alone: for a folder, Playwright 1.63 waits for
 * the input's `input` event with a listener it adds through an evaluate
 * sent alongside the files, not before them. When the browser lists a
 * small folder faster than that evaluate arrives (seen in WebKit under
 * load), the event fires first and setInputFiles never resolves, although
 * the page got the files (round 2D). So the listener here is in place
 * before the files are set, and the call that may hang is not waited for.
 */
export async function setFolder(target: Locator | FileChooser, dir: string): Promise<void> {
  const input = (
    "element" in target && typeof target.element === "function" ? target.element() : target
  ) as Pick<ElementHandle<HTMLInputElement>, "evaluate" | "setInputFiles">;
  await input.evaluate((el) => {
    (el as unknown as { __picked: Promise<void> }).__picked = new Promise((resolve) =>
      el.addEventListener("input", () => resolve(), { once: true }),
    );
  });
  const setting = input.setInputFiles(dir);
  // May never settle (see above); it is dropped when the page closes.
  setting.catch(() => {});
  await Promise.race([
    setting,
    input.evaluate((el) => (el as unknown as { __picked: Promise<void> }).__picked),
  ]);
}

/** Log in through the real form on /upload, as a person would. */
export async function logIn(page: Page): Promise<void> {
  await page.goto("/upload");
  const field = page.locator('input[name="token"]');
  await field.fill(server.token);
  await Promise.all([
    page.waitForResponse(
      (res) => res.url().endsWith("/login") && res.request().method() === "POST",
    ),
    field.press("Enter"),
  ]);
  // Enabled once the page script has attached its handlers.
  await expect(page.getByRole("button", { name: "Choose file" })).toBeEnabled();
}

/** The account menu's button, top right of the upload page. */
export function accountButton(page: Page): Locator {
  return page.getByRole("button", { name: "Account" });
}

/** Open the account menu (if closed) and return its Log out item. */
export async function openAccountMenu(page: Page): Promise<Locator> {
  const button = accountButton(page);
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
  await expect(page.getByRole("menu", { name: "Account" })).toBeVisible();
  return page.getByRole("menuitem", { name: "Log out" });
}

/** Log out through the account menu, as a person would; resolves on the login form. */
export async function logOut(page: Page): Promise<void> {
  const item = await openAccountMenu(page);
  await Promise.all([page.waitForURL("**/upload"), item.click()]);
  await expect(page.locator('input[name="token"]')).toBeVisible();
}

/**
 * Drop a file on the upload page the way a drag from Finder does: a `drop`
 * event whose DataTransfer holds the File. The File comes from a helper
 * `<input type=file>` filled by Playwright, so even large files are not copied
 * through the test protocol. Dispatches dragenter/dragover/drop on the drop zone.
 */
export async function dropFile(page: Page, path: string): Promise<void> {
  await page.evaluate(() => {
    const helper = document.createElement("input");
    helper.type = "file";
    helper.id = "e2e-drop-source";
    helper.hidden = true;
    document.body.append(helper);
  });
  await page.locator("#e2e-drop-source").setInputFiles(path);
  await page.evaluate(() => {
    const helper = document.getElementById("e2e-drop-source") as HTMLInputElement;
    const data = new DataTransfer();
    data.items.add(helper.files![0]!);
    helper.remove();
    const target = document.getElementById("drop")!;
    for (const type of ["dragenter", "dragover", "drop"]) {
      target.dispatchEvent(
        new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }),
      );
    }
  });
}

/** Drop several files at once (a real DataTransfer, as dropFile()). */
export async function dropFiles(page: Page, paths: string[]): Promise<void> {
  await page.evaluate(() => {
    const helper = document.createElement("input");
    helper.type = "file";
    helper.multiple = true;
    helper.id = "e2e-drop-source";
    helper.hidden = true;
    document.body.append(helper);
  });
  await page.locator("#e2e-drop-source").setInputFiles(paths);
  await page.evaluate(() => {
    const helper = document.getElementById("e2e-drop-source") as HTMLInputElement;
    const data = new DataTransfer();
    for (const file of helper.files!) data.items.add(file);
    helper.remove();
    const target = document.getElementById("drop")!;
    for (const type of ["dragenter", "dragover", "drop"]) {
      target.dispatchEvent(
        new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }),
      );
    }
  });
}

/**
 * A file or folder to drop with dropTree(): a file on disk (`source`), a
 * file made in the page (`text`, with `lastModified`), or a folder
 * (`children`, with its `mtime`).
 */
export interface DropNode {
  name: string;
  source?: string;
  text?: string;
  lastModified?: number;
  children?: DropNode[];
  mtime?: number;
}

/** The DropNode of a folder on disk, as Finder would drop it (everything, .DS_Store included). */
export async function treeOf(dir: string): Promise<DropNode> {
  const children: DropNode[] = [];
  for (const name of (await readdir(dir)).sort()) {
    const path = join(dir, name);
    const st = await stat(path);
    children.push(st.isDirectory() ? await treeOf(path) : { name, source: path });
  }
  return { name: basename(dir), children, mtime: (await stat(dir)).mtimeMs };
}

/**
 * Drop files and folders on the upload page. No test can make a browser
 * drop a real folder, so the drop event carries stand-ins for what the
 * browser hands out (webkitGetAsEntry() FileSystemEntry objects: isFile,
 * isDirectory, name, file(), createReader().readEntries() in batches, and
 * Chromium's getMetadata() for a folder's date), around real File objects:
 * those of files on disk come from a helper file input, so they are backed
 * by the file (a rename makes their reads fail, as on an iPhone).
 */
export async function dropTree(page: Page, nodes: DropNode[]): Promise<void> {
  const sources: string[] = [];
  const index = (node: DropNode): unknown => ({
    ...node,
    source: undefined,
    index: node.source ? sources.push(node.source) - 1 : undefined,
    children: node.children?.map(index),
  });
  const indexed = nodes.map(index);
  await page.evaluate(() => {
    const helper = document.createElement("input");
    helper.type = "file";
    helper.multiple = true;
    helper.id = "e2e-drop-source";
    helper.hidden = true;
    document.body.append(helper);
  });
  if (sources.length) await page.locator("#e2e-drop-source").setInputFiles(sources);
  await page.evaluate((tree) => {
    type Node = {
      name: string;
      index?: number;
      text?: string;
      lastModified?: number;
      children?: Node[];
      mtime?: number;
    };
    const helper = document.getElementById("e2e-drop-source") as HTMLInputElement;
    const files = [...(helper.files ?? [])];
    helper.remove();
    const later = (fn: () => void) => setTimeout(fn, 0);
    const make = (node: Node, parent: string): unknown => {
      const fullPath = `${parent}/${node.name}`;
      if (node.children) {
        const children = node.children;
        return {
          isFile: false,
          isDirectory: true,
          name: node.name,
          fullPath,
          createReader() {
            // Two batches, then none, as Chromium hands out 100 at a time.
            const batches = [children.slice(0, 2), children.slice(2), []];
            return {
              readEntries(ok: (entries: unknown[]) => void) {
                const batch = batches.shift() ?? [];
                later(() => ok(batch.map((child) => make(child, fullPath))));
              },
            };
          },
          getMetadata(ok: (m: { modificationTime: Date }) => void) {
            later(() => ok({ modificationTime: new Date(node.mtime ?? Date.now()) }));
          },
        };
      }
      const file =
        node.index !== undefined
          ? files[node.index]!
          : new File([node.text ?? ""], node.name, { lastModified: node.lastModified });
      return {
        isFile: true,
        isDirectory: false,
        name: node.name,
        fullPath,
        file(ok: (file: File) => void) {
          later(() => ok(file));
        },
      };
    };
    const entries = tree.map((node) => make(node as Node, ""));
    const data = {
      files: [],
      items: entries.map((entry) => ({
        kind: "file",
        type: "",
        webkitGetAsEntry: () => entry,
        getAsFile: () => null,
      })),
      types: ["Files"],
      dropEffect: "none",
    };
    const target = document.getElementById("drop")!;
    for (const type of ["dragenter", "dragover", "drop"]) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: data });
      target.dispatchEvent(event);
    }
  }, indexed);
}

/**
 * Record, from page load on, every value of the progress bar and the main
 * thread's responsiveness: a 10 ms setInterval whose worst lateness is kept
 * in `window.__e2e.maxLagMs` (reset with resetLag()).
 */
export async function instrumentUploadPage(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state = { progress: [] as number[], maxLagMs: 0, lagSamples: 0 };
    (window as unknown as { __e2e: typeof state }).__e2e = state;
    let last = performance.now();
    setInterval(() => {
      const now = performance.now();
      state.maxLagMs = Math.max(state.maxLagMs, now - last - 10);
      state.lagSamples++;
      last = now;
    }, 10);
    // Observe the whole document from the start, so no update can be missed
    // however early the page script runs (an observer attached on
    // DOMContentLoaded missed every update once in Firefox).
    new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target as HTMLProgressElement;
        if (target.id === "bar") state.progress.push(target.value);
      }
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["value"] });
  });
}

export interface PageStats {
  progress: number[];
  maxLagMs: number;
  lagSamples: number;
}

export function pageStats(page: Page): Promise<PageStats> {
  return page.evaluate(() => (window as unknown as { __e2e: PageStats }).__e2e);
}

export async function resetStats(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = (window as unknown as { __e2e: PageStats }).__e2e;
    state.progress = [];
    state.maxLagMs = 0;
    state.lagSamples = 0;
  });
}

/** Wait for the done state and return the share link shown. */
export async function shareLink(page: Page, timeout = 60_000): Promise<string> {
  await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible({ timeout });
  return page.locator("#link").inputValue();
}

// ---------------------------------------------------------------------------
// Phone width (an iPhone SE: 375 × 667): no sideways scrolling, targets of at
// least 44 px (Apple's minimum), fields at 16 px (iOS zooms into smaller ones).
// ---------------------------------------------------------------------------

export interface LayoutProblems {
  scrollWidth: number;
  width: number;
  small: string[];
  outside: string[];
  smallText: string[];
}

/** Everything wrong with the visible layout at this width. */
export function layoutProblems(page: Page): Promise<LayoutProblems> {
  return page.evaluate(() => {
    const width = window.innerWidth;
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const name = (el: Element) =>
      `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""} "${(el.textContent ?? "").trim().slice(0, 20)}"`;
    const targets = [
      ...document.querySelectorAll("button, select, input:not([type=file]), a.button"),
    ].filter(visible);
    const small: string[] = [];
    const outside: string[] = [];
    for (const el of targets) {
      const rect = el.getBoundingClientRect();
      if (rect.height < 44) small.push(`${name(el)}: ${rect.height.toFixed(0)} px high`);
      if (rect.left < 0 || rect.right > width) outside.push(name(el));
    }
    const smallText = [...document.querySelectorAll("select, input:not([type=file])")]
      .filter(visible)
      .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16)
      .map(name);
    return {
      scrollWidth: document.documentElement.scrollWidth,
      width,
      small,
      outside,
      smallText,
    };
  });
}

export async function expectPhoneLayout(page: Page, state: string): Promise<void> {
  const problems = await layoutProblems(page);
  expect(problems.scrollWidth, `${state}: page wider than the screen`).toBeLessThanOrEqual(
    problems.width,
  );
  expect(problems.small, `${state}: targets under 44 px`).toEqual([]);
  expect(problems.outside, `${state}: targets off screen`).toEqual([]);
  expect(problems.smallText, `${state}: fields under 16 px`).toEqual([]);
}
