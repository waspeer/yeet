// The upload page's account menu, as the server renders it: this yeet's host
// (from the request URL only, HTML-escaped as on the welcome page), the
// session's end (the expiry signed into the cookie), and Log out as a POST
// form. Never the token or the cookie value. Runs the Worker's own handler
// in Node, so a crafted host can reach it.

import { createHash, createHmac } from "node:crypto";
import { clientIp, expect, loginCookie, server, sessionFetch, test } from "../../lib/index.js";
import { StrictBucket } from "../../lib/strict-r2.js";
import { WORKER_TOKEN, workerFetch } from "../../lib/worker-node.js";

/** A session cookie for WORKER_TOKEN, as createSession() makes it. */
function session(expires: number): string {
  const key = createHash("sha256").update(`yeet-session:${WORKER_TOKEN}`).digest();
  const sig = createHmac("sha256", key).update(`session:v1:${expires}`).digest("base64url");
  return `v1.${expires}.${sig}`;
}

function hostText(html: string): string | undefined {
  return /<strong id="account-host">([^<]*)<\/strong>/.exec(html)?.[1];
}

function expiresAttr(html: string): string | undefined {
  return /data-expires="(\d+)"/.exec(html)?.[1];
}

test.describe("account menu on the upload page", () => {
  test("shows the host and the cookie's own expiry, a POST logout, no secrets", async () => {
    const expires = Math.floor(Date.now() / 1000) + 12_345;
    const cookie = session(expires);
    const res = await workerFetch(
      new StrictBucket({ maxCalls: 0 }),
      new Request("https://yeet.example.workers.dev/upload", {
        headers: { Cookie: `yeet_session=${cookie}`, "X-Forwarded-Host": "evil.example" },
      }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(hostText(html)).toBe("yeet.example.workers.dev");
    expect(html).not.toContain("evil.example");
    // The expiry in the cookie, not now + 90 days: what the server will enforce.
    expect(expiresAttr(html)).toBe(String(expires));
    expect(html).toContain(`datetime="${new Date(expires * 1000).toISOString()}"`);
    expect(html).toContain('<form method="POST" action="/logout" role="none">');
    expect(html).toMatch(/<button type="submit" class="menu-item"\s+role="menuitem"/);
    expect(html).not.toContain(cookie);
    expect(html).not.toContain(cookie.split(".")[2]);
    expect(html).not.toContain(WORKER_TOKEN);
  });

  test("a host with HTML-special characters is escaped", async () => {
    // The URL parser keeps these in a host (see welcome-verifier-2d.spec.ts).
    const host = `a"autofocus"onfocus="alert(1)'&b.example`;
    const url = new URL(`https://${host}/upload`);
    expect(url.host).toBe(host);
    const res = await workerFetch(
      new StrictBucket({ maxCalls: 0 }),
      new Request(url, {
        headers: { Cookie: `yeet_session=${session(Math.floor(Date.now() / 1000) + 60)}` },
      }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(hostText(html)).toBe(`a&quot;autofocus&quot;onfocus=&quot;alert(1)'&amp;b.example`);
    expect(html).not.toContain(host);
    expect(html).not.toContain('"autofocus"');
  });

  test("without a valid session there is no menu (login form)", async () => {
    const res = await workerFetch(
      new StrictBucket({ maxCalls: 0 }),
      new Request("https://yeet.test/upload", {
        headers: { Cookie: `yeet_session=${session(Math.floor(Date.now() / 1000) - 1)}` },
      }),
    );
    const html = await res.text();
    expect(html).toContain('action="/login"');
    expect(html).not.toContain("account-menu");
  });

  test("wrangler dev: a real login's page ends the session 90 days after the login", async () => {
    const cookie = await loginCookie({ ip: clientIp() });
    const html = await (await sessionFetch("/upload", cookie)).text();
    expect(hostText(html)).toBe(new URL(server.baseURL).host);
    const value = cookie.slice(cookie.indexOf("=") + 1);
    expect(expiresAttr(html)).toBe(value.split(".")[1]);
    const expires = Number(expiresAttr(html));
    expect(Math.abs(expires - (Date.now() / 1000 + 90 * 86_400))).toBeLessThan(60);
    expect(html).not.toContain(value);
  });
});
