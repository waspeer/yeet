// The upload page on a bad connection, as seen on a real iPhone (Safari, 5G
// and wifi): the retry note must go away once the upload recovers; a part
// (or a JSON request) that goes silent without an error must be aborted and
// sent again instead of hanging forever; and after a failed attempt the page
// must go back to 2 parts in flight once parts succeed again.
//
// Silence is simulated with page.route() holding a request without ever
// answering it. The page's test hook (`window.__yeetE2E`, see
// docs/design/api.md, "Upload page module") lowers the stall timeouts so the
// tests take seconds.

import type { Page, Request, Route } from "@playwright/test";
import {
  deleteUpload,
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

function isComplete(request: Request): boolean {
  return request.method() === "POST" && /\/api\/uploads\/[^/]+\/complete$/.test(request.url());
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

  // Parts of 64 KiB (the create's answer rewritten; the parts and the
  // complete answered here, since the server insists on its 50 MiB), so 17
  // parts take a second. Parts 1 and 9 fail once each.
  test("after a failed part, 1 in flight until 3 parts succeed, then 2 again", async ({
    page,
    tmp,
  }) => {
    const { log, recoveries, violations } = await inFlight(page, tmp, [1, 9]);
    expect(violations, JSON.stringify(log)).toEqual([]);
    expect(recoveries, `back to 2 in flight after both failures: ${JSON.stringify(log)}`).toBe(2);
  });

  // Part 1 fails; part 2 and part 1's retry succeed (2 in a row, at 1 in
  // flight); then part 3 fails: the count starts again from 0, so parts 3,
  // 4 and 5 still go one at a time.
  test("a failure while at 1 in flight starts the count of parts in a row again", async ({
    page,
    tmp,
  }) => {
    const { log, recoveries, violations } = await inFlight(page, tmp, [1, 3]);
    expect(violations, JSON.stringify(log)).toEqual([]);
    expect(recoveries, `back to 2 in flight once: ${JSON.stringify(log)}`).toBe(1);
  });

  // The note must go once the retried part sends bytes again (`resumed`),
  // not only at its acknowledgement. A request held by page.route() reports
  // no upload progress in any engine, so the retry goes over the real
  // network: in Chromium throttled (600 KiB in about 4 s), so the note must
  // be gone well before the part's answer; WebKit and Firefox have no
  // throttle in Playwright and only check that the note goes.
  test("the retry note goes as soon as the retried part sends again, before its answer", async ({
    page,
    tmp,
    browserName,
  }) => {
    const file = await randomFile(tmp, 600 * KiB, "resumed.bin");
    await logIn(page);
    await page.route("**/api/uploads/*/parts/*", async (route) => {
      // The retry comes after the backoff (1 s ± 25%), not intercepted.
      await route.fulfill({ status: 503, json: { error: "try again" } });
      await page.unroute("**/api/uploads/*/parts/*");
    });
    if (browserName === "chromium") {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: 150 * 1024,
      });
    }
    let answeredAt = 0;
    page.on("response", (res) => {
      if (partNumber(res.request()) !== null && res.ok()) answeredAt = Date.now();
    });
    await page.locator("#file-input").setInputFiles(file.path);
    await expect(page.locator("#up-note")).toHaveText(HICCUP);
    // Unthrottled, the part may be done at once ("Finishing…").
    await expect(page.locator("#up-note")).not.toHaveText(HICCUP);
    const clearedAt = Date.now();
    const url = await shareLink(page);
    if (browserName === "chromium") {
      expect(answeredAt, "the part's answer came").toBeGreaterThan(0);
      expect(
        answeredAt - clearedAt,
        "the note went while the part was still sending",
      ).toBeGreaterThan(1000);
    }
    expect(await downloadSha256(url)).toEqual({ sha256: file.sha256, size: file.size });
  });

  test("a create that gets no answer is given up and sent again", async ({ page, tmp }) => {
    await setHook(page, { stallMs: 2000 });
    const file = await randomFile(tmp, 10 * KiB, "create silent.bin");
    await logIn(page);
    const creates: number[] = [];
    await page.route("**/api/uploads", (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      creates.push(Date.now());
      if (creates.length === 1) return; // never answered
      return route.fallback();
    });
    // The part is held, so the upload is still running once the create's
    // retry got through: the note must be gone by then (on `started`).
    const held: Route[] = [];
    await page.route("**/api/uploads/*/parts/*", (route) => {
      held.push(route);
    });
    await page.locator("#file-input").setInputFiles(file.path);
    await expect(page.locator("#up-note")).toHaveText(HICCUP, { timeout: 10_000 });
    await eventually(() => held.length > 0, { message: "the part in flight" });
    await expect(page.locator("#up-note")).toHaveText("");
    await held[0]!.fallback();
    const url = await shareLink(page, 20_000);
    expect(creates).toHaveLength(2);
    // Given up after 2 s, sent again after the backoff (1 s ± 25%).
    expect(creates[1]! - creates[0]!).toBeGreaterThanOrEqual(2000 + 700);
    expect(await downloadSha256(url)).toEqual({ sha256: file.sha256, size: file.size });
  });

  // The create's own AbortController follows stop(): Cancel aborts it at
  // once, not after its timeout (30 s) or when the page terminates the
  // worker (15 s). Playwright reports no `requestfailed` for a Web Worker's
  // aborted request in Firefox (checked with a bare page: the fetch does
  // reject with AbortError), so there only the page's side is checked.
  test("Cancel aborts a create that gets no answer at once", async ({ page, tmp, browserName }) => {
    const file = await randomFile(tmp, 10 * KiB, "cancel create.bin");
    await logIn(page);
    let held = false;
    await page.route("**/api/uploads", (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      held = true; // never answered
    });
    const aborted = new Promise<number>((resolve) => {
      page.on("requestfailed", (request) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === "/api/uploads") {
          resolve(Date.now());
        }
      });
    });
    await page.locator("#file-input").setInputFiles(file.path);
    await eventually(() => held, { message: "the create in flight" });
    const cancelledAt = Date.now();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.locator("#idle-note")).toHaveText("Upload cancelled.");
    if (browserName === "firefox") return;
    const abortedAt = await Promise.race([
      aborted,
      new Promise<number>((resolve) => setTimeout(() => resolve(0), 5000)),
    ]);
    expect(abortedAt, "the create aborted within 5 s of Cancel").toBeGreaterThan(0);
    expect(abortedAt - cancelledAt).toBeLessThan(5000);
  });

  // A slow uplink is not a stall: the part takes several times stallMs in
  // all, but reports progress all along. Chromium throttles the upload
  // (DevTools network conditions); WebKit and Firefox have no throttle in
  // Playwright, so there the part is only sent with the same short stallMs.
  test("a slow part that keeps sending is not aborted as a stall", async ({
    page,
    tmp,
    browserName,
  }) => {
    await setHook(page, { stallMs: 1000 });
    const file = await randomFile(tmp, 600 * KiB, "slow uplink.bin");
    await logIn(page);
    const attempts: number[] = [];
    page.context().on("request", (request) => {
      if (partNumber(request) !== null) attempts.push(Date.now());
    });
    if (browserName === "chromium") {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: 150 * 1024, // bytes/s: 600 KiB in about 4 s
      });
    }
    const started = Date.now();
    await page.locator("#file-input").setInputFiles(file.path);
    const url = await shareLink(page, 40_000);
    if (browserName === "chromium") {
      expect(Date.now() - started, "the throttle took effect").toBeGreaterThan(3000);
    }
    expect(attempts, "one attempt, never aborted").toHaveLength(1);
    expect(await downloadSha256(url)).toEqual({ sha256: file.sha256, size: file.size });
  });
});

