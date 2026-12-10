// Phone layout: drawers for groups/channels (left) and members (right), a
// compact search and voice controls in the chat header. Only the CSS media
// query decides whether these controls are visible; this module just wires
// them up and keeps them in sync with the regular controls.

const $ = (id) => document.getElementById(id);
const main = $("main-view");
const narrow = window.matchMedia("(max-width: 720px)");

// ------------------------------------------------------------------ drawers

let drawerInHistory = false;

function openDrawer(cls) {
  main.classList.remove("nav-open", "members-open");
  main.classList.add(cls);
  $("drawer-backdrop").hidden = false;
  // The Android back button closes the drawer instead of leaving the page.
  if (!drawerInHistory) {
    history.pushState({ tinlinkDrawer: true }, "");
    drawerInHistory = true;
  }
}

function closeDrawers({ fromHistory = false } = {}) {
  const wasOpen = main.classList.contains("nav-open") || main.classList.contains("members-open");
  main.classList.remove("nav-open", "members-open");
  $("drawer-backdrop").hidden = true;
  if (drawerInHistory) {
    drawerInHistory = false;
    if (!fromHistory && wasOpen && history.state?.tinlinkDrawer) history.back();
  }
}

$("nav-open").addEventListener("click", () => openDrawer("nav-open"));
$("members-open").addEventListener("click", () => openDrawer("members-open"));
$("drawer-backdrop").addEventListener("click", () => closeDrawers());

window.addEventListener("popstate", () => {
  if (drawerInHistory) closeDrawers({ fromHistory: true });
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !$("drawer-backdrop").hidden) closeDrawers();
});

// Picking a channel or conversation shows it right away.
$("channel-tree").addEventListener("click", (ev) => {
  if (narrow.matches && ev.target.closest(".channel .name")) closeDrawers();
});

// Group settings and the profile open in the chat area.
for (const id of ["group-settings", "me"]) {
  $(id).addEventListener("click", () => {
    if (narrow.matches) closeDrawers();
  });
}

narrow.addEventListener("change", () => {
  if (!narrow.matches) closeDrawers();
});

// ------------------------------------------------------------------ search

const chat = $("chat");

$("search-open").addEventListener("click", () => {
  chat.classList.add("searching");
  $("search-input").focus();
});

function leaveSearchMode() {
  if (!$("search-input").value && $("search-results").hidden) chat.classList.remove("searching");
}

$("search-input").addEventListener("blur", () => setTimeout(leaveSearchMode, 150));
// Closing the results (button or Escape) ends search mode as well.
new MutationObserver(() => {
  if ($("search-results").hidden && document.activeElement !== $("search-input")) {
    chat.classList.remove("searching");
  }
}).observe($("search-results"), { attributes: true, attributeFilter: ["hidden"] });

// ------------------------------------------------------- voice in the header

function syncVoice() {
  const inVoice = !$("voice-leave").hidden;
  $("mobile-voice").hidden = !inVoice;
  const muted = $("mic-mute").classList.contains("on");
  $("mobile-mic").textContent = muted ? "Mic off" : "Mic on";
  $("mobile-mic").classList.toggle("on", muted);
}

$("mobile-mic").addEventListener("click", () => $("mic-mute").click());
$("mobile-leave").addEventListener("click", () => $("voice-leave").click());

const watchAttrs = { attributes: true, attributeFilter: ["hidden", "class"], childList: true, characterData: true, subtree: true };
new MutationObserver(syncVoice).observe($("voice-leave"), watchAttrs);
new MutationObserver(syncVoice).observe($("mic-mute"), watchAttrs);
syncVoice();

// --------------------------------------------- unread marker on the ☰ button

function syncUnread() {
  const unread = document.querySelector(
    "#group-list .unread-pip, #group-list .badge-count, #dm-entry .badge-count, #channel-tree .channel.unread",
  );
  main.querySelector(".nav-pip").hidden = !unread;
}

const treeWatch = { attributes: true, attributeFilter: ["class"], childList: true, subtree: true };
new MutationObserver(syncUnread).observe($("groups"), treeWatch);
new MutationObserver(syncUnread).observe($("channel-tree"), treeWatch);
syncUnread();

// ------------------------------------------------------------------ composer

// Phone keyboards have no Ctrl+Enter; the Send button sends.
function syncPlaceholder() {
  const input = $("message-input");
  input.placeholder = narrow.matches ? "Message" : input.dataset.placeholder;
}
narrow.addEventListener("change", syncPlaceholder);
window.addEventListener("tinlink:send-key", syncPlaceholder);
syncPlaceholder();

// ---------------------------------------------------- touch: message actions

// Without hover, a tap on a message shows its actions (React, Reply, ...).
const touch = window.matchMedia("(hover: none)");
$("messages").addEventListener("click", (ev) => {
  if (!touch.matches) return;
  const message = ev.target.closest(".message");
  const previous = $("messages").querySelector(".message.selected");
  // Links, images, spoilers, reactions and the action buttons keep their own tap.
  if (ev.target.closest("a, button, img, video, input, .spoiler, .spoiler-block, .reply-quote")) {
    if (ev.target.closest(".actions")) previous?.classList.remove("selected");
    return;
  }
  if (window.getSelection()?.toString()) return;
  previous?.classList.remove("selected");
  if (message && message !== previous) {
    message.classList.add("selected");
    message.scrollIntoView({ block: "nearest" });
  }
});

// ------------------------------------------------------ touch: swipe drawers

// Swipe right opens groups and channels, swipe left the member list; the
// opposite swipe closes an open drawer.
let swipe = null;
document.addEventListener("touchstart", (ev) => {
  if (!narrow.matches || ev.touches.length !== 1) { swipe = null; return; }
  const t = ev.touches[0];
  // Leave sideways scrolling of code blocks, screens and the composer alone.
  if (ev.target.closest("pre, .screen, video, textarea, input, select, dialog, .resizer")) { swipe = null; return; }
  swipe = { x: t.clientX, y: t.clientY, at: Date.now() };
}, { passive: true });

document.addEventListener("touchend", (ev) => {
  if (!swipe || main.hidden) return;
  const t = ev.changedTouches[0];
  const dx = t.clientX - swipe.x;
  const dy = t.clientY - swipe.y;
  const quick = Date.now() - swipe.at < 600;
  swipe = null;
  if (!quick || Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx) * 0.6) return;
  const navOpen = main.classList.contains("nav-open");
  const membersOpen = main.classList.contains("members-open");
  if (dx > 0) {
    if (membersOpen) closeDrawers();
    else if (!navOpen) openDrawer("nav-open");
  } else if (navOpen) {
    closeDrawers();
  } else if (!membersOpen && !$("member-panel").hidden) {
    openDrawer("members-open");
  }
}, { passive: true });
