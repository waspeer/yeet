// The account menu at the top right of the upload page (markup in
// upload-page.ts): a button that opens a classic Mac menu with this yeet's
// host, the session's end and Log out (a POST form). Main-thread UI only, so
// it keeps working while the upload worker is busy.

export function setUpAccountMenu(): void {
  const account = document.getElementById("account");
  const trigger = document.getElementById("account-button");
  const menu = document.getElementById("account-menu");
  if (!account || !trigger || !menu) return;

  // The server writes the session's end in Unix seconds; show it as a date
  // in the browser's time zone, in English like the rest of the page
  // ("January 19, 2027"; not the browser's language, which on a Dutch
  // iPhone gave "19 januari 2027").
  const end = document.getElementById("session-end");
  const expires = Number(end?.dataset.expires);
  if (end && Number.isFinite(expires) && expires > 0) {
    end.textContent = new Date(expires * 1000).toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  }

  const items = () => [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  const isOpen = () => trigger.getAttribute("aria-expanded") === "true";

  function open(focusFirst: boolean): void {
    menu!.hidden = false;
    trigger!.setAttribute("aria-expanded", "true");
    if (focusFirst) items()[0]?.focus();
  }

  function close(returnFocus: boolean): void {
    if (!isOpen()) return;
    menu!.hidden = true;
    trigger!.setAttribute("aria-expanded", "false");
    if (returnFocus) trigger!.focus();
  }

  // Enter and Space click the button with detail 0: then focus the first item.
  trigger.addEventListener("click", (event) => {
    if (isOpen()) close(false);
    else open(event.detail === 0);
  });

  trigger.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open(true);
  });

  menu.addEventListener("keydown", (event) => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const down = event.key === "ArrowDown";
      const next = at < 0 ? (down ? 0 : list.length - 1) : at + (down ? 1 : -1);
      list[(next + list.length) % list.length]?.focus();
    } else if (event.key === "Tab") {
      close(false);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isOpen()) {
      event.preventDefault();
      close(true);
    }
  });

  // pointerdown, not click: iOS Safari sends no click for a tap on the page background.
  document.addEventListener("pointerdown", (event) => {
    if (isOpen() && !account.contains(event.target as Node)) close(false);
  });
}
