// The browser upload page for a logged-in user (GET /upload with a valid
// session). The page is static apart from the account menu (this yeet's host
// and the session's end); public/upload.js drives it and runs the upload in a
// Web Worker (public/upload-worker.js), authenticated by the yeet_session
// cookie only. Nothing here may contain the UPLOAD_TOKEN or the cookie.
// index.ts serves uploadPage() with `Cache-Control: no-store`.

import { escHtml, layout } from "./template.js";

const DAY = 24 * 60 * 60;

/** Default link lifetime for browser uploads: 30 days. */
export const DEFAULT_EXPIRES_IN_SECONDS = 30 * DAY;

/**
 * The link lifetimes the page offers, in seconds. The longest is the API's
 * limit, 365 days (`expires_in`, see docs/design/api.md).
 */
export const EXPIRY_CHOICES: readonly { seconds: number; label: string }[] = [
  { seconds: DAY, label: "1 day" },
  { seconds: 7 * DAY, label: "7 days" },
  { seconds: 30 * DAY, label: "30 days" },
  { seconds: 90 * DAY, label: "90 days" },
  { seconds: 365 * DAY, label: "1 year" },
];

// Only what the shared layout has no class for: the options, the drop zone,
// the progress bar and the link field, in the layout's style.
const PAGE_CSS = `
.field{margin-bottom:12px}
.field input{margin-bottom:0}
.hint{color:#444;font-weight:normal;font-size:11px;margin-top:4px}
.drop{border:2px dashed #000;padding:24px 12px;text-align:center;line-height:2;margin-bottom:12px}
.drop.over{background:#eee}
.pickers{display:inline-flex;gap:8px;flex-wrap:wrap;justify-content:center}
.warning{border:2px solid #000;box-shadow:2px 2px 0 #000;padding:8px 10px;line-height:1.5;margin-bottom:4px}
.hint.center{text-align:center;margin:0 0 8px}
.row{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:12px}
progress{width:100%;height:16px;margin-bottom:8px}
input[readonly]{background:#fff}
.note{text-align:center;color:#444;margin-top:8px;min-height:1em}
.summary{text-align:center;line-height:1.8;margin-bottom:12px}
.account{position:absolute;top:12px;right:12px;z-index:2}
.account-button{width:30px;height:30px;padding:0;display:flex;align-items:center;justify-content:center;color:#000;background:transparent;border-color:transparent;box-shadow:none}
.account-button svg{display:block;width:16px;height:16px;filter:drop-shadow(1px 0 0 #fff) drop-shadow(-1px 0 0 #fff) drop-shadow(0 1px 0 #fff) drop-shadow(0 -1px 0 #fff)}
@media (hover:hover){.account-button:hover{background:#fff;border-color:#000;box-shadow:2px 2px 0 #000}}
.account-button:focus-visible{background:#fff;border-color:#000;outline:2px solid #000;outline-offset:2px;box-shadow:2px 2px 0 #000,0 0 0 6px #fff}
.account-button[aria-expanded=true]{background:#000;color:#fff;border-color:#000;box-shadow:2px 2px 0 #000}
.account-button[aria-expanded=true] svg{filter:none}
.menu{position:absolute;top:calc(100% + 6px);right:0;width:max-content;min-width:200px;max-width:calc(100vw - 24px);background:#fff;border:2px solid #000;box-shadow:3px 3px 0 #000;padding:4px 0}
.menu-info{padding:4px 16px;line-height:16px;color:#444;overflow-wrap:anywhere}
.menu-info strong{color:#000;font-weight:normal}
.menu-sep{border-top:1px dotted #000;margin:4px 0}
.menu form{display:block}
.menu .menu-item{display:block;width:100%;text-align:left;border:0;box-shadow:none;background:#fff;color:#000;padding:4px 16px;line-height:16px}
.menu .menu-item:hover,.menu .menu-item:focus{background:#000;color:#fff;outline:none}
.menu .menu-item:active{transform:none}
@media (max-width:480px),(pointer:coarse){
body{padding-top:68px}
.account-button{width:44px;height:44px}
.account-button svg{width:24px;height:24px}
.menu-info,.menu .menu-item{min-height:44px;padding:14px 16px}
}
@media (pointer:coarse){.drag-hint,#choose-folder{display:none}}
[hidden]{display:none!important}
`.trim();

/**
 * A person's head and shoulders on an 8 × 8 pixel grid, in the button's
 * colour: drawn at 16 px (2×), 24 px on a phone (3×), so it stays crisp. At
 * rest a 1 px white outline (CSS) keeps it readable on the dark and the light
 * parts of the background.
 */
const ACCOUNT_ICON = `<svg viewBox="0 0 8 8" aria-hidden="true" focusable="false" shape-rendering="crispEdges"><path fill="currentColor" d="M3 0h2v1h1v2H5v1H3V3H2V1h1zM1 5h6v1h1v2H0V6h1z"/></svg>`;