/**
 * Upload 17 parts of 64 KiB, the parts in `fail` failing once each; log
 * every part request's start, end or failure with the number in flight,
 * and walk the log: after each failure no part may start next to another
 * until 3 parts have succeeded; after that, two must be in flight again;
 * never more than 2.
 */
async function inFlight(
  page: Page,
  tmp: string,
  fail: number[],
): Promise<{ log: unknown[]; recoveries: number; violations: string[] }> {
  const file = await randomFile(tmp, 1 * MiB + 1, "concurrency.bin");
  await logIn(page);
  let id = "";
  await page.route("**/api/uploads", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { id: string; part_size: number };
    id = body.id;
    await route.fulfill({ response, json: { ...body, part_size: 64 * KiB } });
  });
  type Event = { kind: "start" | "end" | "fail"; n: number; open: number };
  const log: Event[] = [];
  const failOnce = new Set(fail);
  let open = 0;
  await page.route("**/api/uploads/*/parts/*", async (route) => {
    const n = partNumber(route.request())!;
    open++;
    log.push({ kind: "start", n, open });
    if (failOnce.delete(n)) {
      open--;
      log.push({ kind: "fail", n, open });
      return route.abort("connectionreset");
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    open--;
    log.push({ kind: "end", n, open });
    return route.fulfill({ json: { etag: `"etag-${n}"` } });
  });
  await page.route("**/api/uploads/*/complete", (route) =>
    isComplete(route.request())
      ? route.fulfill({ json: { url: `${new URL(page.url()).origin}/${id}` } })
      : route.fallback(),
  );
  await page.locator("#file-input").setInputFiles(file.path);
  await shareLink(page, 30_000);
  expect(log.filter((e) => e.kind === "end")).toHaveLength(17);

  let mode: "two" | "one" = "two";
  let streak = 0;
  let recoveries = 0;
  const violations: string[] = [];
  for (const event of log) {
    if (event.kind === "fail") {
      mode = "one";
      streak = 0;
    } else if (event.kind === "end" && mode === "one" && ++streak >= 3) {
      mode = "two";
      streak = -1; // waiting to see two in flight
    } else if (event.kind === "end" && mode === "two" && streak === -1) {
      // After the 3rd in a row, two start at once, before any part ends.
      violations.push(`part ${event.n} ended while still 1 in flight after 3 in a row`);
    } else if (event.kind === "start") {
      if (event.open > 2) violations.push(`part ${event.n} with ${event.open} in flight`);
      if (mode === "one" && event.open > 1) violations.push(`part ${event.n} next to another`);
      if (mode === "two" && streak === -1 && event.open === 2) {
        recoveries++;
        streak = 0;
      }
    }
  }
  if (id) await deleteUpload(id);
  return { log, recoveries, violations };
}