/**
 * The account menu, top right of the screen, outside the window: which yeet
 * this is (`host`, from the request URL), when the session ends
 * (`sessionExpires`, Unix seconds, from the signed cookie: shown as a local
 * date by menu.ts) and Log out, a POST form. Never the token or the cookie.
 */
function accountMenu(host: string, sessionExpires: number): string {
  const iso = new Date(sessionExpires * 1000).toISOString();
  return `
<div class="account" id="account">
  <button type="button" id="account-button" class="account-button" aria-label="Account"
    aria-haspopup="menu" aria-expanded="false" aria-controls="account-menu">${ACCOUNT_ICON}</button>
  <div id="account-menu" class="menu" role="menu" aria-label="Account" hidden>
    <div class="menu-info" role="none">Logged in to <strong id="account-host">${escHtml(host)}</strong></div>
    <div class="menu-info" role="none">Session ends <strong><time id="session-end" datetime="${iso}"
      data-expires="${sessionExpires}">${iso.slice(0, 10)}</time></strong></div>
    <div class="menu-sep" role="separator"></div>
    <form method="POST" action="/logout" role="none"><button type="submit" class="menu-item"
      role="menuitem" tabindex="-1">Log out</button></form>
  </div>
</div>`;
}

export function uploadPage(opts: { host: string; sessionExpires: number }): string {
  const options = EXPIRY_CHOICES.map(
    ({ seconds, label }) =>
      `<option value="${seconds}"${seconds === DEFAULT_EXPIRES_IN_SECONDS ? " selected" : ""}>${label}</option>`,
  ).join("");
  const body = `
    <style>${PAGE_CSS}</style>
    <div id="upload-app">
      <section id="state-idle">
        <div class="field">
          <label for="expires">Link works for</label>
          <select id="expires">${options}</select>
        </div>
        <div class="field">
          <label for="password">Password <span class="hint">(optional)</span></label>
          <input type="text" id="password" autocomplete="off" autocapitalize="off"
            autocorrect="off" spellcheck="false" placeholder="No password">
          <div class="hint">If you set one, people need it to download the file.</div>
        </div>
        <div id="drop" class="drop">
          <span class="drag-hint">Drag files or a folder here<br>or<br></span>
          <span class="pickers">
            <button type="button" id="choose" class="primary" disabled>Choose files</button>
            <button type="button" id="choose-folder" hidden>Choose folder</button>
          </span>
          <input type="file" id="file-input" multiple hidden>
          <input type="file" id="folder-input" webkitdirectory hidden>
        </div>
        <div id="idle-note" class="note" role="status"></div>
        <div id="idle-error" class="error" role="alert" hidden></div>
      </section>

      <section id="state-confirm" hidden>
        <div id="confirm-name" class="filename"></div>
        <div id="confirm-size" class="meta"></div>
        <div id="confirm-message" class="warning" role="alert"></div>
        <div class="row">
          <button type="button" id="confirm-upload" class="primary">Upload anyway</button>
          <button type="button" id="confirm-back">Choose again</button>
        </div>
      </section>

      <section id="state-uploading" hidden>
        <div id="up-name" class="filename"></div>
        <div id="up-files" class="hint center" hidden></div>
        <progress id="bar" max="100" value="0" aria-label="Upload progress"></progress>
        <div class="meta"><span id="percent">0%</span> · <span id="amount"></span> · <span id="speed"></span></div>
        <div id="up-note" class="note" role="status"></div>
        <div id="up-warn" class="hint center" hidden></div>
        <div class="row"><button type="button" id="cancel">Cancel</button></div>
      </section>

      <section id="state-done" hidden>
        <div id="done-name" class="filename"></div>
        <div class="summary">
          <div id="done-files" hidden></div>
          <div id="done-expiry"></div>
          <div id="done-password"></div>
        </div>
        <label for="link">Share this link</label>
        <input type="text" id="link" readonly>
        <div class="row">
          <button type="button" id="copy" class="primary">Copy link</button>
          <button type="button" id="another">Upload another</button>
        </div>
        <div id="copy-note" class="note" role="status"></div>
      </section>

      <section id="state-error" hidden>
        <div id="error-message" class="error" role="alert"></div>
        <div class="row">
          <a id="login-again" class="button" href="/upload" hidden>Log in again</a>
          <button type="button" id="retry" class="primary">Retry</button>
          <button type="button" id="error-another">Choose another file</button>
          <button type="button" id="choose-again" class="primary" hidden>Choose the file again</button>
          <button type="button" id="discard" hidden>Cancel upload</button>
        </div>
      </section>

      <noscript><div class="error">This page needs JavaScript to upload files.</div></noscript>

    </div>
    <script src="/upload.js" type="module"></script>`;
  return layout("yeet — Upload", body, accountMenu(opts.host, opts.sessionExpires));
}
