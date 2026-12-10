// Tinlink web client. Talks to the server it is served from; media runs in
// the browser through the vendored LiveKit client. No framework, no build step.
import {
  COMPRESSORS, Gate, MutedSpeechDetector, SpeakingTracker, TypingTracker, can, cameraGrid, cameraSize, highlightRanges, searchTerms, inputName, isUnread,
  mentionCandidates, mentionQuery, shareBitrate,
  shareSize, sortMembers, typingText, mentionedNames, notifyLevel, shouldNotify, formatMessage, plainText, QUICK_REACTIONS, validEmoji, groupReactions, highlightCode, wrapSelection, zoomAt, clampView,
  SEND_KEYS, isSendKey, sendKeyLabel, timedOut, previewLink,
} from "./logic.js";
import { createSettings, hasSettings } from "./admin.js";
import { avatar, chooseAndUpload, imageUrl, initials } from "./images.js";
import { createKeyring } from "./keyring.js";
import { mediaKey, mediaKeyIndex, openFile, sealFile, toBase64 } from "./e2ee.js";
import { browserPacks, createSounds } from "./sounds.js";

const LK = window.LivekitClient;

const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== undefined && value !== null && value !== false) node[key] = value;
  }
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

function setStatus(text, isError = false) {
  $("status").textContent = text;
  $("status").classList.toggle("error", isError);
  if (!isError && text) {
    clearTimeout(setStatus.timer);
    setStatus.timer = setTimeout(() => {
      if ($("status").textContent === text) $("status").textContent = "";
    }, 5000);
  }
}

/** Runs `fn` and reports failures in the status line. */
async function run(fn) {
  try {
    return await fn();
  } catch (e) {
    setStatus(e.message || String(e), true);
    return undefined;
  }
}

// Remembered settings and the session. Storage may be unavailable (private
// mode); the page then works until it is closed.
const store = {
  get(key) {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // ignore
    }
  },
};
const settings = {
  load: () => store.get("tinlink.settings") || {},
  save: (patch) => store.set("tinlink.settings", { ...settings.load(), ...patch }),
};

const sounds = createSounds({
  load: () => settings.load(),
  save: (patch) => settings.save(patch),
  // Packs picked from a folder live in this browser only.
  local: "indexedDB" in window ? browserPacks() : null,
});

const state = {
  session: null, // { token, user }
  groups: [],
  group: null, // detail incl. permissions
  members: new Map(), // user id -> member
  categories: [],
  channels: [],
  voice: [], // { channel_id, user_id }
  channel: null,
  messages: [],
  loadingOlder: false,
  noOlder: false,
  pendingFiles: [],
  /** The message the composer answers, if any. */
  replyTo: null,
  view: "group", // "group" or "dms"
  dms: [], // direct message channels from GET /dms
  typing: new TypingTracker(),
  /** Own notification level per channel id ("all", "mentions", "off"); missing = default. */
  notify: new Map(),
  /** From GET /users/me/privacy: accept_pokes and the users I blocked. */
  privacy: { accept_pokes: true, blocked: [] },
  /** Ids of the users I blocked. */
  blocked: new Set(),
  /** Messages of blocked users the user chose to show anyway. */
  revealed: new Set(),
};

/** What both sides may do in a direct message channel. */
const DM_PERMISSIONS = "VIEW_CHANNEL | SEND_MESSAGES | ATTACH_FILES";

// ------------------------------------------------------------------- api

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function request(method, path, body, isForm = false) {
  const headers = {};
  if (state.session) headers.authorization = `Bearer ${state.session.token}`;
  if (body !== undefined && !isForm) headers["content-type"] = "application/json";
  const res = await fetch(`/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    if (res.status === 401 && state.session && path !== "/users/me/password") {
      sessionExpired();
    }
    const message = data?.error || (typeof data === "string" && data) || res.statusText;
    throw new ApiError(res.status, message);
  }
  return data;
}

const api = (method, path, body) => request(method, path, body);

function sessionExpired() {
  store.set("tinlink.session", null);
  state.session = null;
  state.keyring = null;
  leaveVoice();
  closeGateway();
  showLogin("Your session has expired, please log in again.");
}

// ---------------------------------------------------------------- dialog

/**
 * Shows a small form. `fields`: [{ id, label, type, value, placeholder }].
 * `submit(values)` may return an error string to keep the dialog open.
 */
function ask({ title, fields = [], text, ok = "OK", cancel = true, extra, submit }) {
  return new Promise((resolve) => {
    const dialog = $("dialog");
    $("dialog-title").textContent = title;
    $("dialog-error").textContent = "";
    $("dialog-ok").textContent = ok;
    $("dialog-cancel").hidden = !cancel;
    const body = $("dialog-body");
    body.replaceChildren();
    if (text) body.append(text instanceof Node ? text : el("p", { textContent: text }));
    const inputs = {};
    for (const f of fields) {
      let input;
      if (f.options) {
        input = el("select", {}, ...f.options.map(([value, label]) => el("option", { value, textContent: label })));
        if (f.value) input.value = f.value;
      } else if (f.type === "checkbox") {
        input = el("input", { type: "checkbox", checked: !!f.value });
      } else if (f.type === "textarea") {
        input = el("textarea", { rows: 4, value: f.value || "", maxLength: 20000 });
      } else {
        input = el("input", {
          type: f.type || "text", value: f.value || "", placeholder: f.placeholder || "",
          autocomplete: f.autocomplete || "off",
        });
      }
      inputs[f.id] = input;
      body.append(f.type === "checkbox"
        ? el("label", { class: "inline" }, input, ` ${f.label}`)
        : el("label", {}, f.label, input));
    }
    if (extra) body.append(el("p", {}, extra));
    const finish = (result) => {
      dialog.close();
      $("dialog-form").onsubmit = null;
      $("dialog-cancel").onclick = null;
      resolve(result);
    };
    $("dialog-form").onsubmit = async (ev) => {
      ev.preventDefault();
      const values = {};
      for (const [id, input] of Object.entries(inputs)) {
        values[id] = input.type === "checkbox" ? input.checked
          : input.type === "password" ? input.value : input.value.trim();
      }
      if (submit) {
        $("dialog-ok").disabled = true;
        const error = await submit(values);
        $("dialog-ok").disabled = false;
        if (error) {
          $("dialog-error").textContent = error;
          return;
        }
      }
      finish(values);
    };
    $("dialog-cancel").onclick = () => finish(null);
    dialog.showModal();
    Object.values(inputs)[0]?.focus();
  });
}

/** Runs `fn` and turns a failure into the dialog's error text. */
async function tryText(fn) {
  try {
    await fn();
    return null;
  } catch (e) {
    return e.message || String(e);
  }
}

// ----------------------------------------------------------------- login

let registering = false;

function showLogin(error = "") {
  $("main-view").hidden = true;
  $("login-view").hidden = false;
  $("login-error").textContent = error;
  const saved = settings.load();
  if (saved.userName) $("login-name").value = saved.userName;
  $("login-password").value = "";
}

/**
 * Switches the form between logging in and signing up. Password managers
 * (1Password, Bitwarden, browsers) look at autocomplete, name, a second
 * password field and the form's wording; they scan new fields, so the
 * password field is replaced rather than changed in place.
 */
function setRegistering(on) {
  registering = on;
  $("display-name-row").hidden = !on;
  $("confirm-row").hidden = !on;
  $("login-confirm").required = on;
  $("login-confirm").value = "";
  $("login-submit").textContent = on ? "Create account" : "Log in";
  $("login-toggle").textContent = on ? "I already have an account" : "Create an account";
  $("password-label").textContent = on ? "New password" : "Password";
  $("login-form").name = on ? "signup" : "login";
  $("login-form").action = on ? "#register" : "#login";
  const old = $("login-password");
  const fresh = old.cloneNode();
  fresh.value = "";
  fresh.name = on ? "new-password" : "password";
  fresh.autocomplete = on ? "new-password" : "current-password";
  fresh.minLength = on ? 8 : 0;
  old.replaceWith(fresh);
  if (location.hash !== (on ? "#register" : "")) history.replaceState(null, "", on ? "#register" : location.pathname + location.search);
}

$("login-toggle").addEventListener("click", () => setRegistering(!registering));
// A link to …/#register opens the sign-up form directly.
if (location.hash === "#register") setRegistering(true);

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  $("login-error").textContent = "";
  $("login-submit").disabled = true;
  const name = $("login-name").value.trim();
  const password = $("login-password").value;
  if (registering && password !== $("login-confirm").value) {
    $("login-error").textContent = "The passwords do not match.";
    $("login-submit").disabled = false;
    return;
  }
  try {
    const body = { name, password };
    if (registering) body.display_name = $("login-display").value.trim() || null;
    const session = await api("POST", registering ? "/auth/register" : "/auth/login", body);
    state.session = { token: session.token, user: session.user };
    store.set("tinlink.session", state.session);
    settings.save({ userName: name });
    sounds.play(registering ? "registered" : "logged-in");
    await showMain();
  } catch (e) {
    $("login-error").textContent = e.status === 401 ? "Wrong user name or password." : e.message;
    if (registering) sounds.play("registration-failed");
    else sounds.play(e.status === 401 ? "wrong-password" : "error");
  } finally {
    $("login-submit").disabled = false;
  }
});

$("logout").addEventListener("click", async () => {
  cancelRejoin();
  settings.save({ lastVoice: null });
  await leaveVoice();
  await api("POST", "/auth/logout").catch(() => {});
  closeGateway();
  store.set("tinlink.session", null);
  state.session = null;
  state.keyring = null;
  showLogin();
});

function renderMe() {
  const user = state.session.user;
  $("me").replaceChildren(avatar(user), el("span", { class: "ellipsis", textContent: `${user.display_name || user.name} @ ${location.host}` }));
}

$("me").addEventListener("click", async () => {
  const user = state.session.user;
  const preview = el("span", {}, avatar(user, "large"));
  const removeButton = el("button", { type: "button", class: "small", textContent: "Remove", hidden: !user.avatar_id });
  const setAvatar = async (image) => {
    const updated = await api("PUT", "/users/me/avatar", { image });
    onUserUpdated(updated);
    preview.replaceChildren(avatar(updated, "large"));
    removeButton.hidden = !updated.avatar_id;
  };
  removeButton.onclick = () => run(() => setAvatar(null));
  let wantsPassword = false;
  let wantsEncryption = false;
  let wantsFiles = false;
  const values = await ask({
    title: "Your profile",
    text: el("div", {},
      el("div", { class: "row profile-avatar" },
        preview,
        el("button", {
          type: "button", class: "small", textContent: "Choose picture…",
          onclick: () => run(() => chooseAndUpload(setAvatar)),
        }),
        removeButton),
      el("p", { class: "hint", textContent: `User name: @${user.name} (cannot be changed)` }),
      el("p", { class: "hint" },
        state.keyring?.approved ? "Encryption: this browser is approved. " : "Encryption: this browser is not approved yet. ",
        el("button", {
          type: "button", class: "link", textContent: state.keyring?.approved ? "Approve another device…" : "Approve…",
          onclick: () => {
            wantsEncryption = true;
            $("dialog-cancel").click();
          },
        })),
      el("button", {
        type: "button", class: "link", textContent: "My files…",
        onclick: () => {
          wantsFiles = true;
          $("dialog-cancel").click();
        },
      }),
      el("br"),
      el("button", {
        type: "button", class: "link", textContent: "Change password…",
        onclick: () => {
          wantsPassword = true;
          $("dialog-cancel").click();
        },
      })),
    fields: [{ id: "display_name", label: "Display name", value: user.display_name }],
    ok: "Save",
    submit: (v) => {
      if (!v.display_name) return "Enter a display name.";
      if (v.display_name === state.session.user.display_name) return null;
      return tryText(async () => onUserUpdated(await api("PATCH", "/users/me", { display_name: v.display_name })));
    },
  });
  if (values) setStatus("Profile saved");
  if (wantsPassword) changePassword();
  if (wantsFiles) showOwnFiles();
  if (wantsEncryption) {
    if (state.keyring?.approved) approvePendingDevices({ explicit: true });
    else approveThisBrowser();
  }
});

/** Lists the user's uploads with their storage quota; each can be deleted. */
async function showOwnFiles() {
  const data = await run(() => api("GET", "/users/me/files"));
  if (!data) return;
  const messages = new Map();
  for (const m of data.messages) messages.set(m.id, await openMessage(m));
  let used = data.used_bytes;
  const usage = el("p", { class: "hint" });
  const meter = el("progress", { class: "quota", max: data.quota_bytes || 1 });
  const showUsage = () => {
    usage.textContent = data.quota_bytes
      ? `${formatSize(used)} of ${formatSize(data.quota_bytes)} used`
      : `${formatSize(used)} used`;
    meter.value = used;
    meter.hidden = !data.quota_bytes;
  };
  showUsage();
  const where = (f) => {
    if (!f.group_name) {
      const dm = state.dms.find((d) => d.id === f.channel_id);
      return dm ? `DM with ${dm.user.display_name || dm.user.name}` : "Direct message";
    }
    return `${f.group_name} › #${f.channel_name || "?"}`;
  };
  const rows = data.files.map((f) => {
    const m = f.message_id ? messages.get(f.message_id) : null;
    const a = m?.attachments?.find((x) => x.id === f.id);
    const name = a?.filename && a.filename !== "encrypted" ? a.filename : m?.locked ? "(encrypted, key missing)" : "(not sent)";
    const open = a && (a.key
      ? el("button", {
        type: "button", class: "link", textContent: name,
        onclick: () => run(async () => el("a", { href: await decryptedUrl(a), download: a.filename }).click()),
      })
      : el("a", { href: a.url, download: a.filename, textContent: name }));
    const remove = el("button", { type: "button", class: "small", textContent: "Delete" });
    const row = el("li", {},
      el("div", { class: "own-file-name ellipsis" }, open || name),
      el("div", { class: "hint" },
        `${formatSize(f.size_bytes)} · ${new Date(f.created_at).toLocaleString()} · ${where(f)}`),
      remove);
    let armed = false;
    remove.onclick = () => {
      if (!armed) {
        armed = true;
        remove.textContent = "Really delete?";
        remove.classList.add("danger");
        return;
      }
      run(async () => {
        await api("DELETE", `/users/me/files/${f.id}`);
        used -= f.size_bytes;
        showUsage();
        row.remove();
        if (!list.children.length) list.replaceWith(empty);
      });
    };
    return row;
  });
  const empty = el("p", { class: "hint", textContent: "You have not uploaded any files." });
  const list = el("ul", { class: "own-files" }, ...rows);
  await ask({
    title: "My files",
    text: el("div", {}, usage, meter,
      el("p", { class: "hint", textContent: "Deleting a file removes it from its message for everyone." }),
      rows.length ? list : empty),
    ok: "Close",
    cancel: false,
  });
}

async function changePassword() {
  await ask({
    title: "Change password",
    fields: [
      { id: "current", label: "Current password", type: "password", autocomplete: "current-password" },
      { id: "next", label: "New password (at least 8 characters)", type: "password", autocomplete: "new-password" },
      { id: "repeat", label: "Repeat new password", type: "password", autocomplete: "new-password" },
    ],
    submit: (v) => {
      if (v.next !== v.repeat) return "The new passwords differ.";
      return tryText(() => api("PUT", "/users/me/password", {
        current_password: v.current, new_password: v.next,
      }));
    },
  }) && setStatus("Password changed; other sessions were signed out.");
}

// ------------------------------------------------------------------ main

async function showMain() {
  $("login-view").hidden = true;
  $("main-view").hidden = false;
  const user = state.session.user;
  renderMe();
  state.view = "group";
  state.dms = [];
  $("member-panel").hidden = false;
  openGateway();
  setupEncryption();
  await Promise.all([loadGroups(), loadDms(), loadNotifySettings(), loadPrivacy()]);
  const saved = settings.load();
  const groupId = state.groups.some((g) => g.id === saved.groupId) ? saved.groupId : state.groups[0]?.id;
  if (groupId) await selectGroup(groupId);
  else renderEmptyGroup();
  rejoinLastVoice();
}

function renderEmptyGroup() {
  state.group = null;
  $("group-name").textContent = "No group yet";
  $("group-invite").hidden = true;
  $("group-settings").hidden = true;
  $("channel-tree").replaceChildren(
    el("p", { class: "muted", style: "padding: 0 12px", textContent: "Create a group or join one with an invite code (+ on the left)." }),
  );
  openChannel(null);
}

async function loadGroups() {
  state.groups = (await run(() => api("GET", "/groups"))) || [];
  renderGroups();
}

/** Reloads the group list soon (unread markers of other groups). */
function refreshGroups() {
  clearTimeout(refreshGroups.timer);
  refreshGroups.timer = setTimeout(loadGroups, 300);
}

function renderGroups() {
  $("group-list").replaceChildren(...state.groups.map((g) => {
    const current = state.view === "group" && g.id === state.group?.id;
    return el("li", {},
      !current && g.unread ? el("span", { class: "unread-pip" }) : null,
      el("button", {
        type: "button",
        class: current ? "active" : "",
        title: g.name,
        onclick: () => selectGroup(g.id),
      }, g.icon_id ? el("img", { src: imageUrl(g.icon_id), alt: "" }) : initials(g.name)),
      !current && g.mention_count ? el("span", { class: "badge-count", textContent: String(g.mention_count) }) : null);
  }));
  updateTitle();
}

function updateTitle() {
  const mentions = state.groups.reduce((n, g) => n + (g.mention_count || 0), 0)
    + state.dms.reduce((n, d) => n + (d.unread_count || 0), 0);
  document.title = mentions ? `(${mentions}) Tinlink` : "Tinlink";
}

$("group-add").addEventListener("click", async () => {
  const values = await ask({
    title: "Create or join a group",
    fields: [
      { id: "name", label: "New group name", placeholder: "e.g. Friday gaming" },
      { id: "code", label: "…or invite code", placeholder: "code from an invite" },
    ],
    submit: (v) => {
      if (!v.name && !v.code) return "Enter a name or an invite code.";
      return tryText(async () => {
        const group = v.code
          ? await api("POST", `/invites/${encodeURIComponent(v.code)}/join`)
          : await api("POST", "/groups", { name: v.name });
        await loadGroups();
        await selectGroup(group.id);
      });
    },
  });
  if (values) setStatus(values.code ? "Joined the group" : "Group created");
});

$("group-invite").addEventListener("click", async () => {
  const invite = await run(() => api("POST", `/groups/${state.group.id}/invites`, {}));
  if (!invite) return;
  await ask({
    title: "Invite code",
    text: el("div", {},
      el("p", { textContent: `Share this code and the address ${location.origin}; others enter the code under + on the left.` }),
      el("div", { class: "code", textContent: invite.code })),
    cancel: false,
  });
});

async function fetchGroup(id) {
  return Promise.all([
    run(() => api("GET", `/groups/${id}`)),
    run(() => api("GET", `/groups/${id}/members`)),
    run(() => api("GET", `/groups/${id}/channels`)),
  ]);
}

async function selectGroup(id) {
  const [group, members, channels] = await fetchGroup(id);
  if (!group) return;
  state.view = "group";
  state.group = group;
  settings.save({ groupId: id });
  $("member-panel").hidden = false;
  renderDmButton();
  setMembers(members || []);
  setChannels(channels);
  renderGroups();
  $("group-name").textContent = group.name;
  $("group-invite").hidden = !can(group.permissions, "MANAGE_GROUP");
  $("group-settings").hidden = !hasSettings(group.permissions);
  const saved = settings.load().channels || {};
  const channel = state.channels.find((c) => c.id === saved[id]) || state.channels[0] || null;
  openChannel(channel);
}

function setMembers(members) {
  state.members = new Map(members.map((m) => [m.user_id, m]));
  renderMembers();
}

function renderMembers() {
  const me = state.session?.user.id;
  $("member-list").replaceChildren(...sortMembers([...state.members.values()]).map((m) => {
    const other = m.user_id !== me;
    return el("li", {
      class: `${m.online ? "" : "offline"}${other ? " clickable" : ""}`,
      title: other ? "Send a direct message" : "",
      dataset: { user: m.name },
      onclick: other ? () => openDm(m.user_id) : null,
    },
    el("span", { class: `dot${m.online ? " online" : ""}` }),
    avatar(m, "medium"),
    el("span", { class: "ellipsis", textContent: m.display_name || m.name }),
    timedOut(m) ? el("span", { class: "timeout-mark", title: `Timeout until ${new Date(m.timeout_until).toLocaleString()}`, textContent: "⏳" }) : null,
    other && m.online && !state.blocked.has(m.user_id) ? pokeButton(m.user_id) : null);
  }));
  const mine = state.members.get(me);
  $("timeout-hint").hidden = state.view !== "group" || !timedOut(mine);
  if (timedOut(mine)) {
    $("timeout-hint").textContent = `A moderator put you in a timeout until ${new Date(mine.timeout_until).toLocaleString()}. You can read and listen, but not write or speak.`;
  }
}

function setChannels(list) {
  state.categories = (list?.categories || []).sort((a, b) => a.position - b.position);
  state.channels = (list?.channels || []).sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
  for (const ch of state.channels) rememberNotify(ch.id, ch.notify);
  state.voice = list?.voice || [];
  renderTree();
}

/** Reloads channels and members of the current group (debounced). */
function refreshGroup() {
  clearTimeout(refreshGroup.timer);
  refreshGroup.timer = setTimeout(async () => {
    if (!state.group) return;
    const id = state.group.id;
    const [group, members, channels] = await fetchGroup(id);
    if (state.group?.id !== id || !group) return;
    state.group = group;
    setMembers(members || []);
    setChannels(channels);
    if (state.view !== "group") return;
    $("group-name").textContent = group.name;
    $("group-invite").hidden = !can(group.permissions, "MANAGE_GROUP");
    $("group-settings").hidden = !hasSettings(group.permissions);
    if (settingsView.isOpen) {
      $("channel-name").textContent = `Settings · ${group.name}`;
      settingsView.refresh();
      return;
    }
    if (state.channel) {
      const fresh = state.channels.find((c) => c.id === state.channel.id);
      if (!fresh) openChannel(state.channels[0] || null);
      else {
        state.channel = fresh;
        // Permissions may have changed.
        $("composer").hidden = !can(fresh.permissions, "SEND_MESSAGES");
        $("attach").hidden = !can(fresh.permissions, "ATTACH_FILES");
      }
    }
  }, 150);
}

// --------------------------------------------------------------- settings

const settingsView = createSettings({
  api, el, ask, tryText, setStatus, state,
  // The open channel may have been deleted meanwhile.
  onClose: () => openChannel(state.channels.find((c) => c.id === state.channel?.id) || state.channels[0] || null),
  onGroupDeleted: () => onGatewayEvent({ type: "group_deleted", group_id: state.group?.id }),
});

$("group-settings").addEventListener("click", () => {
  if (settingsView.isOpen) {
    settingsView.close();
    openChannel(state.channels.find((c) => c.id === state.channel?.id) || state.channels[0] || null);
    return;
  }
  closeSearch();
  for (const id of ["messages", "typing", "composer", "pending-files"]) $(id).hidden = true;
  $("channel-name").textContent = `Settings · ${state.group.name}`;
  settingsView.open();
});

// --------------------------------------------------------------- channels

function memberName(userId) {
  const m = state.members.get(userId);
  return m ? m.display_name || m.name : "unknown";
}

function renderTree() {
  if (state.view === "dms") {
    renderDmList();
    return;
  }
  const tree = $("channel-tree");
  const groupPerms = state.group?.permissions;
  const sections = [{ id: null, name: "Channels", allow_user_channels: false }, ...state.categories];
  const nodes = [];
  for (const cat of sections) {
    const channels = state.channels.filter((c) => (c.category_id ?? null) === cat.id);
    const canCreate = can(groupPerms, "MANAGE_CHANNELS")
      || (cat.allow_user_channels && can(groupPerms, "CREATE_OWN_CHANNELS"));
    if (!channels.length && !canCreate && cat.id === null) continue;
    nodes.push(el("div", { class: "category" },
      el("span", { textContent: cat.name }),
      canCreate ? el("button", {
        type: "button", class: "small", title: "Create channel", textContent: "+",
        onclick: () => createChannel(cat),
      }) : null));
    for (const ch of channels) nodes.push(...channelNodes(ch));
  }
  tree.replaceChildren(...nodes);
  updateSpeaking();
}

function channelNodes(ch) {
  const canJoin = ch.voice_enabled && can(ch.permissions, "CONNECT");
  const active = ch.id === state.channel?.id;
  const unread = !active && isUnread(ch);
  const row = el("div", { class: `channel${active ? " active" : ""}${unread ? " unread" : ""}` },
    el("button", {
      type: "button", class: "name", title: ch.name,
      onclick: () => openChannel(ch),
    }, channelIcon(ch), el("span", { class: "ellipsis", textContent: `${ch.name}${ch.temporary ? " ⏱" : ""}` }),
    notifyMarker(ch.id, false)),
    !active && ch.mention_count ? el("span", { class: "mentions", textContent: String(ch.mention_count) }) : null,
    canJoin ? el("button", {
      type: "button", class: "join", title: "Join voice", textContent: "🔊",
      onclick: () => joinVoice(ch),
    }) : null);
  const users = state.voice.filter((v) => v.channel_id === ch.id);
  const list = users.length ? el("ul", { class: "voice-users" }, ...users.map((v) => {
    const m = state.members.get(v.user_id);
    const moderate = canModerate() && v.user_id !== state.session?.user.id;
    return el("li", {
      dataset: { user: m?.name || v.user_id },
      class: moderate ? "moderatable" : "",
      title: moderate ? "Click to moderate" : "",
      onclick: moderate ? () => moderateVoice(ch, v.user_id) : null,
    },
    el("span", { class: "dot" }),
    avatar(m),
    el("span", { class: "ellipsis", textContent: memberName(v.user_id) }),
    v.user_id !== state.session?.user.id ? pokeButton(v.user_id) : null);
  })) : null;
  return [row, list].filter(Boolean);
}

/** The channel's icon image, emoji or a plain `#`. */
function channelIcon(ch) {
  if (ch.icon_id) return el("img", { class: "channel-icon", src: imageUrl(ch.icon_id), alt: "" });
  return el("span", { class: "channel-icon", textContent: ch.emoji || "#" });
}

function canModerate() {
  const perms = state.group?.permissions;
  return can(perms, "MUTE_MEMBERS") || can(perms, "MOVE_MEMBERS");
}

/** Server mute, disconnect or move a member in voice (the server checks roles). */
async function moderateVoice(ch, userId) {
  const perms = state.group.permissions;
  const actions = [];
  if (can(perms, "MUTE_MEMBERS")) actions.push(["mute", "Server mute"], ["unmute", "Remove server mute"]);
  if (can(perms, "MOVE_MEMBERS")) actions.push(["disconnect", "Disconnect from voice"], ["move", "Move to channel…"]);
  const targets = state.channels.filter((c) => c.voice_enabled && c.id !== ch.id).map((c) => [c.id, `# ${c.name}`]);
  const fields = [{ id: "action", label: "Action", options: actions }];
  if (targets.length && can(perms, "MOVE_MEMBERS")) fields.push({ id: "to", label: "Move to", options: targets });
  const groupId = state.group.id;
  await ask({
    title: `Moderate ${memberName(userId)}`,
    fields,
    submit: (v) => tryText(async () => {
      if (v.action === "mute" || v.action === "unmute") {
        await api("PUT", `/groups/${groupId}/members/${userId}/voice-mute`, { muted: v.action === "mute" });
      } else if (v.action === "disconnect") {
        await api("POST", `/channels/${ch.id}/voice/${userId}/disconnect`);
      } else if (v.action === "move") {
        await api("POST", `/channels/${ch.id}/voice/${userId}/move`, { to: v.to });
      }
      setStatus("Done");
    }),
  });
}

async function createChannel(category) {
  await ask({
    title: category.id ? `New channel in ${category.name}` : "New channel",
    fields: [
      { id: "name", label: "Name" },
      { id: "temporary", label: "Delete when everyone has left", type: "checkbox", value: !!category.allow_user_channels },
    ],
    submit: (v) => {
      if (!v.name) return "Enter a name.";
      return tryText(async () => {
        const ch = await api("POST", `/groups/${state.group.id}/channels`, {
          name: v.name,
          category_id: category.id,
          temporary: v.temporary,
        });
        refreshGroup();
        if (ch?.voice_enabled && v.temporary) await joinVoice(ch);
      });
    },
  });
}

// ------------------------------------------------------------------- chat

function openChannel(ch) {
  closeSearch();
  settingsView.close();
  for (const id of ["messages", "typing", "pending-files"]) $(id).hidden = false;
  state.channel = ch;
  state.messages = [];
  state.noOlder = false;
  state.pendingFiles = [];
  renderPending();
  cancelReply();
  hideAutocomplete();
  // Nothing to remember until the new channel is shown where it was left.
  restoringPosition = Boolean(ch);
  unseenCount = 0;
  $("jump-latest").hidden = true;
  $("messages").replaceChildren();
  if (!ch) {
    $("channel-name").textContent = state.view === "dms" ? "No conversation" : state.group ? "No channel" : "Select a channel";
    $("composer").hidden = true;
    $("poke-button").hidden = true;
    renderBlockButton();
    renderNotifyButton();
    renderTyping();
    renderTree();
    return;
  }
  if (state.group && !ch.direct) {
    const channels = settings.load().channels || {};
    settings.save({ channels: { ...channels, [state.group.id]: ch.id } });
  }
  $("channel-name").textContent = ch.direct ? `@ ${ch.name}` : `# ${ch.name}`;
  $("poke-button").hidden = !ch.direct;
  renderBlockButton();
  renderNotifyButton();
  renderTyping();
  $("composer").hidden = !can(ch.permissions, "SEND_MESSAGES");
  $("attach").hidden = !can(ch.permissions, "ATTACH_FILES");
  renderTree();
  return loadMessages();
}

async function loadMessages(before) {
  const ch = state.channel;
  if (!ch) return;
  // Read before markRead moves it: where the "new messages" line goes.
  const lastRead = before ? null : ch.last_read_id;
  const query = before ? `?limit=50&before=${before}` : "?limit=50";
  const page = await run(() => api("GET", `/channels/${ch.id}/messages${query}`));
  if (!page || state.channel !== ch) return;
  await Promise.all(page.map(openMessage));
  if (state.channel !== ch) return;
  if (page.length < 50) state.noOlder = true;
  page.reverse();
  const box = $("messages");
  if (before) {
    const older = page.filter((m) => !state.messages.some((x) => x.id === m.id));
    const fromBottom = box.scrollHeight - box.scrollTop;
    state.messages = [...older, ...state.messages];
    box.prepend(...older.map(renderMessage));
    box.scrollTop = box.scrollHeight - fromBottom;
  } else {
    state.messages = page;
    box.replaceChildren(...page.map(renderMessage));
    await restoreSavedPosition(ch, lastRead);
    markRead();
  }
}

// Where the reader is in the open channel: at the newest message, or at a
// message with its distance from the top of the list. It is kept while
// images load and messages change size, and remembered per channel so a
// reload returns to the same spot.
const scrollAnchor = { bottom: true, id: null, offset: 0 };
const SCROLL_KEY = "tinlink.scroll";
const MAX_SAVED_POSITIONS = 100;
let restoringPosition = false;

function readAnchor() {
  const box = $("messages");
  scrollAnchor.bottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const top = box.getBoundingClientRect().top;
  const node = [...box.children].find((n) => n.dataset.id && n.getBoundingClientRect().bottom > top + 1);
  scrollAnchor.id = node?.dataset.id || null;
  scrollAnchor.offset = node ? Math.round(node.getBoundingClientRect().top - top) : 0;
}

function applyAnchor() {
  const box = $("messages");
  if (scrollAnchor.bottom) {
    box.scrollTop = box.scrollHeight;
    return;
  }
  const node = scrollAnchor.id && box.querySelector(`[data-id="${scrollAnchor.id}"]`);
  if (node) box.scrollTop += node.getBoundingClientRect().top - box.getBoundingClientRect().top - scrollAnchor.offset;
}

let savePositionTimer = 0;
function savePosition() {
  const ch = state.channel;
  if (!ch || restoringPosition) return;
  const position = scrollAnchor.bottom ? { bottom: true } : { id: scrollAnchor.id, offset: scrollAnchor.offset };
  clearTimeout(savePositionTimer);
  savePositionTimer = setTimeout(() => {
    const all = store.get(SCROLL_KEY) || {};
    delete all[ch.id];
    all[ch.id] = position;
    // Keep the most recently used channels only (insertion order).
    const keys = Object.keys(all);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SAVED_POSITIONS))) delete all[key];
    store.set(SCROLL_KEY, all);
  }, 300);
}

/** Pages back through the open channel until the message with this id (or an older one) is loaded. */
async function loadBackTo(ch, id) {
  for (let i = 0; i < 10 && state.channel === ch && !state.messages.some((m) => m.id <= id); i++) {
    if (state.noOlder || !state.messages.length) break;
    await loadMessages(state.messages[0].id);
  }
}

/**
 * Scrolls a freshly opened channel to where the reader left it; with
 * unread messages and no saved spot, to the "new messages" line; else to
 * the newest message.
 */
async function restoreSavedPosition(ch, lastRead) {
  const saved = (store.get(SCROLL_KEY) || {})[ch.id];
  const me = state.session?.user.id;
  Object.assign(scrollAnchor, { bottom: true, id: null, offset: 0 });
  try {
    if (saved?.id && typeof saved.id === "string") await loadBackTo(ch, saved.id);
    const unread = lastRead && state.messages.at(-1)?.id > lastRead
      && state.messages.some((m) => m.id > lastRead && m.author_id !== me);
    if (unread) await loadBackTo(ch, lastRead);
    if (state.channel !== ch) return;
    const firstUnread = unread ? state.messages.find((m) => m.id > lastRead) : null;
    if (firstUnread) showUnreadLine(firstUnread.id);
    if (saved?.id && state.messages.some((m) => m.id === saved.id)) {
      Object.assign(scrollAnchor, { bottom: false, id: saved.id, offset: Number(saved.offset) || 0 });
    } else if (firstUnread) {
      Object.assign(scrollAnchor, { bottom: false, id: firstUnread.id, offset: 48 });
    }
  } finally {
    if (state.channel === ch) restoringPosition = false;
  }
  applyAnchor();
  readAnchor();
  updateJumpButton();
}

/** The "new messages" line above the first message the reader has not seen. */
function showUnreadLine(messageId) {
  $("messages").querySelector(".unread-line")?.remove();
  const node = $("messages").querySelector(`[data-id="${messageId}"]`);
  node?.before(el("div", { class: "unread-line", role: "separator" }, el("span", { textContent: "New messages" })));
}

/** Messages that arrived while the reader was scrolled up. */
let unseenCount = 0;

/** Shows the "jump to the newest message" button while the reader is scrolled up. */
function updateJumpButton() {
  const box = $("messages");
  const button = $("jump-latest");
  if (scrollAnchor.bottom || box.hidden || !state.channel) {
    button.hidden = true;
    unseenCount = 0;
    return;
  }
  button.textContent = unseenCount ? `↓ ${unseenCount} new message${unseenCount === 1 ? "" : "s"}` : "↓ Jump to newest";
  button.hidden = false;
  button.style.top = `${box.offsetTop + box.clientHeight - button.offsetHeight - 12}px`;
}

$("jump-latest").addEventListener("click", () => {
  scrollAnchor.bottom = true;
  applyAnchor();
});

// Images and videos change the height once loaded; keep the reader's place.
$("messages").addEventListener("load", applyAnchor, true);
new ResizeObserver(() => {
  applyAnchor();
  updateJumpButton();
}).observe($("messages"));

$("messages").addEventListener("scroll", async () => {
  const box = $("messages");
  if (!restoringPosition) {
    readAnchor();
    savePosition();
    updateJumpButton();
  }
  if (box.scrollTop > 40 || state.loadingOlder || state.noOlder || !state.messages.length || restoringPosition) return;
  state.loadingOlder = true;
  await loadMessages(state.messages[0].id);
  state.loadingOlder = false;
});

function formatTime(iso) {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleString();
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function mentionsMe(m) {
  return (m.mentions || []).includes(state.session?.user.id);
}

function renderMessage(m) {
  const mine = m.author_id === state.session?.user.id;
  const canDelete = mine || can(state.channel?.permissions, "MANAGE_MESSAGES");
  const canWrite = can(state.channel?.permissions, "SEND_MESSAGES") && !m.locked;
  const actions = el("span", { class: "actions" },
    canWrite ? el("button", { type: "button", textContent: "React", onclick: (ev) => showReactionPicker(m, ev.currentTarget) }) : null,
    canWrite ? el("button", { type: "button", textContent: "Reply", onclick: () => startReply(m) }) : null,
    mine ? el("button", { type: "button", textContent: "Edit", onclick: () => editMessage(m) }) : null,
    canDelete ? el("button", { type: "button", textContent: "Delete", onclick: () => deleteMessage(m) }) : null);
  const author = userInfo(m.author_id) || { name: m.author_name || "?" };
  if (state.blocked.has(m.author_id) && !state.revealed.has(m.id)) {
    return el("div", { class: "message blocked", dataset: { id: m.id } },
      el("div", { class: "body" },
        el("span", { class: "muted", textContent: "Message from a blocked user. " }),
        el("button", {
          type: "button", class: "link", textContent: "Show",
          onclick: () => { state.revealed.add(m.id); replaceMessage(m); },
        })));
  }
  return el("div", { class: `message${mentionsMe(m) ? " mention" : ""}`, dataset: { id: m.id } },
    avatar(author, "medium"),
    el("div", { class: "body" },
      el("div", { class: "meta" },
        el("strong", { textContent: author.display_name || m.author_name || "deleted user" }),
        el("span", { textContent: formatTime(m.created_at) + (m.edited_at ? " (edited)" : "") }),
        actions),
      m.reply ? renderReplyQuote(m.reply) : null,
      m.locked ? el("div", { class: "text muted", textContent: "Encrypted message; its key has not reached this browser yet." })
        : m.content ? el("div", { class: "text" }, ...renderFormatted(formatMessage(m.content))) : null,
      m.sticker ? renderSticker(m.sticker) : null,
      settings.load().linkPreviews && !m.locked ? renderLinkPreview(previewLink(m.content)) : null,
      ...(m.attachments || []).map(renderAttachment),
      renderReactions(m)));
}

/** Button that copies a code block's text to the clipboard. */
function codeCopyButton(text) {
  const button = el("button", { type: "button", class: "code-copy", textContent: "Copy", title: "Copy code" });
  button.addEventListener("click", async (e) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Failed";
    }
    clearTimeout(button.reset);
    button.reset = setTimeout(() => { button.textContent = "Copy"; }, 1500);
  });
  return button;
}

/** DOM nodes for formatted message text; links open in a new tab. */
function renderFormatted(nodes) {
  return nodes.map((n) => {
    switch (n.type) {
      case "link":
        return el("a", { href: n.href, textContent: n.text, target: "_blank", rel: "noopener noreferrer nofollow" });
      case "code":
        return el("code", { textContent: n.text });
      case "codeblock":
        return el("pre", { class: "codeblock" }, codeCopyButton(n.text), el("code", {},
          ...highlightCode(n.text, n.lang).map((t) => (t.type === "plain"
            ? document.createTextNode(t.text) : el("span", { class: `tok-${t.type}`, textContent: t.text })))));
      case "bold":
        return el("strong", {}, ...renderFormatted(n.children));
      case "italic":
        return el("em", {}, ...renderFormatted(n.children));
      case "strike":
        return el("s", {}, ...renderFormatted(n.children));
      case "spoilerblock": {
        // The label toggles; a click anywhere on a closed block opens it.
        const label = el("button", { type: "button", class: "spoiler-label", textContent: "Spoiler – click to show" });
        const node = el("div", { class: "spoiler-block" }, label,
          el("div", { class: "spoiler-content" }, ...renderFormatted(n.children)));
        const toggle = (open) => {
          node.classList.toggle("revealed", open);
          label.textContent = open ? "Spoiler – click to hide" : "Spoiler – click to show";
        };
        label.addEventListener("click", (ev) => {
          ev.stopPropagation();
          toggle(!node.classList.contains("revealed"));
        });
        node.addEventListener("click", () => { if (!node.classList.contains("revealed")) toggle(true); });
        return node;
      }
      case "spoiler": {
        // The text is only put in on click, so selecting or copying a closed
        // spoiler shows nothing; a placeholder of similar length takes its place.
        const length = Math.min(Math.max(plainText(n.children).length, 3), 60);
        const hidden = () => [el("span", { class: "spoiler-cover", textContent: "\u2007".repeat(length), ariaHidden: "true" })];
        const node = el("span", { class: "spoiler", title: "Spoiler: click to show or hide" }, ...hidden());
        node.addEventListener("click", (ev) => {
          // Links inside a revealed spoiler still work.
          if (ev.target.closest("a") && node.classList.contains("revealed")) return;
          ev.preventDefault();
          const open = node.classList.toggle("revealed");
          node.replaceChildren(...(open ? renderFormatted(n.children) : hidden()));
        });
        return node;
      }
      default:
        return document.createTextNode(n.text);
    }
  });
}

/** The quoted message above a reply; a click jumps to it. */
function renderReplyQuote(reply) {
  const author = userInfo(reply.author_id);
  return el("button", { type: "button", class: "reply-quote", title: "Jump to the message", onclick: () => jumpTo(reply.id) },
    el("strong", { textContent: author?.display_name || author?.name || "someone" }),
    el("span", { textContent: reply.text || "(attachment)" }));
}

function renderReactions(m) {
  const groups = groupReactions(m.reactions || [], state.session?.user.id);
  if (!groups.length) return null;
  const canWrite = can(state.channel?.permissions, "SEND_MESSAGES");
  return el("div", { class: "reactions" }, ...groups.map((g) => el("button", {
    type: "button",
    class: `reaction${g.mine ? " mine" : ""}`,
    title: g.users.map((id) => userInfo(id)?.display_name || userInfo(id)?.name || "someone").join(", "),
    disabled: !canWrite,
    onclick: () => toggleReaction(m, g.emoji),
  }, el("span", { class: "emoji", textContent: g.emoji }), el("span", { textContent: String(g.users.length) }))));
}

/** Adds the emoji as the user's reaction, or takes it back if it is there. */
async function toggleReaction(m, emoji) {
  const mine = groupReactions(m.reactions || [], state.session?.user.id).find((g) => g.emoji === emoji)?.mine;
  const base = `/channels/${m.channel_id}/messages/${m.id}/reactions`;
  if (mine) {
    if (await run(() => api("DELETE", `${base}/${mine}`)) !== undefined) {
      onReactionRemoved({ id: mine, message_id: m.id });
    }
    return;
  }
  const reaction = await run(async () => {
    requireApproval();
    const { content } = await state.keyring.encrypt(m.channel_id, { reaction: emoji, message: m.id });
    return api("POST", base, { content });
  });
  if (reaction) {
    reaction.emoji = emoji;
    onReactionAdded(reaction);
  }
}

async function onReactionAdded(r) {
  const m = state.messages.find((x) => x.id === r.message_id);
  if (!m) return;
  m.reactions ??= [];
  if (m.reactions.some((x) => x.id === r.id)) return;
  await openReaction(m, r);
  if (m.reactions.some((x) => x.id === r.id)) return;
  m.reactions.push(r);
  replaceMessage(m);
}

function onReactionRemoved(data) {
  const m = state.messages.find((x) => x.id === data.message_id);
  if (!m?.reactions?.some((x) => x.id === data.id)) return;
  m.reactions = m.reactions.filter((x) => x.id !== data.id);
  replaceMessage(m);
}

/** The small emoji menu of a message's "React" button. */
function showReactionPicker(m, anchor) {
  document.querySelector(".reaction-picker")?.remove();
  const close = () => {
    picker.remove();
    document.removeEventListener("pointerdown", outside, true);
  };
  const outside = (ev) => { if (!picker.contains(ev.target)) close(); };
  const pick = (emoji) => {
    close();
    const already = groupReactions(m.reactions || [], state.session?.user.id).find((g) => g.emoji === emoji)?.mine;
    if (!already) toggleReaction(m, emoji);
  };
  const other = el("input", { type: "text", placeholder: "Other emoji", maxLength: 16, class: "other" });
  other.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") close();
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    const emoji = other.value.trim();
    if (validEmoji(emoji)) pick(emoji);
    else other.classList.add("invalid");
  });
  const picker = el("div", { class: "reaction-picker" },
    ...QUICK_REACTIONS.map((emoji) => el("button", { type: "button", textContent: emoji, onclick: () => pick(emoji) })),
    other);
  document.body.append(picker);
  const rect = anchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - picker.offsetWidth - 8));
  const top = rect.bottom + picker.offsetHeight + 8 > window.innerHeight ? rect.top - picker.offsetHeight - 4 : rect.bottom + 4;
  picker.style.left = `${left}px`;
  picker.style.top = `${Math.max(8, top)}px`;
  document.addEventListener("pointerdown", outside, true);
}

// ------------------------------------------------------------------ replies

/** Characters of the replied-to message that travel along as a quote. */
const REPLY_QUOTE_LEN = 200;

function startReply(m) {
  state.replyTo = m;
  renderReplyBar();
  $("message-input").focus();
}

function cancelReply() {
  state.replyTo = null;
  renderReplyBar();
}

function renderReplyBar() {
  const m = state.replyTo;
  $("reply-bar").hidden = !m;
  if (!m) return $("reply-bar").replaceChildren();
  const author = userInfo(m.author_id);
  $("reply-bar").replaceChildren(
    el("span", { class: "muted", textContent: "Replying to " }),
    el("strong", { textContent: author?.display_name || m.author_name || "someone" }),
    el("span", { class: "quote", textContent: replyQuoteText(m) }),
    el("button", { type: "button", class: "small", textContent: "✕", title: "Cancel reply (Esc)", onclick: cancelReply }));
}

function replyQuoteText(m) {
  const text = plainText(formatMessage(m.content || "")).replace(/\s+/g, " ").trim()
    || (m.sticker ? `GIF ${m.sticker.name}` : "");
  return text.length > REPLY_QUOTE_LEN ? `${text.slice(0, REPLY_QUOTE_LEN - 1)}…` : text;
}

/** What a reply carries about the message it answers. */
function replyInfo(m) {
  return m ? { id: m.id, author_id: m.author_id, text: replyQuoteText(m) } : null;
}

/** What we know about a user: name, display name and avatar. */
function userInfo(id) {
  if (!id) return null;
  if (id === state.session?.user.id) return state.session.user;
  return state.members.get(id) || state.dms.find((d) => d.user.id === id)?.user || null;
}

async function editMessage(m) {
  await ask({
    title: "Edit message",
    fields: [{ id: "content", label: "Message", type: "textarea", value: m.content }],
    ok: "Save",
    submit: (v) => {
      if (!v.content) return "A message cannot be empty; delete it instead.";
      return tryText(async () => {
        const body = await outgoing(m.channel_id, v.content, m.files, m.reply);
        replaceMessage(await openMessage(await api("PATCH", `/channels/${m.channel_id}/messages/${m.id}`, body)));
      });
    },
  });
}

async function deleteMessage(m) {
  const ok = await ask({ title: "Delete message?", text: m.content || "(attachment)", ok: "Delete" });
  if (!ok) return;
  if (await run(() => api("DELETE", `/channels/${m.channel_id}/messages/${m.id}`)) !== undefined) removeMessage(m.id);
}

function renderAttachment(a) {
  if (a.key) return renderEncryptedAttachment(a);
  if (a.content_type.startsWith("image/")) {
    return el("div", { class: "attachment" },
      el("img", { src: a.url, alt: a.filename, title: a.filename, loading: "lazy", onclick: () => showImage(a.url, a.filename) }));
  }
  return el("div", { class: "attachment" },
    el("a", { href: a.url, download: a.filename, class: "small", textContent: `📎 ${a.filename} (${formatSize(a.size_bytes)})` }));
}

/** Decrypted object URLs of encrypted attachments, by attachment id. */
const fileUrls = new Map();

function decryptedUrl(a) {
  if (!fileUrls.has(a.id)) {
    const url = (async () => {
      const resp = await fetch(a.url);
      if (!resp.ok) throw new Error(`download failed (${resp.status})`);
      const data = await openFile(a.key, new Uint8Array(await resp.arrayBuffer()));
      return URL.createObjectURL(new Blob([data], { type: a.content_type }));
    })();
    url.catch(() => fileUrls.delete(a.id));
    fileUrls.set(a.id, url);
  }
  return fileUrls.get(a.id);
}

function renderEncryptedAttachment(a) {
  const save = () => run(async () => {
    const link = el("a", { href: await decryptedUrl(a), download: a.filename });
    link.click();
  });
  const fileLink = () => el("button", { type: "button", class: "small link", onclick: save, textContent: `📎 ${a.filename} (${formatSize(a.size_bytes)})` });
  if (a.content_type.startsWith("image/") && a.size_bytes <= 16 * 1024 * 1024) {
    const img = el("img", { alt: a.filename, title: a.filename, onclick: () => img.src && showImage(img.src, a.filename) });
    decryptedUrl(a).then((src) => { img.src = src; }).catch(() => img.replaceWith(fileLink()));
    return el("div", { class: "attachment" }, img);
  }
  return el("div", { class: "attachment" }, fileLink());
}

/** Shows an image large in an overlay; click or Escape closes it, a button saves it. */
function showImage(src, filename) {
  const box = el("dialog", { class: "lightbox" },
    el("img", { src, alt: filename }),
    el("div", { class: "lightbox-bar" },
      el("span", { textContent: filename }),
      el("button", {
        type: "button", class: "small", textContent: "Save",
        onclick: (ev) => { ev.stopPropagation(); el("a", { href: src, download: filename }).click(); },
      }),
      el("button", { type: "button", class: "small", textContent: "Close" })));
  box.addEventListener("click", () => box.close());
  box.addEventListener("close", () => box.remove());
  document.body.append(box);
  box.showModal();
}

function addMessage(m) {
  if (m.channel_id !== state.channel?.id || state.messages.some((x) => x.id === m.id)) return;
  const box = $("messages");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  state.messages.push(m);
  box.append(renderMessage(m));
  if (atBottom) box.scrollTop = box.scrollHeight;
  else if (m.author_id !== state.session?.user.id) {
    unseenCount++;
    updateJumpButton();
  }
}

function replaceMessage(m) {
  const i = state.messages.findIndex((x) => x.id === m.id);
  if (i < 0) return;
  state.messages[i] = m;
  $("messages").querySelector(`[data-id="${m.id}"]`)?.replaceWith(renderMessage(m));
  applyAnchor();
}

function removeMessage(id) {
  state.messages = state.messages.filter((x) => x.id !== id);
  $("messages").querySelector(`[data-id="${id}"]`)?.remove();
}

/** The user is looking at the open channel. */
function watching() {
  return document.visibilityState === "visible" && document.hasFocus();
}

/** Moves the read marker of the open channel to its newest message (debounced). */
function markRead() {
  clearTimeout(markRead.timer);
  markRead.timer = setTimeout(async () => {
    const ch = state.channel;
    const last = state.messages[state.messages.length - 1];
    if (!ch || !last || !watching()) return;
    if (ch.last_read_id && ch.last_read_id >= last.id && !ch.mention_count) return;
    try {
      await api("PUT", `/channels/${ch.id}/read`, { message_id: last.id });
    } catch {
      return;
    }
    ch.last_read_id = last.id;
    ch.last_message_id = ch.last_message_id && ch.last_message_id > last.id ? ch.last_message_id : last.id;
    ch.mention_count = 0;
    if (ch.direct) {
      const dm = state.dms.find((d) => d.id === ch.id);
      if (dm) Object.assign(dm, { unread_count: 0, last_read_id: last.id });
      renderDmButton();
    } else {
      refreshGroups();
    }
    renderTree();
  }, 400);
}

window.addEventListener("focus", markRead);
document.addEventListener("visibilitychange", markRead);

$("attach").addEventListener("click", () => $("file-input").click());
$("file-input").addEventListener("change", () => {
  addPending([...$("file-input").files]);
  $("file-input").value = "";
});

/** Files from the clipboard: screenshots and copied images get attached. */
$("message-input").addEventListener("paste", (ev) => {
  const files = [...(ev.clipboardData?.files || [])];
  if (!files.length || $("attach").hidden) return;
  // A copied web page may carry both text and an image; keep the text then.
  if (!ev.clipboardData.getData("text/plain")) ev.preventDefault();
  addPending(files.map(pastedName));
});

/** Files dropped anywhere on the chat column. */
const chatColumn = $("composer").parentElement;
chatColumn.addEventListener("dragover", (ev) => {
  if (!ev.dataTransfer?.types.includes("Files") || $("composer").hidden || $("attach").hidden) return;
  ev.preventDefault();
  chatColumn.classList.add("dropping");
});
chatColumn.addEventListener("dragleave", (ev) => {
  if (!chatColumn.contains(ev.relatedTarget)) chatColumn.classList.remove("dropping");
});
chatColumn.addEventListener("drop", (ev) => {
  chatColumn.classList.remove("dropping");
  if (!ev.dataTransfer?.files.length || $("composer").hidden || $("attach").hidden) return;
  ev.preventDefault();
  addPending([...ev.dataTransfer.files]);
  $("message-input").focus();
});

/** Clipboard images are all called "image.png"; give them a time stamp instead. */
function pastedName(file) {
  if (file.name && file.name !== "image.png") return file;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const ext = (file.type.split("/")[1] || "png").replace("jpeg", "jpg");
  return new File([file], `pasted-${stamp}.${ext}`, { type: file.type });
}

function addPending(files) {
  state.pendingFiles.push(...files);
  renderPending();
}

/** Object URLs of the pending image previews, freed on every render. */
let pendingPreviews = [];

function renderPending() {
  for (const url of pendingPreviews) URL.revokeObjectURL(url);
  pendingPreviews = [];
  $("pending-files").replaceChildren(...state.pendingFiles.map((file, i) => {
    let preview;
    if (file.type.startsWith("image/")) {
      const url = URL.createObjectURL(file);
      pendingPreviews.push(url);
      preview = el("img", { src: url, alt: file.name });
    } else {
      preview = el("span", { class: "file-icon", textContent: "📎" });
    }
    return el("div", { class: "pending-file", title: `${file.name} (${formatSize(file.size)})` },
      preview,
      el("span", { class: "name", textContent: file.name }),
      el("button", {
        type: "button", class: "small remove", textContent: "✕", title: "Remove",
        onclick: () => { state.pendingFiles.splice(i, 1); renderPending(); },
      }));
  }));
}

$("composer").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const ch = state.channel;
  const content = $("message-input").value.trim();
  if (!ch || (!content && !state.pendingFiles.length)) return;
  const send = $("composer").querySelector("button[type=submit]");
  send.disabled = true;
  try {
    requireApproval();
    const files = [];
    for (const file of state.pendingFiles) {
      setStatus(`Uploading ${file.name}…`);
      // The server gets only the encrypted bytes; name, type and key travel in the message.
      const sealed = await sealFile(new Uint8Array(await file.arrayBuffer()));
      const form = new FormData();
      form.append("file", new Blob([sealed.data], { type: "application/octet-stream" }), "encrypted");
      const info = await request("POST", `/channels/${ch.id}/attachments`, form, true);
      files.push({ id: info.id, name: file.name, type: file.type || "application/octet-stream", size: file.size, key: sealed.key });
    }
    const ids = files.map((f) => f.id);
    const body = await outgoing(ch.id, content, files, replyInfo(state.replyTo));
    const message = await openMessage(await api("POST", `/channels/${ch.id}/messages`, { ...body, attachment_ids: ids }));
    state.pendingFiles = [];
    renderPending();
    cancelReply();
    $("message-input").value = "";
    autosizeInput();
    typingSentAt = 0;
    setStatus("");
    addMessage(message);
    ch.last_message_id = message.id;
    ch.last_read_id = message.id;
    $("messages").scrollTop = $("messages").scrollHeight;
    $("messages").querySelector(".unread-line")?.remove();
  } catch (e) {
    setStatus(e.message || String(e), true);
  } finally {
    send.disabled = false;
  }
});

// ------------------------------------------------------------ link previews

/** url → Promise of the preview (or null), for this page load. */
const previewCache = new Map();

function fetchPreview(url) {
  if (!previewCache.has(url)) {
    previewCache.set(url, api("GET", `/link-preview?url=${encodeURIComponent(url)}`).catch(() => {
      // Rate limits and errors: try again on a later render.
      setTimeout(() => previewCache.delete(url), 60_000);
      return null;
    }));
  }
  return previewCache.get(url);
}

/** A box that fills in with the page's title, text and picture once fetched. */
function renderLinkPreview(url) {
  if (!url) return null;
  const box = el("div", { class: "link-preview", hidden: true });
  fetchPreview(url).then((p) => {
    if (!p || (!p.title && !p.description)) return;
    const list = $("messages");
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    box.replaceChildren(...[
      p.image ? el("img", { src: p.image, alt: "", loading: "lazy" }) : null,
      el("div", { class: "link-preview-text" },
        p.site_name ? el("div", { class: "muted small", textContent: p.site_name }) : null,
        p.title ? el("a", { href: url, target: "_blank", rel: "noopener noreferrer nofollow", textContent: p.title }) : null,
        p.description ? el("div", { class: "muted", textContent: p.description }) : null),
    ].filter(Boolean));
    box.hidden = false;
    if (atBottom) list.scrollTop = list.scrollHeight;
  });
  return box;
}

// ------------------------------------------------------- GIFs and stickers

/** Sticker lists per group id, fetched when the picker opens. */
const stickerCache = new Map();
/** Largest GIF a group may store (the server checks too). */
const MAX_STICKER_BYTES = 2 * 1024 * 1024;

/** A sticker reference from a message body, or null when malformed. */
function validSticker(s) {
  const uuid = /^[0-9a-f-]{36}$/i;
  if (!s || typeof s.image_id !== "string" || !uuid.test(s.image_id)) return null;
  return { id: String(s.id || ""), image_id: s.image_id, name: String(s.name || "").slice(0, 32) };
}

function renderSticker(s) {
  const img = el("img", { class: "sticker", src: imageUrl(s.image_id), alt: s.name, title: s.name, loading: "lazy" });
  img.addEventListener("error", () => img.replaceWith(el("span", { class: "muted", textContent: `(GIF ${s.name} was removed)` })));
  return el("div", { class: "attachment" }, img);
}

async function stickersOf(groupId) {
  if (!stickerCache.has(groupId)) {
    const list = await run(() => api("GET", `/groups/${groupId}/stickers`));
    stickerCache.set(groupId, Array.isArray(list) ? list : []);
  }
  return stickerCache.get(groupId);
}

/** Groups whose stickers the picker shows: the open group, or all in direct messages. */
function pickerGroups() {
  return state.channel?.direct ? state.groups : state.group ? [state.group] : [];
}

let gifQuery = "";

async function renderGifPicker() {
  const picker = document.querySelector(".gif-picker");
  if (!picker) return;
  const groups = pickerGroups();
  const lists = await Promise.all(groups.map((g) => stickersOf(g.id)));
  const query = gifQuery.trim().toLowerCase();
  const sections = [];
  groups.forEach((g, i) => {
    const full = state.groups.find((x) => x.id === g.id) || g;
    const canManage = can(full.permissions, "MANAGE_GROUP");
    const items = lists[i].filter((s) => !query || s.name.includes(query));
    if (groups.length > 1 && !items.length) return;
    sections.push(el("div", { class: "gif-section" },
      groups.length > 1 ? el("div", { class: "muted", textContent: g.name }) : null,
      el("div", { class: "gif-grid" }, ...items.map((s) => el("div", { class: "gif-item" },
        el("button", {
          type: "button", title: s.name,
          onclick: () => sendSticker(s),
        }, el("img", { src: imageUrl(s.image_id), alt: s.name, loading: "lazy" })),
        canManage || s.created_by === state.session?.user.id ? el("button", {
          type: "button", class: "gif-remove", title: `Remove ${s.name} from the group`, textContent: "×",
          onclick: () => removeSticker(g.id, s),
        }) : null)))));
  });
  if (!sections.length) {
    sections.push(el("p", { class: "muted", textContent: query ? "No GIF with that name." : "No GIFs yet. Add the first one." }));
  }
  picker.querySelector(".gif-body").replaceChildren(...sections);
}

function closeGifPicker() {
  document.querySelector(".gif-picker")?.remove();
  document.removeEventListener("pointerdown", gifOutside, true);
}
function gifOutside(ev) {
  const picker = document.querySelector(".gif-picker");
  if (picker && !picker.contains(ev.target) && ev.target !== $("gif-button")) closeGifPicker();
}

$("gif-button").addEventListener("click", () => {
  if (document.querySelector(".gif-picker")) {
    closeGifPicker();
    return;
  }
  const search = el("input", { type: "search", placeholder: "Search GIFs", value: gifQuery, maxLength: 32 });
  search.addEventListener("input", () => {
    gifQuery = search.value;
    renderGifPicker();
  });
  search.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeGifPicker(); });
  const addable = !state.channel?.direct && can(state.group?.permissions, "ATTACH_FILES");
  const picker = el("div", { class: "gif-picker" },
    el("div", { class: "row" }, search,
      addable ? el("button", { type: "button", class: "small", textContent: "Add", title: "Add a GIF or image to this group", onclick: addSticker }) : null),
    el("div", { class: "gif-body" }));
  document.body.append(picker);
  const rect = $("gif-button").getBoundingClientRect();
  picker.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - picker.offsetWidth - 8))}px`;
  picker.style.bottom = `${window.innerHeight - rect.top + 4}px`;
  document.addEventListener("pointerdown", gifOutside, true);
  search.focus();
  renderGifPicker();
});

async function sendSticker(s) {
  const ch = state.channel;
  if (!ch) return;
  closeGifPicker();
  try {
    const body = await outgoing(ch.id, "", [], replyInfo(state.replyTo),
      { sticker: { id: s.id, image_id: s.image_id, name: s.name } });
    const message = await openMessage(await api("POST", `/channels/${ch.id}/messages`, body));
    cancelReply();
    addMessage(message);
    ch.last_message_id = message.id;
    ch.last_read_id = message.id;
    $("messages").scrollTop = $("messages").scrollHeight;
  } catch (e) {
    setStatus(e.message || String(e), true);
  }
}

function addSticker() {
  const groupId = state.group?.id;
  if (!groupId) return;
  const input = el("input", { type: "file", accept: "image/gif,image/png,image/webp,image/jpeg" });
  input.addEventListener("change", async () => {
    const file = input.files[0];
    if (!file) return;
    if (file.size > MAX_STICKER_BYTES) {
      setStatus(`${file.name} is larger than 2 MB.`, true);
      return;
    }
    closeGifPicker();
    const image = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    await ask({
      title: "Add GIF to the group",
      text: el("img", { class: "sticker", src: image, alt: "" }),
      fields: [{ id: "name", label: "Name (for searching)", value: file.name.replace(/\.[^.]+$/, "").slice(0, 32).toLowerCase() }],
      ok: "Add",
      submit: (v) => {
        if (!v.name) return "Enter a name.";
        return tryText(async () => {
          await api("POST", `/groups/${groupId}/stickers`, { name: v.name, image });
          stickerCache.delete(groupId);
          setStatus(`GIF ${v.name.toLowerCase()} added`);
        });
      },
    });
  });
  input.click();
}

async function removeSticker(groupId, s) {
  closeGifPicker();
  const ok = await ask({ title: `Remove GIF ${s.name}?`, text: "Messages that used it show a note instead.", ok: "Remove" });
  if (!ok) return;
  if (await run(() => api("DELETE", `/groups/${groupId}/stickers/${s.id}`)) !== undefined) stickerCache.delete(groupId);
}

// ---------------------------------------------------- mention autocomplete

const ac = { items: [], index: 0, query: null };

function hideAutocomplete() {
  ac.items = [];
  ac.query = null;
  $("autocomplete").hidden = true;
}

function updateAutocomplete() {
  const input = $("message-input");
  const query = state.channel?.direct ? null : mentionQuery(input.value, input.selectionStart);
  const members = [...state.members.values()].filter((m) => m.user_id !== state.session?.user.id);
  const items = query ? mentionCandidates(members, query.prefix) : [];
  if (!items.length) {
    hideAutocomplete();
    return;
  }
  ac.items = items;
  ac.query = query;
  ac.index = Math.min(ac.index, items.length - 1);
  $("autocomplete").replaceChildren(...items.map((m, i) => el("li", {
    class: i === ac.index ? "active" : "",
    textContent: m.display_name && m.display_name !== m.name ? `${m.display_name} (@${m.name})` : `@${m.name}`,
    onmousedown: (ev) => {
      ev.preventDefault();
      pickMention(i);
    },
  })));
  $("autocomplete").hidden = false;
}

function pickMention(i) {
  const input = $("message-input");
  const m = ac.items[i];
  const { start } = ac.query;
  const end = input.selectionStart;
  input.value = `${input.value.slice(0, start)}@${m.name} ${input.value.slice(end)}`;
  const caret = start + m.name.length + 2;
  input.setSelectionRange(caret, caret);
  autosizeInput();
  hideAutocomplete();
  input.focus();
}

/** Grows the message box with its text, up to the CSS max-height. */
function autosizeInput() {
  const input = $("message-input");
  input.style.height = "auto";
  // A box dragged larger may also grow past the usual limit.
  input.style.maxHeight = inputMinHeight ? `${Math.max(inputMinHeight, window.innerHeight * 0.4)}px` : "";
  const content = input.scrollHeight + input.offsetHeight - input.clientHeight;
  input.style.height = `${Math.max(content, inputMinHeight)}px`;
}

/** Puts formatting marks around the selection of the message box. */
function applyFormat(mark) {
  const input = $("message-input");
  const selected = input.value.slice(input.selectionStart, input.selectionEnd);
  // Code always becomes a block; a spoiler over several lines does too.
  const block = mark === "```" || (mark === "||" && selected.includes("\n"));
  const [before, after] = block ? [`${mark}\n`, `\n${mark}`] : [mark, mark];
  const r = wrapSelection(input.value, input.selectionStart, input.selectionEnd, before, after);
  input.focus();
  // execCommand keeps the browser's undo history; fall back to a plain set.
  input.setSelectionRange(0, input.value.length);
  if (!document.execCommand("insertText", false, r.text)) input.value = r.text;
  input.setSelectionRange(r.start, r.end);
  autosizeInput();
}

/**
 * Lets a handle be dragged up and down; `onDrag(dy)` gets the distance from
 * where the drag started, `onEnd` runs when it is let go.
 */
function dragHandle(handle, onStart, onDrag, onEnd) {
  handle.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    handle.setPointerCapture(ev.pointerId);
    const y = ev.clientY;
    onStart();
    document.body.classList.add("resizing");
    const move = (e) => onDrag(e.clientY - y);
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      document.body.classList.remove("resizing");
      onEnd();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  });
}

/** Height of the message box set by dragging its top edge (px), or 0 for automatic. */
let inputMinHeight = Number(settings.load().inputHeight) || 0;
{
  let start = 0;
  dragHandle($("input-resizer"),
    () => { start = $("message-input").offsetHeight; },
    (dy) => {
      const max = window.innerHeight * 0.7;
      inputMinHeight = Math.round(Math.min(max, Math.max(0, start - dy)));
      autosizeInput();
    },
    () => settings.save({ inputHeight: inputMinHeight }));
  $("input-resizer").addEventListener("dblclick", () => {
    inputMinHeight = 0;
    settings.save({ inputHeight: 0 });
    autosizeInput();
  });
}

autosizeInput();

/** Height of screen shares and webcams above the chat, set by dragging. */
function setMediaHeight(px) {
  if (px) $("chat").style.setProperty("--media-height", `${px}px`);
  else $("chat").style.removeProperty("--media-height");
}
setMediaHeight(Number(settings.load().mediaHeight) || 0);
{
  let start = 0;
  let height = 0;
  dragHandle($("media-resizer"),
    () => {
      const media = [$("cameras"), $("stage")].filter((n) => n.children.length);
      start = Math.max(...media.map((n) => n.getBoundingClientRect().height), 80);
    },
    (dy) => {
      height = Math.round(Math.min(window.innerHeight * 0.85, Math.max(80, start + dy)));
      setMediaHeight(height);
    },
    () => settings.save({ mediaHeight: height }));
  $("media-resizer").addEventListener("dblclick", () => {
    setMediaHeight(0);
    settings.save({ mediaHeight: 0 });
  });
}

for (const button of $("format-bar").querySelectorAll("button")) {
  // Keep the focus (and selection) in the message box.
  button.addEventListener("mousedown", (ev) => ev.preventDefault());
  button.addEventListener("click", () => applyFormat(button.dataset.wrap));
}

$("message-input").addEventListener("input", () => {
  autosizeInput();
  updateAutocomplete();
  sendTyping();
});
$("message-input").addEventListener("blur", () => setTimeout(hideAutocomplete, 100));
$("message-input").addEventListener("keydown", (ev) => {
  if (ac.items.length) {
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      ac.index = (ac.index + (ev.key === "ArrowDown" ? 1 : ac.items.length - 1)) % ac.items.length;
      updateAutocomplete();
      return;
    }
    if (ev.key === "Enter" || ev.key === "Tab") {
      ev.preventDefault();
      pickMention(ac.index);
      return;
    }
    if (ev.key === "Escape") {
      hideAutocomplete();
      return;
    }
  }
  if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && (ev.key === "b" || ev.key === "i")) {
    ev.preventDefault();
    applyFormat(ev.key === "b" ? "**" : "*");
    return;
  }
  // The send key is a setting; Enter with other modifiers adds a line.
  if (isSendKey(ev, settings.load().sendKey)) {
    ev.preventDefault();
    $("composer").requestSubmit();
  } else if (ev.key === "Escape" && state.replyTo) {
    cancelReply();
  }
});

/** Shows the chosen send key in the message box and on the Send button. */
function applySendKey(mode) {
  const label = sendKeyLabel(mode);
  $("message-input").dataset.placeholder = `Message (${label} to send)`;
  $("message-input").placeholder = $("message-input").dataset.placeholder;
  $("send").title = `Send (${label})`;
  window.dispatchEvent(new Event("tinlink:send-key"));
}

// ----------------------------------------------------------------- search

const search = { query: "", hits: [], shown: 0, running: 0 };
/** Results shown per page of the result list. */
const SEARCH_PAGE = 50;
/** Messages fetched per channel at most when searching (newest first). */
const SEARCH_MAX_PER_CHANNEL = 5000;

function closeSearch() {
  $("search-results").hidden = true;
  $("messages").hidden = false;
  updateJumpButton();
}

/**
 * Decrypted history per channel for searching in the browser: the server
 * cannot read encrypted messages, so it cannot search them either. Filled
 * on the first search and kept current by gateway events; it lives only in
 * this page's memory.
 */
const searchCache = new Map();

/** Fetches the messages of a channel that are not cached yet, newest first. */
async function syncSearchCache(channelId) {
  let entry = searchCache.get(channelId);
  if (!entry) searchCache.set(channelId, (entry = { messages: new Map(), complete: false }));
  // New messages since the last search, until one we already have.
  let before = null;
  for (;;) {
    const page = await api("GET", `/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ""}`);
    await Promise.all(page.map(openMessage));
    let known = false;
    for (const m of page) {
      if (entry.messages.has(m.id)) known = true;
      entry.messages.set(m.id, m);
    }
    if (page.length < 100) entry.complete = true;
    if (known || page.length < 100 || entry.messages.size >= SEARCH_MAX_PER_CHANNEL) break;
    before = page.at(-1).id;
  }
  // Then the older history, if a previous search stopped early.
  while (!entry.complete && entry.messages.size < SEARCH_MAX_PER_CHANNEL) {
    const oldest = [...entry.messages.keys()].sort()[0];
    const page = await api("GET", `/channels/${channelId}/messages?limit=100&before=${oldest}`);
    await Promise.all(page.map(openMessage));
    for (const m of page) entry.messages.set(m.id, m);
    if (page.length < 100) entry.complete = true;
  }
  return entry;
}

/** Keeps the search cache in step with new, edited and deleted messages. */
function updateSearchCache(type, m) {
  const entry = searchCache.get(m.channel_id);
  if (!entry) return;
  if (type === "message_deleted") entry.messages.delete(m.id);
  else if (type === "message_created" || entry.messages.has(m.id)) entry.messages.set(m.id, m);
}

/** Channels to search: the open group's channels and all direct messages. */
function searchScope() {
  const scope = state.dms.map((dm) => ({ id: dm.id, group_id: null, name: dm.user.display_name || dm.user.name }));
  if (state.group) {
    for (const ch of state.channels) scope.push({ id: ch.id, group_id: state.group.id, name: ch.name });
  }
  return scope;
}

/** Whether every term starts a word of the message text or of an attachment name. */
function messageMatches(m, terms) {
  const text = [m.content || "", ...(m.attachments || []).map((a) => a.filename || "")].join("\n");
  return terms.every((t) => highlightRanges(text, [t]).length > 0);
}

async function runSearch(query, more = false) {
  if (more) {
    showSearchHits();
    return;
  }
  const terms = searchTerms(query);
  const token = ++search.running;
  search.query = query;
  search.hits = [];
  search.shown = 0;
  $("search-hits").replaceChildren();
  $("search-more").hidden = true;
  $("messages").hidden = true;
  $("jump-latest").hidden = true;
  $("search-results").hidden = false;
  const scope = searchScope();
  let done = 0;
  $("search-summary").textContent = `Searching ${scope.length} channels…`;
  const hits = [];
  await Promise.all(scope.map(async (ch) => {
    try {
      const entry = await syncSearchCache(ch.id);
      for (const m of entry.messages.values()) {
        if (!m.locked && messageMatches(m, terms)) hits.push({ ...m, group_id: ch.group_id, channel_name: ch.name });
      }
    } catch {
      // A channel we may not read (any more); skip it.
    }
    done++;
    if (token === search.running) $("search-summary").textContent = `Searching… ${done} of ${scope.length} channels`;
  }));
  if (token !== search.running) return;
  search.hits = hits.sort((a, b) => (a.id < b.id ? 1 : -1));
  showSearchHits();
}

/** Shows the next page of search results. */
function showSearchHits() {
  const terms = searchTerms(search.query);
  const page = search.hits.slice(search.shown, search.shown + SEARCH_PAGE);
  $("search-hits").append(...page.map((h) => renderHit(h, terms)));
  search.shown += page.length;
  $("search-summary").textContent = search.hits.length
    ? `${search.hits.length} results for “${search.query}”`
    : `No results for “${search.query}”`;
  $("search-more").hidden = search.shown >= search.hits.length;
}

/** Text with the matched words wrapped in <mark>, built from DOM nodes. */
function highlighted(text, terms) {
  const nodes = [];
  let pos = 0;
  for (const [start, end] of highlightRanges(text, terms)) {
    if (start > pos) nodes.push(text.slice(pos, start));
    nodes.push(el("mark", { textContent: text.slice(start, end) }));
    pos = end;
  }
  nodes.push(text.slice(pos));
  return nodes;
}

function renderHit(h, terms) {
  const group = h.group_id ? state.groups.find((g) => g.id === h.group_id) : null;
  const where = h.group_id ? `# ${h.channel_name}${group ? ` · ${group.name}` : ""}` : `@ ${h.channel_name}`;
  return el("button", { type: "button", class: "hit", onclick: () => openHit(h) },
    el("div", { class: "meta" },
      el("span", { class: "where", textContent: where }),
      el("strong", { textContent: h.author_name || "deleted user" }),
      el("span", { textContent: ` ${formatTime(h.created_at)}` })),
    el("div", { class: "text" }, ...highlighted(h.content || "(attachment)", terms)));
}

/** Opens the channel of a search hit and scrolls to the message. */
async function openHit(h) {
  if (!h.group_id) {
    let dm = state.dms.find((d) => d.id === h.channel_id);
    if (!dm) {
      await loadDms();
      dm = state.dms.find((d) => d.id === h.channel_id);
    }
    if (!dm) return;
    if (state.view !== "dms") showDms();
    await openChannel(dmChannel(dm));
  } else {
    if (state.view !== "group" || state.group?.id !== h.group_id) await selectGroup(h.group_id);
    const ch = state.channels.find((c) => c.id === h.channel_id);
    if (!ch) return;
    await openChannel(ch);
  }
  await jumpTo(h.id);
}

async function jumpTo(messageId) {
  // Page back through the history until the message is loaded.
  for (let i = 0; i < 20 && !state.messages.some((m) => m.id === messageId); i++) {
    if (state.noOlder || !state.messages.length) break;
    await loadMessages(state.messages[0].id);
  }
  const node = $("messages").querySelector(`[data-id="${messageId}"]`);
  if (!node) {
    setStatus("That message is too far back to show.");
    return;
  }
  node.scrollIntoView({ block: "center" });
  node.classList.add("highlight");
  setTimeout(() => node.classList.remove("highlight"), 2000);
}

$("search-input").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    const query = $("search-input").value.trim();
    if (searchTerms(query).length) runSearch(query);
  } else if (ev.key === "Escape") {
    $("search-input").value = "";
    closeSearch();
  }
});
$("search-close").addEventListener("click", closeSearch);
$("search-more").addEventListener("click", () => runSearch(search.query, true));

// ------------------------------------------------------------ notifications

function askNotificationPermission() {
  if ("Notification" in window && Notification.permission === "default") {
    Notification.requestPermission().catch(() => {});
  }
}

/** Shows a notification; `open` runs when it is clicked. */
function showNotification(title, body, tag, channelId, open) {
  try {
    const n = new Notification(title, { body, tag });
    n.onclick = () => {
      window.focus();
      open();
      n.close();
    };
  } catch {
    // Chrome on Android only allows notifications through a service worker;
    // a click there comes back as an "open-channel" message (see sw.js).
    navigator.serviceWorker?.ready
      .then((reg) => reg.showNotification(title, { body, tag, data: { channelId } }))
      .catch(() => {});
  }
}

/** Opens the channel or conversation a notification was about. */
async function openNotified(channelId) {
  const dm = state.dms.find((d) => d.id === channelId);
  if (dm) {
    openDm(dm.user.id);
    return;
  }
  const ch = state.channels.find((c) => c.id === channelId);
  if (ch) {
    if (state.view !== "group") await selectGroup(ch.group_id);
    openChannel(state.channels.find((c) => c.id === channelId) || ch);
    return;
  }
  // A channel of another group: open that group; its saved channel follows.
  const group = state.groups.find((g) => g.id === channelGroups.get(channelId));
  if (group) selectGroup(group.id);
}

/** Channel id -> group id, from new messages of groups that are not open. */
const channelGroups = new Map();

function notifyMention(m) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const ch = state.channels.find((c) => c.id === m.channel_id);
  const dm = state.dms.find((d) => d.id === m.channel_id);
  const body = (m.content || "").slice(0, 200) || (m.sticker ? `GIF ${m.sticker.name}` : "(attachment)");
  const title = dm ? `${m.author_name || "Someone"} (direct message)`
    : `${m.author_name || "Someone"}${ch ? ` in #${ch.name}` : ""}`;
  showNotification(title, body, m.id, m.channel_id, () => openNotified(m.channel_id));
}

navigator.serviceWorker?.addEventListener("message", (ev) => {
  if (ev.data?.type === "open-channel" && ev.data.channelId) openNotified(ev.data.channelId);
});

if ("serviceWorker" in navigator && "Notification" in window) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

// ------------------------------------------------- notification level

const NOTIFY_LABELS = {
  all: "All messages",
  mentions: "Only @mentions",
  off: "Nothing",
};

async function loadNotifySettings() {
  const list = await run(() => api("GET", "/users/me/notify"));
  for (const n of list || []) state.notify.set(n.channel_id, n.level);
}

function rememberNotify(channelId, level) {
  if (level) state.notify.set(channelId, level);
  else state.notify.delete(channelId);
}

/** A bell in the channel list when the level differs from the default. */
function notifyMarker(channelId, direct) {
  const level = state.notify.get(channelId);
  if (!level || level === notifyLevel(null, direct)) return null;
  return el("span", {
    class: "notify-marker",
    title: `Notifications: ${NOTIFY_LABELS[level]}`,
    textContent: level === "off" ? "🔕" : level === "all" ? "🔔" : "@",
  });
}

function renderNotifyButton() {
  const ch = state.channel;
  const button = $("notify-button");
  button.hidden = !ch;
  if (!ch) return;
  const level = notifyLevel(state.notify.get(ch.id), !!ch.direct);
  button.textContent = level === "off" ? "🔕" : "🔔";
  button.classList.toggle("on", level === "all");
  button.title = `Notifications: ${NOTIFY_LABELS[level]}`;
}

$("notify-button").addEventListener("click", async () => {
  const ch = state.channel;
  if (!ch) return;
  const direct = !!ch.direct;
  const current = state.notify.get(ch.id) || "";
  const fallback = NOTIFY_LABELS[notifyLevel(null, direct)];
  const values = await ask({
    title: `Notifications for ${direct ? "@" : "#"}${ch.name}`,
    text: "Applies to you only, on all your devices. Notifications and the message sound follow this setting.",
    fields: [{
      id: "level",
      label: "Notify me about",
      value: current,
      options: [["", `Default (${fallback})`], ["all", NOTIFY_LABELS.all], ["mentions", NOTIFY_LABELS.mentions], ["off", NOTIFY_LABELS.off]],
    }],
    ok: "Save",
    submit: (v) => tryText(async () => {
      await api("PUT", `/channels/${ch.id}/notify`, { level: v.level || null });
      rememberNotify(ch.id, v.level || null);
    }),
  });
  if (!values) return;
  askNotificationPermission();
  renderNotifyButton();
  renderTree();
});

/** Bookkeeping for a new message: unread markers, mention badge, notification. */
function onMessageCreated(e) {
  const m = e.data;
  const mine = m.author_id === state.session?.user.id;
  const mentioned = mentionsMe(m);
  const open = state.channel?.id === m.channel_id;
  if (m.author_id) state.typing.remove(m.channel_id, m.author_id);
  if (open) renderTyping();
  if (!e.group_id) {
    onDirectMessage(m, mine, open);
    return;
  }
  if (state.group?.id === e.group_id) {
    const ch = state.channels.find((c) => c.id === m.channel_id);
    if (ch) {
      ch.last_message_id = m.id;
      if (mine) ch.last_read_id = m.id;
      else if (mentioned && !(open && watching())) ch.mention_count = (ch.mention_count || 0) + 1;
      renderTree();
    }
  } else if (!mine) {
    channelGroups.set(m.channel_id, e.group_id);
    refreshGroups();
  }
  if (open) {
    addMessage(m);
    markRead();
  }
  if (!mine && !state.blocked.has(m.author_id) && !(open && watching())
    && shouldNotify(state.notify.get(m.channel_id), false, mentioned)) {
    notifyMention(m);
    sounds.play("message");
  }
}

// --------------------------------------------------------- direct messages

async function loadDms() {
  const list = await run(() => api("GET", "/dms"));
  if (!list) return;
  state.dms = list;
  for (const dm of list) rememberNotify(dm.id, dm.notify);
  renderDmButton();
  if (state.view === "dms") renderDmList();
}

function renderDmButton() {
  const unread = state.dms.reduce((n, d) => n + (d.unread_count || 0), 0);
  $("dm-button").classList.toggle("active", state.view === "dms");
  $("dm-entry").querySelector(".badge-count")?.remove();
  if (unread && state.view !== "dms") {
    $("dm-entry").append(el("span", { class: "badge-count", textContent: String(unread) }));
  }
  updateTitle();
}

/** The chat view of a direct message channel. */
function dmChannel(dm) {
  return {
    id: dm.id,
    direct: true,
    userId: dm.user.id,
    name: dm.user.display_name || dm.user.name,
    permissions: DM_PERMISSIONS,
    last_message_id: dm.last_message_id,
    last_read_id: dm.last_read_id,
    mention_count: 0,
  };
}

function showDms() {
  state.view = "dms";
  $("group-name").textContent = "Direct messages";
  $("group-invite").hidden = true;
  $("group-settings").hidden = true;
  $("member-panel").hidden = true;
  renderGroups();
  renderDmButton();
  const open = state.channel?.direct ? state.dms.find((d) => d.id === state.channel.id) : null;
  openChannel(open ? dmChannel(open) : state.dms[0] ? dmChannel(state.dms[0]) : null);
}

function renderDmList() {
  const tree = $("channel-tree");
  if (!state.dms.length) {
    tree.replaceChildren(el("p", {
      class: "muted", style: "padding: 0 12px",
      textContent: "No conversations yet. Click a member in a group's member list to write to them.",
    }));
    return;
  }
  tree.replaceChildren(...state.dms.map((dm) => {
    const active = dm.id === state.channel?.id;
    const unread = !active && dm.unread_count > 0;
    return el("div", { class: `channel dm${active ? " active" : ""}${unread ? " unread" : ""}` },
      el("button", {
        type: "button", class: "name", title: `@${dm.user.name}`,
        onclick: () => openChannel(dmChannel(dm)),
      },
      el("span", { class: `dot${dm.user.online ? " online" : ""}` }),
      avatar(dm.user, "medium"),
      el("span", { class: "ellipsis", textContent: dm.user.display_name || dm.user.name }),
      notifyMarker(dm.id, true)),
      unread ? el("span", { class: "mentions", textContent: String(dm.unread_count) }) : null);
  }));
}

/** Opens (or creates) the conversation with a user and switches to it. */
async function openDm(userId) {
  let dm = state.dms.find((d) => d.user.id === userId);
  if (!dm) {
    dm = await run(() => api("POST", "/dms", { user_id: userId }));
    if (!dm) return;
    state.dms = [dm, ...state.dms.filter((d) => d.id !== dm.id)];
  }
  if (state.view !== "dms") showDms();
  openChannel(dmChannel(dm));
}

$("dm-button").addEventListener("click", () => {
  if (state.view !== "dms") showDms();
});

function onDirectMessage(m, mine, open) {
  const dm = state.dms.find((d) => d.id === m.channel_id);
  if (!dm) {
    // A new conversation.
    loadDms();
  } else {
    dm.last_message_id = m.id;
    if (mine) dm.last_read_id = m.id;
    else if (!(open && watching())) dm.unread_count = (dm.unread_count || 0) + 1;
    state.dms = [dm, ...state.dms.filter((d) => d !== dm)];
    renderDmButton();
    if (state.view === "dms") renderDmList();
  }
  if (open) {
    addMessage(m);
    markRead();
  }
  // A poke notifies through its own popup and sound.
  if (!mine && !m.poke && !(open && watching()) && shouldNotify(state.notify.get(m.channel_id), true, mentionsMe(m))) {
    notifyMention(m);
    sounds.play("message");
  }
}

function onPresence(userId, online, inGroup) {
  const member = inGroup ? state.members.get(userId) : null;
  if (member && member.online !== online) {
    member.online = online;
    renderMembers();
  }
  const dm = state.dms.find((d) => d.user.id === userId);
  if (dm && dm.user.online !== online) {
    dm.user.online = online;
    if (state.view === "dms") renderDmList();
  }
}

/** Another user (or we, in another session) changed name or avatar. */
function onUserUpdated(user) {
  const profile = { display_name: user.display_name, avatar_id: user.avatar_id };
  if (user.id === state.session?.user.id) {
    Object.assign(state.session.user, profile);
    store.set("tinlink.session", state.session);
    renderMe();
  }
  const member = state.members.get(user.id);
  if (member) {
    Object.assign(member, profile);
    renderMembers();
    renderTree();
  }
  const dm = state.dms.find((d) => d.user.id === user.id);
  if (dm) {
    Object.assign(dm.user, profile);
    if (state.view === "dms") renderDmList();
  }
  // Author names and avatars in the open chat.
  for (const m of state.messages) {
    if (m.author_id === user.id) {
      m.author_name = user.display_name;
      replaceMessage(m);
    }
  }
}

// ---------------------------------------------------------------- privacy

async function loadPrivacy() {
  const privacy = await run(() => api("GET", "/users/me/privacy"));
  if (privacy) applyPrivacy(privacy);
}

function applyPrivacy(privacy) {
  const before = state.blocked;
  state.privacy = privacy;
  state.blocked = new Set(privacy.blocked.map((u) => u.id));
  renderPrivacySettings();
  renderBlockButton();
  renderMembers();
  // Show or hide the messages of users whose block changed.
  for (const m of state.messages) {
    if (before.has(m.author_id) !== state.blocked.has(m.author_id)) replaceMessage(m);
  }
}

async function setBlocked(userId, blocked) {
  if (blocked && !await ask({
    title: `Block ${userName(userId)}?`,
    text: "Neither of you can poke the other or write direct messages, and their messages are hidden from you. They are not told.",
    ok: "Block",
  })) return;
  const ok = await run(() => api(blocked ? "PUT" : "DELETE", `/users/me/blocks/${userId}`, blocked ? {} : undefined));
  if (ok !== undefined) loadPrivacy();
}

/** Block or unblock button in the header of a direct message. */
function renderBlockButton() {
  const userId = state.channel?.direct ? state.channel.userId : null;
  $("block-button").hidden = !userId;
  if (!userId) return;
  const blocked = state.blocked.has(userId);
  $("block-button").textContent = blocked ? "Unblock" : "Block";
  $("block-button").title = blocked ? "Allow pokes and messages again" : "Block this user";
  $("composer").classList.toggle("blocked", blocked);
}
$("block-button").addEventListener("click", () => {
  const userId = state.channel?.userId;
  if (userId) setBlocked(userId, !state.blocked.has(userId));
});

/** Poke setting and the list of blocked users under Chat settings. */
function renderPrivacySettings() {
  $("accept-pokes").checked = state.privacy.accept_pokes;
  $("blocked-users").replaceChildren(...(state.privacy.blocked.length
    ? state.privacy.blocked.map((u) => el("li", {},
      avatar(u, "small"),
      el("span", { class: "ellipsis", textContent: u.display_name || u.name }),
      el("button", { type: "button", class: "small", textContent: "Unblock", onclick: () => setBlocked(u.id, false) })))
    : [el("li", { class: "muted", textContent: "Nobody blocked." })]));
}
$("accept-pokes").addEventListener("change", async () => {
  const privacy = await run(() => api("PATCH", "/users/me/privacy", { accept_pokes: $("accept-pokes").checked }));
  if (privacy) applyPrivacy(privacy);
});

// ------------------------------------------------------------------ pokes

/** Small hand button that pokes a user; used in member and voice lists. */
function pokeButton(userId) {
  return el("button", {
    type: "button", class: "poke", title: "Poke", ariaLabel: "Poke", textContent: "👉",
    onclick: (ev) => {
      ev.stopPropagation();
      pokeUser(userId);
    },
  });
}

function userName(userId) {
  const dm = state.dms.find((d) => d.user.id === userId);
  if (dm) return dm.user.display_name || dm.user.name;
  return state.members.has(userId) ? memberName(userId) : "Someone";
}

/**
 * Asks for an optional message and pokes. The message is encrypted with the
 * key of the conversation with that user, which is opened for it.
 */
async function pokeUser(userId, prefill = "") {
  await ask({
    title: `Poke ${userName(userId)}`,
    text: "They get a popup and a sound. A message is optional.",
    fields: [{ id: "text", label: "Message", value: prefill, placeholder: "e.g. come to voice?" }],
    ok: "Poke",
    submit: (v) => tryText(async () => {
      const text = v.text.slice(0, POKE_MAX_LEN);
      requireApproval();
      let dm = state.dms.find((d) => d.user.id === userId);
      if (!dm) {
        dm = await api("POST", "/dms", { user_id: userId });
        state.dms = [...state.dms.filter((d) => d.id !== dm.id), dm];
        if (state.view === "dms") renderDmList();
      }
      const body = text ? { content: (await state.keyring.encrypt(dm.id, { poke: text })).content } : {};
      try {
        await api("POST", `/users/${userId}/poke`, body);
      } catch (e) {
        if (/offline/.test(e.message)) throw new Error(`${userName(userId)} is offline.`);
        if (/too many/.test(e.message)) throw new Error("Not so fast, wait a moment before poking again.");
        throw e;
      }
      // The poke also stays in the conversation; the popup already notified.
      const note = { text: text ? `👉 Poke: ${text}` : "👉 Poke", poke: true };
      await api("POST", `/channels/${dm.id}/messages`, { ...(await state.keyring.encrypt(dm.id, note)), mentions: [] })
        .catch((e) => console.warn("poke message not stored", e));
      setStatus(`Poked ${userName(userId)}`);
    }),
  });
}

$("poke-button").addEventListener("click", () => {
  if (state.channel?.userId) pokeUser(state.channel.userId);
});

const POKE_MAX_LEN = 300;
/** Pokes waiting in the popup, newest last. */
const pokes = [];

async function onPoke(e) {
  const from = e.data?.from;
  if (!from?.id) return;
  let text = "";
  if (e.data.content && e.channel_id) {
    try {
      if (!state.keyring) throw new Error("no keys");
      const body = await state.keyring.decrypt(e.channel_id, from.id, e.data.content);
      text = typeof body.poke === "string" ? body.poke.slice(0, POKE_MAX_LEN) : "";
    } catch {
      text = "(encrypted message, this browser has no key for it yet)";
    }
  }
  const name = from.display_name || from.name;
  pokes.push({ from, name, text, at: new Date() });
  if (pokes.length > 20) pokes.shift();
  renderPokes();
  sounds.play("poke");
  if ("Notification" in window && Notification.permission === "granted") {
    showNotification(`👉 ${name} poked you`, text || "Poke", `poke-${Date.now()}`, e.channel_id, () => openDm(from.id));
  }
}

/** The popup with every poke since it was last closed. */
function renderPokes() {
  let box = $("poke-popup");
  if (!pokes.length) {
    box?.close();
    return;
  }
  if (!box) {
    box = el("dialog", { id: "poke-popup", class: "poke-popup" });
    box.addEventListener("close", () => {
      pokes.length = 0;
      box.remove();
    });
    document.body.append(box);
  }
  const time = (d) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  box.replaceChildren(
    el("h2", { textContent: pokes.length > 1 ? `👉 ${pokes.length} pokes` : "👉 Poke" }),
    el("ul", {}, ...pokes.map((p) => el("li", {},
      avatar(p.from, "medium"),
      el("div", { class: "poke-text" },
        el("div", {}, el("strong", { textContent: p.name }), " poked you ", el("span", { class: "muted", textContent: time(p.at) })),
        p.text ? el("div", { class: "poke-message", textContent: p.text }) : null),
      el("div", { class: "poke-actions" },
        el("button", {
          type: "button", class: "small", textContent: "Message",
          onclick: () => { box.close(); openDm(p.from.id); },
        }),
        el("button", {
          type: "button", class: "small", textContent: "Poke back",
          onclick: () => { box.close(); pokeUser(p.from.id); },
        }))))),
    el("div", { class: "row end" },
      el("button", { type: "button", textContent: "OK", onclick: () => box.close() })));
  if (!box.open) box.showModal();
  box.querySelector(".row.end button").focus();
}

// ----------------------------------------------------------------- typing

let typingSentAt = 0;

/** Tells others we are typing, at most every 3 s. */
function sendTyping() {
  const ch = state.channel;
  if (!ch || !$("message-input").value.trim() || gateway?.readyState !== WebSocket.OPEN) return;
  const now = Date.now();
  if (now - typingSentAt < 3000) return;
  typingSentAt = now;
  gateway.send(JSON.stringify({ type: "typing", channel_id: ch.id }));
}

function renderTyping() {
  clearTimeout(renderTyping.timer);
  const names = state.channel ? state.typing.names(state.channel.id, Date.now()) : [];
  $("typing").textContent = typingText(names);
  // Re-check when the notices expire.
  if (names.length) renderTyping.timer = setTimeout(renderTyping, 1000);
}

// ---------------------------------------------------------------- gateway

let gateway = null;
let gatewayRetry = 0;
let gatewayTimer = null;

function openGateway() {
  closeGateway();
  const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/gateway`;
  const ws = new WebSocket(url);
  gateway = ws;
  ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: state.session.token }));
  ws.onmessage = (msg) => {
    let e;
    try {
      e = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (e.type === "ready") {
      const reconnected = gatewayRetry > 0;
      gatewayRetry = 0;
      setGatewayStatus(true);
      // Catch up on what happened while disconnected.
      if (reconnected) onGatewayEvent({ type: "resync" });
      return;
    }
    if (e.type === "error") {
      ws.close();
      return;
    }
    onGatewayEvent(e);
  };
  ws.onclose = () => {
    if (gateway !== ws) return;
    setGatewayStatus(false);
    const delay = Math.min(30, 2 ** gatewayRetry++) * 1000;
    gatewayTimer = setTimeout(() => {
      if (state.session) openGateway();
    }, delay);
  };
}

function closeGateway() {
  clearTimeout(gatewayTimer);
  if (gateway) {
    const ws = gateway;
    gateway = null;
    ws.close();
  }
  setGatewayStatus(false);
}

function setGatewayStatus(connected) {
  $("gateway-dot").classList.toggle("online", connected);
  $("gateway-dot").title = connected ? "Live updates connected" : "Reconnecting…";
}

function onGatewayEvent(e) {
  const inGroup = state.group && e.group_id === state.group.id;
  switch (e.type) {
    case "message_created":
      openMessage(e.data).then(() => {
        updateSearchCache(e.type, e.data);
        onMessageCreated(e);
      });
      break;
    case "message_updated":
      openMessage(e.data).then((m) => {
        updateSearchCache(e.type, m);
        replaceMessage(m);
      });
      break;
    case "message_deleted":
      updateSearchCache(e.type, { id: e.data.id, channel_id: e.channel_id });
      removeMessage(e.data.id);
      break;
    case "reaction_added":
      onReactionAdded(e.data);
      break;
    case "reaction_removed":
      onReactionRemoved(e.data);
      break;
    case "voice_joined":
      if (inGroup && !state.voice.some((v) => v.channel_id === e.channel_id && v.user_id === e.data.user_id)) {
        state.voice.push({ channel_id: e.channel_id, user_id: e.data.user_id });
        renderTree();
      }
      if (inMyVoiceChannel(e)) sounds.play("user-joined");
      break;
    case "voice_left":
      if (inGroup) {
        state.voice = state.voice.filter((v) => !(v.channel_id === e.channel_id && v.user_id === e.data.user_id));
        renderTree();
      }
      if (inMyVoiceChannel(e)) sounds.play("user-left");
      break;
    case "voice_moved":
      // A moderator moved us: the server disconnected us, join the target.
      if (e.user_id === state.session?.user.id) {
        const target = state.channels.find((c) => c.id === e.data.to);
        if (target) {
          movedAt = Date.now();
          joinVoice(target, { sound: "moved" });
        }
      }
      break;
    case "group_deleted":
    case "member_left":
      loadGroups().then(() => {
        if (state.group && !state.groups.some((g) => g.id === state.group.id)) {
          if (state.groups[0]) selectGroup(state.groups[0].id);
          else renderEmptyGroup();
        } else if (inGroup) refreshGroup();
      });
      break;
    case "presence_changed":
      onPresence(e.user_id, e.data.online, inGroup);
      break;
    case "user_updated":
      onUserUpdated(e.data);
      break;
    case "typing":
      if (e.user_id !== state.session?.user.id) {
        const name = state.dms.find((d) => d.id === e.channel_id)?.user.display_name
          || (state.members.has(e.user_id) ? memberName(e.user_id) : e.data.name);
        state.typing.add(e.channel_id, e.user_id, name, Date.now());
        if (state.channel?.id === e.channel_id) renderTyping();
      }
      break;
    case "keys_changed":
      onKeysChanged(e.user_id);
      break;
    case "poke":
      onPoke(e);
      break;
    case "privacy_updated":
      loadPrivacy();
      break;
    case "stickers_changed":
      stickerCache.delete(e.group_id);
      if (document.querySelector(".gif-picker")) renderGifPicker();
      break;
    case "channel_keys_added":
      onChannelKeysAdded(e.channel_id);
      break;
    case "resync":
      loadGroups();
      loadDms();
      refreshGroup();
      if (state.channel) loadMessages();
      break;
    default:
      // channel_created/updated/deleted, member_joined, group_updated, voice_mute_changed
      if (inGroup) refreshGroup();
      if (e.type === "group_updated" || e.type === "member_joined") {
        refreshGroups();
        shareKeysSoon();
      }
      if (e.type === "group_updated") playRoleChange(e);
  }
}

// ------------------------------------------------------------- encryption

/** Name of this browser in the device list. */
function browserName() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "macOS" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

/**
 * The post fields of a message: encrypted with the channel key and with the
 * mentioned users named, since the server cannot read them.
 */
function requireApproval() {
  if (!state.keyring?.approved) throw new Error("Approve this browser for encryption first (click your name).");
}

async function outgoing(channelId, content, files = [], reply = null, extra = {}) {
  requireApproval();
  const names = mentionedNames(content);
  const users = [...state.members.values(), ...state.dms.map((d) => d.user)];
  const mentioned = users.filter((u) => names.includes(u.name?.toLowerCase())).map((u) => u.id ?? u.user_id);
  // A reply notifies the author of the message it answers.
  if (reply?.author_id && reply.author_id !== state.session?.user.id) mentioned.push(reply.author_id);
  const mentions = [...new Set(mentioned)];
  const body = files?.length ? { text: content, files } : { text: content };
  if (reply) body.reply = reply;
  Object.assign(body, extra);
  return { ...(await state.keyring.encrypt(channelId, body)), mentions };
}

/** Decrypts an encrypted message in place; marks it locked without a key. */
async function openMessage(m) {
  if (!m) return m;
  if (m.encrypted && !m.opened) {
    m.envelope ??= m.content;
    try {
      if (!state.keyring) throw new Error("no keys");
      const body = await state.keyring.decrypt(m.channel_id, m.author_id, m.envelope);
      m.content = typeof body.text === "string" ? body.text : "";
      m.poke = body.poke === true;
      applyFiles(m, body.files);
      m.reply = validReply(body.reply);
      m.sticker = validSticker(body.sticker);
      m.opened = true;
      m.locked = false;
    } catch {
      m.content = "";
      m.locked = true;
    }
  }
  if (m.reactions?.length) await Promise.all(m.reactions.map((r) => openReaction(m, r)));
  return m;
}

/** The reply part of a message body, or null when it is missing or malformed. */
function validReply(reply) {
  if (!reply || typeof reply.id !== "string" || !/^[0-9a-f-]{36}$/i.test(reply.id)) return null;
  return {
    id: reply.id,
    author_id: typeof reply.author_id === "string" ? reply.author_id : null,
    text: typeof reply.text === "string" ? reply.text.slice(0, REPLY_QUOTE_LEN) : "",
  };
}

/**
 * Decrypts a reaction's emoji into `r.emoji` (null if it does not open or
 * belongs to another message, so the server cannot move reactions around).
 */
async function openReaction(m, r) {
  if (r.emoji !== undefined && !r.locked) return;
  try {
    if (!state.keyring) throw new Error("no keys");
    const body = await state.keyring.decrypt(m.channel_id, r.user_id, r.content);
    r.emoji = body.message === m.id && validEmoji(body.reaction) ? body.reaction : null;
    r.locked = false;
  } catch {
    // Its key may still arrive; reopenLocked tries again.
    r.emoji = null;
    r.locked = true;
  }
}

/** Puts the names, types and keys from an encrypted message on its attachments. */
function applyFiles(m, files) {
  if (!Array.isArray(files)) return;
  m.files = files.filter((f) => f && typeof f.id === "string" && typeof f.key === "string");
  for (const a of m.attachments || []) {
    const f = m.files.find((x) => x.id === a.id);
    if (!f) continue;
    a.filename = String(f.name || "file");
    a.content_type = String(f.type || "application/octet-stream");
    a.size_bytes = Number(f.size) || a.size_bytes;
    a.key = f.key;
  }
}

/** Tries locked messages of the open channel again, e.g. after keys arrived. */
async function reopenLocked() {
  for (const m of state.messages.filter((x) => x.locked || x.reactions?.some((r) => r.locked))) {
    await openMessage(m);
    replaceMessage(m);
  }
}

/** Sets up this browser's keys after login; asks for what is missing. */
async function setupEncryption() {
  if (!crypto.subtle) return;
  const keyring = createKeyring({
    api,
    userId: state.session.user.id,
    onWarning: (userId) => keyChanged(userId),
  });
  state.keyring = keyring;
  try {
    let status = await keyring.setup(browserName());
    if (status === "revoked") status = await keyring.setup(browserName());
    if (state.keyring !== keyring) return;
    if (status === "new_identity") await showRecoveryKey(await keyring.createIdentity());
    else if (status === "pending") await approveThisBrowser();
    if (keyring.approved) {
      await approvePendingDevices();
      shareKeysSoon();
    }
  } catch (e) {
    console.warn("encryption setup failed", e);
    setStatus(`Encryption is not available: ${e.message || e}`, true);
  }
}

async function showRecoveryKey(text) {
  await ask({
    title: "Your recovery key",
    text: el("div", {},
      el("p", { textContent: "Tinlink encrypts voice and messages end to end. This key restores your access on a new device or browser. Keep it in your password manager; nobody else, not even the server, can recover it for you." }),
      el("div", { class: "recovery-key" }, ...text.split(/\s+/).map((group) => el("span", { textContent: group }))),
      el("p", {}, el("button", {
        type: "button", class: "small", textContent: "Copy",
        onclick: (ev) => navigator.clipboard.writeText(text).then(() => { ev.target.textContent = "Copied"; }),
      }))),
    fields: [{ id: "saved", label: "I have saved my recovery key", type: "checkbox" }],
    cancel: false,
    ok: "Done",
    submit: (v) => (v.saved ? null : "Please save the key first."),
  });
}

/** Asks for the recovery key, or for approval on another device. */
async function approveThisBrowser() {
  const keyring = state.keyring;
  const code = await keyring.code();
  let lost = false;
  await ask({
    title: "Approve this browser",
    text: el("div", {},
      el("p", { textContent: "Your account is protected with end-to-end encryption. Enter your recovery key, or approve this browser in Tinlink on a device that is already approved. It shows this code:" }),
      el("p", {}, el("code", { class: "code", textContent: code }))),
    fields: [{ id: "recovery", label: "Recovery key", placeholder: "XXXX XXXX …" }],
    ok: "Approve",
    cancel: true,
    extra: el("button", {
      type: "button", class: "link small", textContent: "Lost your recovery key?",
      onclick: () => {
        lost = true;
        $("dialog-cancel").click();
      },
    }),
    submit: (v) => {
      if (keyring.approved) return null;
      if (!v.recovery) return "Enter the recovery key, or approve on another device.";
      return tryText(() => keyring.useRecoveryKey(v.recovery));
    },
  });
  if (lost && !keyring.approved) return resetEncryption();
  if (keyring.approved) {
    setStatus("This browser is approved for encryption");
    shareKeysSoon();
    reopenLocked();
  }
}

/** Starts over with a new identity and recovery key after losing the old one. */
async function resetEncryption() {
  const keyring = state.keyring;
  const yes = await ask({
    title: "Reset encryption?",
    text: el("div", {},
      el("p", { textContent: "Without the recovery key and without another approved device, your encrypted history cannot be opened anymore; nobody can recover it." }),
      el("p", { textContent: "A reset gives you a new recovery key. Your other devices and browsers need approval again, and members see that your security key changed until they confirm it. They can share older channel keys with you again afterwards." })),
    fields: [{ id: "sure", label: "I have neither my recovery key nor an approved device", type: "checkbox" }],
    ok: "Reset",
    submit: (v) => (v.sure ? null : "Please confirm first."),
  });
  if (!yes) return approveThisBrowser();
  const text = await run(() => keyring.createIdentity({ reset: true, deviceName: browserName() }));
  if (!text) return;
  await showRecoveryKey(text);
  setStatus("Encryption was reset; this browser is approved");
  shareKeysSoon();
  reopenLocked();
}

/** Users whose changed key was already asked about in this session. */
const keyChangesAsked = new Set();

/** Asks whether to trust the new key of a user who reset their encryption. */
async function keyChanged(userId) {
  if (keyChangesAsked.has(userId)) return;
  keyChangesAsked.add(userId);
  while ($("dialog").open) await new Promise((r) => setTimeout(r, 1000));
  const name = memberName(userId) !== "unknown" ? memberName(userId)
    : state.dms.find((d) => d.user.id === userId)?.user.display_name || "A member";
  const yes = await ask({
    title: "Security key changed",
    text: el("div", {},
      el("p", { textContent: `${name} has a new security key. That happens when they reset their encryption after losing their recovery key, but also when someone tampers with the server.` }),
      el("p", { textContent: "Ask them in person, by phone or another way whether they reset it. Until you confirm, their new devices get no keys from you." })),
    ok: "They reset it, trust the new key",
    cancel: true,
  });
  if (!yes) {
    setStatus(`The security key of ${name} changed; Tinlink asks again next time.`, true);
    return;
  }
  await run(async () => {
    await state.keyring.trust(userId);
    setStatus(`Trusting the new security key of ${name}`);
    shareKeysSoon();
    reopenLocked();
  });
}

/** Offers to approve own devices that wait for it. */
async function approvePendingDevices({ explicit = false } = {}) {
  const keyring = state.keyring;
  if (!keyring?.canApprove) {
    if (explicit) setStatus("Only a device that was set up with the recovery key can approve others.", true);
    return;
  }
  const pending = await keyring.pendingDevices();
  if (!pending.length && explicit) setStatus("No device is waiting for approval.");
  for (const d of pending) {
    const yes = await ask({
      title: "Approve a new device?",
      text: el("div", {},
        el("p", { textContent: `"${d.name}" wants to read your encrypted channels. Approve it only if it shows this code:` }),
        el("p", {}, el("code", { class: "code", textContent: d.code }))),
      ok: "Approve",
    });
    if (yes) await run(() => keyring.approveDevice(d));
  }
}

async function onKeysChanged(userId) {
  const keyring = state.keyring;
  if (!keyring) return;
  keyring.forget(userId);
  if (userId === state.session?.user.id) {
    const wasApproved = keyring.approved;
    const status = await keyring.refresh().catch(() => null);
    if (!wasApproved && status === "ready") {
      // Approved from another device while the dialog is open.
      if ($("dialog").open && $("dialog-title").textContent === "Approve this browser") $("dialog-cancel").click();
      setStatus("This browser is approved for encryption");
    }
    if (status === "revoked") setupEncryption();
    else if (keyring.approved) approvePendingDevices();
  }
  shareKeysSoon();
}

async function onChannelKeysAdded(channelId) {
  if (voice.channel?.id === channelId && voice.mediaKeys) {
    await run(async () => {
      await state.keyring.load(channelId);
      await applyMediaKeys(channelId, voice.mediaKeys);
    });
  }
  if (state.channel?.id === channelId) reopenLocked();
  shareKeysSoon();
}

/**
 * Shares channel keys with new members and devices. Every approved device
 * does this; the server ignores keys someone else delivered first.
 */
function shareKeysSoon() {
  clearTimeout(shareKeysSoon.timer);
  shareKeysSoon.timer = setTimeout(async () => {
    const keyring = state.keyring;
    if (!keyring?.approved) return;
    const channels = [...state.channels.map((c) => c.id), ...state.dms.map((d) => d.id)];
    for (const id of channels) {
      await keyring.shareMissing(id).catch((e) => console.warn("sharing keys failed", id, e));
    }
  }, 1500 + Math.random() * 1500);
}

// ------------------------------------------------------------------ voice

const voice = {
  room: null,
  channel: null,
  micTrack: null,
  pttDown: false,
  vaOpen: false,
  meter: null, // { node, source, clone }
  gate: new Gate(-50, 500),
  detector: new MutedSpeechDetector(),
  speaking: new SpeakingTracker(), // by identity
  remoteMeters: new Map(), // identity -> { node, source }
  rows: new Map(), // identity -> participant list entry
  mediaKeys: null, // key provider when encrypting with channel keys
};

let audioContext = null;

/** Creates the audio context on a user gesture, as browsers require. */
function unlockAudio() {
  try {
    if (!audioContext) {
      audioContext = new AudioContext();
      applyOutputToContext(settings.load().outputDevice);
    }
    audioContext.resume();
  } catch {
    // no level meter then
  }
}
document.addEventListener("pointerdown", () => {
  unlockAudio();
  askNotificationPermission();
}, { once: true });

/** Remote audio routed through Web Audio (see applyVolume) plays on the context's device. */
function applyOutputToContext(id) {
  if (audioContext && "setSinkId" in audioContext) audioContext.setSinkId(id || "").catch(() => {});
}

function voiceMode() {
  return document.querySelector("input[name=mode]:checked").value;
}

function transmitting() {
  if (settings.load().selfMuted) return false;
  return voiceMode() === "pushToTalk" ? voice.pttDown : voice.vaOpen;
}

/**
 * Matches the microphone to the mute button, push-to-talk and voice
 * activation. Only the mute button mutes the track, which others see as
 * "muted"; push-to-talk and voice activation just switch the captured audio
 * off, which sends nearly nothing (Opus DTX) and shows nothing.
 */
async function applyTransmit() {
  const track = voice.micTrack;
  if (!track) return;
  const selfMuted = !!settings.load().selfMuted;
  if (selfMuted !== track.isMuted) {
    await (selfMuted ? track.mute() : track.unmute()).catch(() => {});
  }
  // Unmuting switches the audio on, so this comes after it.
  const on = transmitting();
  if (track.mediaStreamTrack) track.mediaStreamTrack.enabled = on;
  $("tx").textContent = on ? "transmitting" : "not transmitting";
  $("tx").classList.toggle("on", on);
}

/** One microphone level sample from the worklet. */
function onLevel(db) {
  const now = performance.now();
  voice.vaOpen = voice.gate.update(db, now);
  if (voiceMode() === "voiceActivation") applyTransmit();
  // Treat anything at the voice activation level as speech.
  const speaking = db >= voice.gate.thresholdDb;
  const serverMuted = !voice.room?.localParticipant.permissions?.canPublish;
  if (voice.detector.update(speaking, transmitting() && !serverMuted, now)) {
    sounds.play("talking-muted");
    $("muted-hint").hidden = false;
    clearTimeout(onLevel.hintTimer);
    onLevel.hintTimer = setTimeout(() => { $("muted-hint").hidden = true; }, 6000);
  }
  // The own dot shows what actually goes out.
  const out = transmitting() && !serverMuted && micPublished() ? db : -Infinity;
  const me = voice.room?.localParticipant.identity;
  if (me && voice.speaking.update(me, out, now)) updateSpeaking();
  drawLevel(db);
}

function drawLevel(db) {
  if (!$("voice-settings").open) return;
  const pct = (v) => `${Math.max(0, Math.min(100, ((v + 80) / 70) * 100))}%`;
  $("level-fill").style.width = pct(db);
  $("level-mark").style.left = pct(voice.gate.thresholdDb);
}

let workletLoaded = null;

/** Measures the microphone with a clone of its track, so muting does not silence the meter. */
async function startMeter(track) {
  stopMeter();
  if (!audioContext) return;
  try {
    workletLoaded ??= audioContext.audioWorklet.addModule("level-worklet.js");
    await workletLoaded;
    const clone = track.mediaStreamTrack.clone();
    clone.enabled = true;
    const source = audioContext.createMediaStreamSource(new MediaStream([clone]));
    const node = new AudioWorkletNode(audioContext, "level-meter");
    node.port.onmessage = (ev) => onLevel(ev.data);
    source.connect(node);
    voice.meter = { node, source, clone };
  } catch (e) {
    // Without a meter voice activation stays open.
    console.warn("microphone level meter unavailable", e);
    voice.vaOpen = true;
  }
}

function stopMeter() {
  if (!voice.meter) return;
  voice.meter.source.disconnect();
  voice.meter.node.port.onmessage = null;
  voice.meter.node.disconnect();
  voice.meter.clone.stop();
  voice.meter = null;
}

/** Measures what arrives from a remote participant, for their speaking dot. */
async function startRemoteMeter(participant, track) {
  const id = participant.identity;
  stopRemoteMeter(id);
  if (!audioContext) return;
  const meter = { node: null, source: null };
  voice.remoteMeters.set(id, meter);
  try {
    workletLoaded ??= audioContext.audioWorklet.addModule("level-worklet.js");
    await workletLoaded;
    if (voice.remoteMeters.get(id) !== meter) return;
    meter.source = audioContext.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
    meter.node = new AudioWorkletNode(audioContext, "level-meter");
    meter.node.port.onmessage = (ev) => {
      if (voice.speaking.update(id, ev.data, performance.now())) updateSpeaking();
    };
    meter.source.connect(meter.node);
  } catch (e) {
    console.warn("remote level meter unavailable", e);
  }
}

function stopRemoteMeter(id) {
  const meter = voice.remoteMeters.get(id);
  if (!meter) return;
  voice.remoteMeters.delete(id);
  meter.source?.disconnect();
  if (meter.node) {
    meter.node.port.onmessage = null;
    meter.node.disconnect();
  }
  if (voice.speaking.remove(id)) updateSpeaking();
}

/** Shared frame keys at a chosen index, so the previous epoch still decrypts. */
class MediaKeyProvider extends (LK?.ExternalE2EEKeyProvider || Object) {
  async setKeyAt(key, index) {
    this.onSetEncryptionKey(await LK.createKeyMaterialFromString(key), undefined, index);
  }
}

/** Hands the channel's media keys to the room's key provider, newest last. */
async function applyMediaKeys(channelId, keyProvider) {
  for (const [epoch, key] of state.keyring.known(channelId).slice(-16)) {
    // A string key goes through PBKDF2 like in the other LiveKit SDKs.
    await keyProvider.setKeyAt(toBase64(await mediaKey(key, channelId)), mediaKeyIndex(epoch));
  }
}

/**
 * Frame encryption options for a voice room, or undefined when it is off:
 * with the channel's keys, or with a test key everyone typed in.
 */
async function mediaEncryption(ch, saved) {
  const mode = saved.e2eeMode || (saved.e2eeTestKey ? "test" : "off");
  if (mode === "off" || (mode === "test" && !saved.e2eeTestKey)) return undefined;
  if (!LK.isE2EESupported()) throw new Error("this browser cannot encrypt voice end to end");
  const keyProvider = new MediaKeyProvider();
  if (mode === "test") {
    await keyProvider.setKey(saved.e2eeTestKey);
  } else {
    if (!state.keyring?.approved) throw new Error("approve this browser for encryption first (your profile)");
    await state.keyring.current(ch.id);
    await applyMediaKeys(ch.id, keyProvider);
  }
  // The SDK leaves the worker to us; the previous room is gone by now.
  e2eeWorker?.terminate();
  e2eeWorker = new Worker("vendor/livekit-client-2.22.4.e2ee.worker.js");
  return { keyProvider, worker: e2eeWorker, mode };
}
let e2eeWorker = null;

/**
 * Counts join attempts and leaves: a join that sees a newer number was
 * overtaken (a second click, a move, leaving) and stops without touching
 * the room of the newer attempt.
 */
let voiceGeneration = 0;
let joiningChannelId = null;

/** Joins a channel's voice; returns whether it worked. */
async function joinVoice(ch, { quiet = false, sound = "connected" } = {}) {
  unlockAudio();
  // A second click while the first join is still connecting changes nothing.
  if (joiningChannelId === ch.id) return false;
  const generation = ++voiceGeneration;
  const current = () => generation === voiceGeneration;
  joiningChannelId = ch.id;
  if (!quiet) setStatus(`Joining ${ch.name}…`);
  // Joining from another voice channel is a switch.
  if (sound === "connected" && voice.channel && voice.channel.id !== ch.id) sound = "channel-switched";
  let room = null;
  try {
    const token = await api("POST", `/channels/${ch.id}/voice-token`, {});
    if (!current()) return false;
    await dropRoom();
    const saved = settings.load();
    const encryption = await mediaEncryption(ch, saved);
    if (!current()) return false;
    voice.mediaKeys = encryption?.mode === "keys" ? encryption.keyProvider : null;
    room = new LK.Room({
      adaptiveStream: true,
      dynacast: true,
      audioCaptureDefaults: {
        echoCancellation: true, noiseSuppression: true, autoGainControl: true,
        deviceId: saved.inputDevice || undefined,
      },
      audioOutput: { deviceId: saved.outputDevice || undefined },
      encryption,
    });
    voice.room = room;
    voice.channel = ch;
    wireRoom(room);
    if (encryption) await room.setE2EEEnabled(true);
    await room.connect(token.url, token.token);
    if (!current() || voice.room !== room) return false;
    await publishMic();
  } catch (e) {
    // Overtaken by a newer join or a leave: its room is not ours to close.
    if (!current()) {
      if (room && voice.room !== room) room.disconnect().catch(() => {});
      return false;
    }
    console.warn("voice join failed", e);
    await dropRoom();
    if (!quiet) {
      setStatus(`Cannot join voice: ${e.message || e}`, true);
      sounds.play("error");
    }
    return false;
  } finally {
    if (current()) joiningChannelId = null;
  }
  cancelRejoin();
  setStatus(`Connected to voice in ${ch.name}`);
  voiceJoinedUi(ch);
  sounds.play(sound);
  settings.save({ lastVoice: { groupId: ch.group_id, channelId: ch.id } });
  renderParticipants();
  return true;
}

/** Publishes the microphone muted (PTT) or open, as the mode says. */
async function publishMic() {
  const room = voice.room;
  if (!room) return;
  try {
    voice.micTrack ??= await LK.createLocalAudioTrack({
      echoCancellation: true, noiseSuppression: true, autoGainControl: true,
      deviceId: settings.load().inputDevice || undefined,
    });
    await startMeter(voice.micTrack);
    if (settings.load().selfMuted) await voice.micTrack.mute();
    voice.micTrack.mediaStreamTrack.enabled = transmitting();
    await room.localParticipant.publishTrack(voice.micTrack, {
      source: LK.Track.Source.Microphone, dtx: true, red: true,
    });
    applyTransmit();
  } catch (e) {
    // A member muted by a moderator may not publish; they still listen.
    console.warn("microphone not published", e);
    if (e.name === "NotAllowedError") setStatus("Microphone access was denied by the browser.", true);
  }
}

function micPublished() {
  return !!voice.room?.localParticipant.getTrackPublication(LK.Track.Source.Microphone);
}

function wireRoom(room) {
  const E = LK.RoomEvent;
  room
    .on(E.TrackSubscribed, (track, pub, participant) => {
      applyPlayoutDelay(track);
      if (track.kind === "audio") {
        const audio = track.attach();
        $("audio-sink").append(audio);
        applyVolume(participant);
        startRemoteMeter(participant, track);
      } else if (pub.source === LK.Track.Source.ScreenShare) {
        showScreen(participant, track);
      } else if (pub.source === LK.Track.Source.Camera) {
        showCamera(participant, track);
      }
      renderParticipants();
    })
    .on(E.TrackUnsubscribed, (track, pub, participant) => {
      if (track.kind === "audio") stopRemoteMeter(participant.identity);
      for (const node of track.detach()) node.remove();
      document.querySelector(`.screen[data-sid="${track.sid}"]`)?.remove();
      removeCamera(pub.trackSid);
      renderParticipants();
    })
    .on(E.ParticipantConnected, renderParticipants)
    .on(E.ParticipantDisconnected, renderParticipants)
    .on(E.TrackMuted, renderParticipants)
    .on(E.TrackUnmuted, renderParticipants)
    .on(E.TrackPublished, renderParticipants)
    .on(E.TrackUnpublished, renderParticipants)
    .on(E.LocalTrackPublished, (pub) => {
      if (pub.source === LK.Track.Source.Camera && pub.track) showCamera(room.localParticipant, pub.track);
      renderParticipants();
    })
    .on(E.LocalTrackUnpublished, (pub) => {
      if (pub.source === LK.Track.Source.ScreenShare) shareStopped();
      if (pub.source === LK.Track.Source.Camera) {
        removeCamera(pub.trackSid);
        cameraStopped();
      }
      renderParticipants();
    })
    .on(E.ParticipantPermissionsChanged, (_prev, participant) => {
      if (!participant?.isLocal) return;
      // A moderator lifted the server mute: publish the microphone again.
      const p = participant.permissions;
      const allowed = p?.canPublish && (!p.canPublishSources?.length
        || p.canPublishSources.includes(LK.TrackSource?.MICROPHONE ?? 2));
      if (allowed && !micPublished()) publishMic();
      renderParticipants();
    })
    .on(E.AudioPlaybackStatusChanged, () => {
      $("audio-start").hidden = room.canPlaybackAudio;
    })
    .on(E.Reconnecting, () => {
      if (voice.channel) $("voice-status").textContent = `Voice: # ${voice.channel.name} (reconnecting…)`;
    })
    .on(E.EncryptionError, (error, participant) => {
      // Usually a different key: that person's audio and video stay silent.
      const who = participant ? participant.name || participant.identity : "voice";
      setStatus(`Cannot decrypt ${who}: ${error?.message || error}`, true);
    })
    .on(E.Reconnected, () => {
      if (voice.channel) $("voice-status").textContent = `Voice: # ${voice.channel.name}`;
    })
    .on(E.Disconnected, (reason) => {
      if (voice.room !== room) return;
      const ch = voice.channel;
      cleanupVoice();
      const R = LK.DisconnectReason;
      const final = [R.CLIENT_INITIATED, R.PARTICIPANT_REMOVED, R.ROOM_DELETED, R.DUPLICATE_IDENTITY].includes(reason);
      if (!final && ch) {
        sounds.play("connection-lost");
        scheduleRejoin(ch, 0);
      } else {
        // Removed by a moderator, room deleted, ...: do not come back by itself.
        // (A move is followed by voice_moved, which joins the new channel.)
        if (reason !== R.CLIENT_INITIATED) {
          settings.save({ lastVoice: null });
          setStatus("Voice disconnected", true);
          playRemovedUnlessMoved();
        }
      }
    });
}

/** A role was given to or taken from us. */
function playRoleChange(e) {
  if (e.data?.user_id !== state.session?.user.id || typeof e.data.assigned !== "boolean") return;
  const kind = e.data.admin ? "admin" : "role";
  sounds.play(`${kind}-${e.data.assigned ? "granted" : "revoked"}`);
}

// Own microphone and incoming sound, kept across reloads.
function showSelfMute() {
  const { selfMuted = false, deafened = false } = settings.load();
  $("mic-mute").textContent = selfMuted ? "Mic off" : "Mic on";
  $("mic-mute").classList.toggle("on", selfMuted);
  $("deafen").textContent = deafened ? "Sound off" : "Sound on";
  $("deafen").classList.toggle("on", deafened);
}

$("mic-mute").addEventListener("click", () => {
  const muted = !settings.load().selfMuted;
  settings.save({ selfMuted: muted });
  applyTransmit();
  showSelfMute();
  sounds.play(muted ? "mic-muted" : "mic-unmuted");
});

$("deafen").addEventListener("click", () => {
  const deafened = !settings.load().deafened;
  settings.save({ deafened });
  for (const p of voice.room?.remoteParticipants.values() || []) applyVolume(p);
  showSelfMute();
  sounds.play(deafened ? "sound-muted" : "sound-unmuted");
});

/** Someone else's voice event in the channel we are talking in. */
function inMyVoiceChannel(e) {
  return e.channel_id === voice.channel?.id && e.data.user_id !== state.session?.user.id;
}

/**
 * A move also disconnects us first; voice_moved may arrive just before or
 * just after. Only a removal that is not followed by a move gets its sound.
 */
let movedAt = 0;
function playRemovedUnlessMoved() {
  const at = Date.now();
  if (at - movedAt < 1500) return;
  setTimeout(() => {
    if (movedAt < at) sounds.play("removed");
  }, 1000);
}

$("audio-start").addEventListener("click", async () => {
  await voice.room?.startAudio();
  // startAudio unmutes every element, also those whose audio goes through Web Audio.
  for (const p of voice.room?.remoteParticipants.values() || []) applyVolume(p);
  $("audio-start").hidden = !!voice.room?.canPlaybackAudio;
});

function voiceJoinedUi(ch) {
  $("voice-status").textContent = `Voice: # ${ch.name}`;
  $("voice-status").classList.remove("muted");
  $("voice-leave").hidden = false;
  $("share-start").hidden = !can(ch.permissions, "SHARE_SCREEN") || !navigator.mediaDevices?.getDisplayMedia;
  $("share-stop").hidden = true;
  $("share-info").hidden = true;
  cameraStopped();
  $("tx").hidden = false;
  applyTransmit();
}

/** Resets everything voice related after leaving or losing the room. */
function cleanupVoice() {
  stopMeter();
  for (const id of [...voice.remoteMeters.keys()]) stopRemoteMeter(id);
  voice.rows.clear();
  voice.micTrack?.stop();
  voice.micTrack = null;
  voice.room = null;
  voice.channel = null;
  voice.mediaKeys = null;
  voice.speaking.clear();
  $("voice-status").textContent = "Not in voice";
  $("voice-status").classList.add("muted");
  for (const id of ["voice-leave", "share-start", "share-stop", "cam-start", "cam-stop", "share-info", "tx", "muted-hint", "audio-start"]) $(id).hidden = true;
  $("participants").replaceChildren();
  $("audio-sink").replaceChildren();
  $("stage").replaceChildren();
  $("cameras").replaceChildren();
  updateSpeaking();
}

async function leaveVoice({ keepRejoin = false } = {}) {
  if (!keepRejoin) cancelRejoin();
  // Stops a join that is still connecting.
  voiceGeneration++;
  joiningChannelId = null;
  await dropRoom();
}

/** Closes the current room, if any. */
async function dropRoom() {
  const room = voice.room;
  if (!room) return;
  cleanupVoice();
  await room.disconnect().catch(() => {});
}

$("voice-leave").addEventListener("click", async () => {
  settings.save({ lastVoice: null });
  const wasIn = !!voice.room;
  await leaveVoice();
  if (wasIn) sounds.play("disconnected");
});

/** After loading: back into the voice channel the page was closed in. */
async function rejoinLastVoice() {
  const last = settings.load().lastVoice;
  if (!last || voice.room) return;
  let channels = state.group?.id === last.groupId ? state.channels : null;
  if (!channels) {
    const list = await api("GET", `/groups/${last.groupId}/channels`).catch(() => null);
    channels = list?.channels || [];
  }
  const ch = channels.find((c) => c.id === last.channelId);
  if (!ch || !can(ch.permissions, "CONNECT")) {
    settings.save({ lastVoice: null });
    return;
  }
  // Browsers block audio until the user interacts with the page.
  const ok = await ask({ title: "Rejoin voice?", text: `You were in # ${ch.name}.`, ok: "Rejoin" });
  if (ok) await joinVoice(ch);
  else settings.save({ lastVoice: null });
}

/** Retries joining after the connection was lost, with growing pauses. */
let rejoinTimer = null;
const REJOIN_DELAYS = [2, 5, 10, 20, 30, 30, 30, 30, 30, 30];
function scheduleRejoin(ch, attempt) {
  clearTimeout(rejoinTimer);
  if (attempt >= REJOIN_DELAYS.length) {
    setStatus(`Could not reconnect to ${ch.name}`, true);
    sounds.play("error");
    return;
  }
  const delay = REJOIN_DELAYS[attempt];
  setStatus(`Voice connection lost, reconnecting in ${delay} s…`, true);
  rejoinTimer = setTimeout(async () => {
    if (voice.room) return;
    if (!(await joinVoice(ch, { quiet: true, sound: "reconnected" }))) scheduleRejoin(ch, attempt + 1);
  }, delay * 1000);
}

function cancelRejoin() {
  clearTimeout(rejoinTimer);
  rejoinTimer = null;
}

// ------------------------------------------------------- participant list

function localMutes() {
  return new Set(settings.load().localMutes || []);
}

function volumes() {
  return settings.load().volumes || {};
}

function compressors() {
  return settings.load().compressors || {};
}

/**
 * Applies the local mute, volume and compressor of a remote participant.
 * Volume above 100 % and the compressor need Web Audio; everyone else stays
 * on the plain audio element, which keeps the browser's echo cancellation
 * and output selection as they are.
 */
function applyVolume(participant) {
  if (participant.isLocal) return;
  const id = participant.identity;
  const volume = volumes()[id] ?? 1;
  const preset = COMPRESSORS[compressors()[id]] || null;
  const webAudio = !!audioContext && (volume > 1 || !!preset);
  const track = participant.getTrackPublication(LK.Track.Source.Microphone)?.audioTrack;
  if (track) {
    const route = webAudio ? compressors()[id] || "plain" : "element";
    if (track.tinlinkRoute !== route) {
      track.tinlinkRoute = route;
      if (webAudio) {
        track.setWebAudioPlugins(preset ? [createCompressor(preset)] : []);
        track.setAudioContext(audioContext);
      } else {
        track.setAudioContext(undefined);
      }
    }
    for (const node of track.attachedElements) node.muted = webAudio;
  }
  const muted = localMutes().has(id) || !!settings.load().deafened;
  participant.setVolume(muted ? 0 : webAudio ? volume : Math.min(volume, 1));
}

function createCompressor(preset) {
  const node = audioContext.createDynamicsCompressor();
  for (const [key, value] of Object.entries(preset)) node[key].value = value;
  return node;
}

/**
 * Updates the participant list in place: rows are kept per person, so a
 * volume slider being dragged is not replaced when someone starts talking.
 */
function renderParticipants() {
  const room = voice.room;
  const list = $("participants");
  if (!room) {
    list.replaceChildren();
    voice.rows.clear();
    return;
  }
  const people = [room.localParticipant, ...room.remoteParticipants.values()];
  const present = new Set(people.map((p) => p.identity));
  for (const [id, li] of voice.rows) {
    if (!present.has(id)) {
      li.remove();
      voice.rows.delete(id);
    }
  }
  const mutes = localMutes();
  people.forEach((p, index) => {
    let li = voice.rows.get(p.identity);
    if (!li) {
      li = el("li", { dataset: { identity: p.identity } },
        el("div", { class: "who" }),
        p.isLocal ? null : listenControls(p),
        el("div", { class: "stats" }));
      voice.rows.set(p.identity, li);
    }
    if (list.children[index] !== li) list.insertBefore(li, list.children[index] || null);

    const mic = p.getTrackPublication(LK.Track.Source.Microphone);
    const screen = p.getTrackPublication(LK.Track.Source.ScreenShare);
    const camera = p.getTrackPublication(LK.Track.Source.Camera);
    const micMuted = !mic || mic.isMuted;
    const name = p.name || p.identity;
    const actions = p.isLocal ? null : el("span", { class: "actions" },
      screen && !document.querySelector(`.screen[data-identity="${CSS.escape(p.identity)}"]`)
        ? el("button", { type: "button", class: "small", textContent: "Watch", onclick: () => watchScreen(p) })
        : null,
      el("button", {
        type: "button", class: `small${mutes.has(p.identity) ? " on" : ""}`,
        textContent: mutes.has(p.identity) ? "Unmute" : "Mute",
        title: "Mute or unmute for you only",
        onclick: () => toggleLocalMute(p),
      }));
    li.querySelector(".who").replaceWith(el("div", { class: "who" },
      el("span", { class: `dot${voice.speaking.speaking.has(p.identity) ? " speaking" : ""}` }),
      el("span", { class: "ellipsis", title: p.identity, textContent: p.isLocal ? `${name} (you)` : name }),
      micMuted ? el("span", { class: "badge", textContent: "muted" }) : null,
      screen ? el("span", { class: "badge", textContent: "screen" }) : null,
      camera ? el("span", { class: "badge", textContent: "cam" }) : null,
      actions));
    li.querySelector(".stats").textContent =
      p.connectionQuality && p.connectionQuality !== "unknown" ? `connection ${p.connectionQuality}` : "";
  });
}

/** The second line of a remote participant: volume and compressor, for you only. */
function listenControls(p) {
  const id = p.identity;
  const pct = el("span", { class: "pct" });
  const showPct = (v) => { pct.textContent = `${Math.round(v * 100)} %`; };
  const volume = volumes()[id] ?? 1;
  showPct(volume);
  const compressor = el("select", {
    class: "compressor", title: "Compressor: evens out loud and quiet speech (for you only)",
    onchange: (ev) => {
      const next = { ...compressors() };
      if (ev.target.value) next[id] = ev.target.value;
      else delete next[id];
      settings.save({ compressors: next });
      applyVolume(p);
    },
  },
  el("option", { value: "", textContent: "off" }),
  el("option", { value: "light", textContent: "light" }),
  el("option", { value: "strong", textContent: "strong" }));
  compressor.value = compressors()[id] || "";
  return el("div", { class: "listen" },
    el("input", {
      type: "range", class: "volume", min: "0", max: "2", step: "0.05",
      value: String(volume), title: "Volume (for you only), up to 200 %",
      oninput: (ev) => {
        showPct(Number(ev.target.value));
        setVolume(p, Number(ev.target.value));
      },
      ondblclick: (ev) => {
        ev.target.value = "1";
        showPct(1);
        setVolume(p, 1);
      },
    }),
    pct,
    el("label", { title: compressor.title }, "Comp.", compressor));
}

function toggleLocalMute(p) {
  const mutes = localMutes();
  if (mutes.has(p.identity)) mutes.delete(p.identity);
  else mutes.add(p.identity);
  settings.save({ localMutes: [...mutes] });
  applyVolume(p);
  renderParticipants();
}

function setVolume(p, value) {
  settings.save({ volumes: { ...volumes(), [p.identity]: value } });
  applyVolume(p);
}

/** Lights up speakers in the participant list and the channel tree (identities are "name@domain"). */
function updateSpeaking() {
  const ids = voice.speaking.speaking;
  for (const [id, li] of voice.rows) {
    li.querySelector(".dot")?.classList.toggle("speaking", ids.has(id));
  }
  const speaking = new Set([...ids].map((id) => id.split("@")[0]));
  for (const li of document.querySelectorAll(".voice-users li")) {
    li.querySelector(".dot").classList.toggle("speaking", speaking.has(li.dataset.user));
  }
  for (const tile of document.querySelectorAll(".camera")) {
    tile.classList.toggle("speaking", ids.has(tile.dataset.identity));
  }
}

// -------------------------------------------------------------- screens

/**
 * Low-latency playback: asks the browser to keep its receive buffer as small
 * as possible (0 ms target) instead of its own adaptive default.
 */
function applyPlayoutDelay(track) {
  const receiver = track?.receiver;
  if (!receiver) return;
  const low = $("low-latency").checked;
  if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = low ? 0 : null;
  else if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = low ? 0 : null;
}

function showScreen(participant, track) {
  const video = track.attach();
  video.muted = true;
  video.playsInline = true;
  liveVideo(video);
  const name = `${participant.name || participant.identity} - screen`;
  const tile = el("div", { class: "screen", dataset: { sid: track.sid, identity: participant.identity } },
    video,
    el("span", { class: "label", textContent: name }),
    el("div", { class: "screen-actions" },
      el("button", {
        type: "button", class: "small", textContent: "Pop out", title: "Show in a separate window",
        onclick: () => popOutScreen(tile, track, video, name),
      }),
      el("button", {
        type: "button", class: "small", textContent: "Close", title: "Close (reopen with Watch)",
        onclick: () => {
          tile.popout?.close();
          track.detach(video);
          tile.remove();
          renderParticipants();
        },
      })),
    el("div", { class: "popped-note" },
      el("span", { textContent: `${name} is shown in a separate window.` }),
      el("button", { type: "button", class: "small", textContent: "Bring back", onclick: () => tile.popout?.close() })));
  $("stage").append(tile);
  enableZoom(tile, video);
}

/**
 * Zoom and pan for a screen share, so small text on a large screen gets
 * readable: the mouse wheel zooms around the pointer, dragging moves the
 * zoomed picture, "1:1" shows one screen pixel per pixel, "Fit" resets.
 * Works in the main window and in a pop-out window (the container's own
 * document).
 */
function enableZoom(container, video) {
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  let view = { zoom: 1, x: 0, y: 0 };
  const size = () => ({ width: video.clientWidth, height: video.clientHeight });
  const button = (text, title, onclick) => {
    const b = doc.createElement("button");
    Object.assign(b, { type: "button", className: "small", textContent: text, title });
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      onclick();
    });
    return b;
  };
  const level = doc.createElement("span");
  const bar = doc.createElement("div");
  bar.className = "zoom-bar";
  bar.append(level, button("1:1", "One screen pixel per pixel", oneToOne), button("Fit", "Show the whole screen", () => apply({ zoom: 1, x: 0, y: 0 })));
  container.append(bar);
  video.style.transformOrigin = "0 0";

  function apply(next) {
    view = clampView(next, size());
    video.style.transform = view.zoom === 1 ? "" : `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
    video.style.cursor = view.zoom > 1 ? "grab" : "";
    level.textContent = `${Math.round(view.zoom * 100)}%`;
    container.classList.toggle("zoomed", view.zoom > 1);
  }

  /** The zoom at which one video pixel covers one device pixel, around the centre. */
  function oneToOne() {
    const { width, height } = size();
    if (!video.videoWidth || !width) return;
    const fit = Math.min(width / video.videoWidth, height / video.videoHeight);
    const zoom = 1 / (fit * (win.devicePixelRatio || 1));
    apply(zoomAt({ zoom: 1, x: 0, y: 0 }, { x: width / 2, y: height / 2 }, zoom, size()));
  }

  video.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const rect = video.getBoundingClientRect();
    // getBoundingClientRect includes the transform; the point in the unzoomed element is wanted.
    const point = { x: ev.clientX - rect.left + view.x, y: ev.clientY - rect.top + view.y };
    apply(zoomAt(view, point, Math.exp(-ev.deltaY * 0.0015), size()));
  }, { passive: false });

  let drag = null;
  video.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || view.zoom === 1) return;
    ev.preventDefault();
    video.setPointerCapture(ev.pointerId);
    drag = { x: ev.clientX - view.x, y: ev.clientY - view.y };
    video.style.cursor = "grabbing";
  });
  video.addEventListener("pointermove", (ev) => {
    if (drag) apply({ ...view, x: ev.clientX - drag.x, y: ev.clientY - drag.y });
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    video.style.cursor = view.zoom > 1 ? "grab" : "";
  };
  video.addEventListener("pointerup", end);
  video.addEventListener("pointercancel", end);
  new win.ResizeObserver(() => apply(view)).observe(video);
  apply(view);
}

/**
 * Shows a screen share in its own browser window (e.g. on a second
 * monitor). The window plays the same stream; the tile shrinks to a note
 * until the window closes, and the window closes when the share ends.
 */
function popOutScreen(tile, track, video, name) {
  if (tile.popout && !tile.popout.closed) {
    tile.popout.focus();
    return;
  }
  const ratio = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;
  const width = Math.min(1280, screen.availWidth - 40);
  const win = window.open("", `screen-${tile.dataset.sid}`,
    `popup,width=${width},height=${Math.round(width / ratio)}`);
  if (!win) {
    setStatus("The browser blocked the window; allow pop-ups for this site.", true);
    return;
  }
  const doc = win.document;
  doc.title = `${name} - Tinlink`;
  Object.assign(doc.body.style, { margin: "0", background: "#000", overflow: "hidden" });
  // The window gets no stylesheet; the few styles it needs are set here.
  const css = doc.createElement("style");
  css.textContent = ".zoom-bar{position:fixed;right:8px;top:8px;display:flex;gap:4px;align-items:center;"
    + "padding:2px 6px;border-radius:4px;background:rgb(0 0 0 / 60%);color:#fff;font:12px system-ui,sans-serif;"
    + "opacity:0;transition:opacity .2s}body:hover .zoom-bar{opacity:1}"
    + ".zoom-bar button{font:inherit;padding:1px 6px;cursor:pointer}";
  doc.head.append(css);
  const big = doc.createElement("video");
  Object.assign(big.style, { width: "100vw", height: "100vh", objectFit: "contain", display: "block" });
  big.muted = true;
  big.autoplay = true;
  big.playsInline = true;
  big.srcObject = video.srcObject;
  big.title = "Double-click for fullscreen";
  big.addEventListener("dblclick", () => {
    if (doc.fullscreenElement) doc.exitFullscreen();
    else big.requestFullscreen().catch(() => {});
  });
  // Clicks must not pause a live stream.
  big.addEventListener("pause", () => big.play().catch(() => {}));
  doc.body.replaceChildren(big);
  big.play().catch(() => {});
  enableZoom(doc.body, big);
  // With adaptive streaming LiveKit pauses a video nobody sees; it cannot
  // watch elements in another window, so report this one as always shown
  // (like picture-in-picture, which also counts while the tab is hidden).
  const info = {
    element: big,
    visible: true,
    pictureInPicture: true,
    visibilityChangedAt: Date.now(),
    width: () => big.clientWidth,
    height: () => big.clientHeight,
    observe() {
      win.addEventListener("resize", onResize);
    },
    stopObserving() {
      win.removeEventListener("resize", onResize);
    },
  };
  const onResize = () => info.handleResize?.();
  track.observeElementInfo?.(info);
  tile.popout = win;
  tile.classList.add("popped");
  video.pause();
  const restore = () => {
    track.stopObservingElementInfo?.(info);
    clearInterval(watch);
    tile.popout = null;
    tile.classList.remove("popped");
    if (tile.isConnected) video.play().catch(() => {});
  };
  // The window has no script of its own; watch it from here.
  const watch = setInterval(() => {
    if (win.closed) restore();
    else if (!tile.isConnected) {
      win.close();
      restore();
    }
  }, 500);
  window.addEventListener("pagehide", () => win.close(), { once: true });
}

/**
 * A live video: a double click toggles fullscreen and clicks never pause it.
 * Fullscreen goes to the tile, not the video, so the browser shows no player
 * controls, where a click would pause the stream.
 */
function liveVideo(video) {
  video.title = "Double-click for fullscreen";
  video.controls = false;
  video.addEventListener("dblclick", () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else (video.parentElement || video).requestFullscreen().catch(() => {});
  });
  video.addEventListener("pause", () => {
    // A popped-out screen plays in its own window instead.
    if (video.isConnected && !video.closest(".popped")) video.play().catch(() => {});
  });
}

function watchScreen(p) {
  const pub = p.getTrackPublication(LK.Track.Source.ScreenShare);
  if (pub?.track) showScreen(p, pub.track);
  renderParticipants();
}

$("share-start").addEventListener("click", async () => {
  const room = voice.room;
  if (!room) return;
  $("share-start").disabled = true;
  const height = Number($("share-resolution").value);
  const fps = Number($("share-fps").value);
  const size = shareSize(height);
  const hint = $("share-hint").value;
  const degradation = $("share-degradation").value;
  // Firefox encodes H.264 with the slow OpenH264 software encoder and drops
  // the resolution under load; its VP8 encoder keeps native shares sharp.
  // Firefox also ignores the content hint when choosing what to give up, so
  // "auto" names the preference explicitly there.
  const firefox = /Firefox\//.test(navigator.userAgent);
  const effectiveHint = hint === "auto" ? (fps > 30 ? "motion" : "detail") : hint;
  const preference = degradation !== "auto" ? degradation
    : firefox ? (effectiveHint === "motion" ? "maintain-framerate" : "maintain-resolution") : null;
  try {
    const share = (audio) => room.localParticipant.setScreenShareEnabled(true, {
      audio,
      contentHint: effectiveHint,
      resolution: size ? { width: size[0], height: size[1], frameRate: fps } : { frameRate: fps },
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
    }, {
      videoCodec: firefox ? "vp8" : "h264",
      // One full-resolution layer: text stays sharp for every viewer.
      simulcast: false,
      screenShareEncoding: { maxBitrate: shareBitrate(height, fps), maxFramerate: fps },
      ...(preference ? { degradationPreference: preference } : {}),
    });
    let pub;
    let noSound = false;
    try {
      pub = await share(true);
    } catch (e) {
      // Windows sometimes cannot capture the system sound ("Could not start
      // audio source", e.g. with some Bluetooth or virtual output devices):
      // share the picture alone instead of nothing.
      if (e.name !== "NotReadableError" && !/audio source/i.test(e.message || "")) throw e;
      console.warn("screen share with sound failed, retrying without", e);
      await room.localParticipant.setScreenShareEnabled(false).catch(() => {});
      noSound = true;
      pub = await share(false);
    }
    const media = pub?.track?.mediaStreamTrack;
    if (!media) return; // picker cancelled
    // Browsers treat the capture size as a hint; enforce the limits.
    const limits = { frameRate: { max: fps } };
    if (size) Object.assign(limits, { width: { max: size[0] }, height: { max: size[1] } });
    await media.applyConstraints(limits).catch(() => {});
    const s = media.getSettings();
    $("share-info").textContent = `Sharing ${s.width}×${s.height} @ up to ${fps} fps`
      + (noSound ? " (without sound: the browser could not capture it)" : "");
    $("share-info").hidden = false;
    $("share-start").hidden = true;
    $("share-stop").hidden = false;
  } catch (e) {
    if (e.name !== "NotAllowedError") setStatus(`Cannot share the screen: ${e.message || e}`, true);
  } finally {
    $("share-start").disabled = false;
  }
});

$("share-stop").addEventListener("click", async () => {
  await run(() => voice.room?.localParticipant.setScreenShareEnabled(false));
  shareStopped();
});

function shareStopped() {
  if (!voice.room) return;
  $("share-start").hidden = !can(voice.channel?.permissions, "SHARE_SCREEN");
  $("share-stop").hidden = true;
  $("share-info").hidden = true;
}

// -------------------------------------------------------------- cameras

/** Adds a grid tile for a camera track, local (mirrored preview) or remote. */
function showCamera(participant, track) {
  if (!track.sid || document.querySelector(`.camera[data-sid="${CSS.escape(track.sid)}"]`)) return;
  const video = track.attach();
  video.muted = true;
  video.playsInline = true;
  liveVideo(video);
  const name = participant.name || participant.identity;
  const tile = el("div", {
    class: `camera${participant.isLocal ? " local" : ""}${voice.speaking.speaking.has(participant.identity) ? " speaking" : ""}`,
    dataset: { sid: track.sid, identity: participant.identity },
  },
  video,
  el("span", { class: "label", textContent: participant.isLocal ? `${name} (you)` : name }));
  // Own camera first, the others in join order.
  if (participant.isLocal) $("cameras").prepend(tile);
  else $("cameras").append(tile);
  layoutCameras();
}

function removeCamera(sid) {
  if (!sid) return;
  const tile = document.querySelector(`.camera[data-sid="${CSS.escape(sid)}"]`);
  if (!tile) return;
  tile.querySelector("video")?.remove();
  tile.remove();
  layoutCameras();
}

function layoutCameras() {
  const { cols, rows } = cameraGrid($("cameras").children.length);
  $("cameras").style.setProperty("--cols", cols);
  $("cameras").style.setProperty("--rows", rows);
}

function cameraAllowed() {
  return !!voice.room && can(voice.channel?.permissions, "SHARE_SCREEN") && !!navigator.mediaDevices?.getUserMedia;
}

function cameraOn() {
  return !!voice.room?.localParticipant.getTrackPublication(LK.Track.Source.Camera);
}

function cameraStopped() {
  $("cam-start").hidden = !cameraAllowed() || cameraOn();
  $("cam-stop").hidden = !cameraOn();
}

$("cam-start").addEventListener("click", async () => {
  const room = voice.room;
  if (!room || cameraOn()) return;
  $("cam-start").disabled = true;
  const [width, height] = cameraSize(Number($("camera-quality").value));
  let track = null;
  try {
    track = await LK.createLocalVideoTrack({
      deviceId: settings.load().cameraDevice || undefined,
      resolution: { width, height, frameRate: 30 },
    });
    if (voice.room !== room) throw new Error("left the channel");
    // Simulcast: small grid tiles receive a lower layer than fullscreen viewers.
    await room.localParticipant.publishTrack(track, {
      source: LK.Track.Source.Camera, simulcast: true, videoCodec: "vp8",
    });
  } catch (e) {
    track?.stop();
    if (e.name === "NotAllowedError") setStatus("Camera access was denied by the browser.", true);
    else setStatus(`Cannot start the camera: ${e.message || e}`, true);
  } finally {
    $("cam-start").disabled = false;
    cameraStopped();
  }
});

$("cam-stop").addEventListener("click", async () => {
  const pub = voice.room?.localParticipant.getTrackPublication(LK.Track.Source.Camera);
  // Unpublishing also stops the capture, so the camera light goes off.
  if (pub?.track) await run(() => voice.room.localParticipant.unpublishTrack(pub.track));
  cameraStopped();
});

// --------------------------------------------------------- voice settings

for (const radio of document.querySelectorAll("input[name=mode]")) {
  radio.addEventListener("change", () => {
    settings.save({ mode: radio.value });
    applyTransmit();
  });
}

$("va-threshold").addEventListener("input", () => {
  voice.gate.thresholdDb = Number($("va-threshold").value);
  settings.save({ vaThreshold: voice.gate.thresholdDb });
});

// Push-to-talk: only while the page has the focus (browsers have no global hotkeys).
let recordingKey = false;

function pttKey() {
  return $("ptt-key").value;
}

function typingInField(ev) {
  const t = ev.target;
  return t instanceof HTMLElement && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable);
}

function onPttInput(ev, down) {
  const name = inputName(ev);
  if (!name) return;
  if (recordingKey && down) {
    ev.preventDefault();
    recordingKey = false;
    $("ptt-key").value = name;
    $("ptt-record").textContent = "Record";
    settings.save({ pttKey: name });
    setStatus(`Push-to-talk key: ${name}`);
    return;
  }
  if (name !== pttKey()) return;
  // Letters and the like keep working for typing.
  if (ev.type.startsWith("key") && name.length > 3 && !name.startsWith("F") && typingInField(ev)) return;
  if (ev.type.startsWith("key") && name.startsWith("Key") && typingInField(ev)) return;
  if (ev.repeat) return;
  if (voice.pttDown !== down) {
    voice.pttDown = down;
    applyTransmit();
  }
  if (!name.startsWith("Key")) ev.preventDefault();
}

window.addEventListener("keydown", (ev) => onPttInput(ev, true));
window.addEventListener("keyup", (ev) => onPttInput(ev, false));
window.addEventListener("mousedown", (ev) => onPttInput(ev, true));
window.addEventListener("mouseup", (ev) => onPttInput(ev, false));
window.addEventListener("blur", () => {
  if (voice.pttDown) {
    voice.pttDown = false;
    applyTransmit();
  }
});

$("ptt-record").addEventListener("click", (ev) => {
  ev.stopPropagation();
  // Wait for the click to finish, so it is not recorded as Mouse1.
  setTimeout(() => {
    recordingKey = true;
    $("ptt-record").textContent = "Press a key…";
  }, 0);
});

async function loadAudioDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const devices = await navigator.mediaDevices.enumerateDevices();
  const saved = settings.load();
  const selects = [["audioinput", $("input-device"), "inputDevice"], ["audiooutput", $("output-device"), "outputDevice"], ["videoinput", $("camera-device"), "cameraDevice"]];
  for (const [kind, select, key] of selects) {
    const list = devices.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== "default");
    select.replaceChildren(
      el("option", { value: "", textContent: "System default" }),
      ...list.map((d, i) => el("option", { value: d.deviceId, textContent: d.label || `Device ${i + 1}` })),
    );
    if (list.some((d) => d.deviceId === saved[key])) select.value = saved[key];
  }
  // Selecting an output needs setSinkId, which not every browser has.
  $("output-device").disabled = !("setSinkId" in HTMLMediaElement.prototype);
}

$("input-device").addEventListener("change", async () => {
  const id = $("input-device").value;
  settings.save({ inputDevice: id });
  const track = voice.micTrack;
  if (!track) return;
  await run(async () => {
    await track.restartTrack({ deviceId: id || undefined });
    await startMeter(track);
    await applyTransmit();
  });
});

$("output-device").addEventListener("change", async () => {
  const id = $("output-device").value;
  settings.save({ outputDevice: id });
  applyOutputToContext(id);
  sounds.setSink(id);
  await run(() => voice.room?.switchActiveDevice("audiooutput", id || "default"));
});

$("camera-device").addEventListener("change", async () => {
  const id = $("camera-device").value;
  settings.save({ cameraDevice: id });
  const pub = voice.room?.localParticipant.getTrackPublication(LK.Track.Source.Camera);
  if (pub?.track) await run(() => pub.track.restartTrack({ deviceId: id || undefined }));
});

// Device labels are only visible after the first microphone permission.
navigator.mediaDevices?.addEventListener?.("devicechange", loadAudioDevices);
$("voice-settings").addEventListener("toggle", loadAudioDevices);
$("video-settings").addEventListener("toggle", loadAudioDevices);

window.addEventListener("beforeunload", () => {
  voice.room?.disconnect();
});

// ------------------------------------------------------------------- init

async function init() {
  const saved = settings.load();
  $("server-name").textContent = location.host;
  if (saved.pttKey) $("ptt-key").value = saved.pttKey;
  document.querySelector(`input[name=mode][value=${saved.mode === "pushToTalk" ? "pushToTalk" : "voiceActivation"}]`).checked = true;
  if (saved.vaThreshold != null) {
    $("va-threshold").value = String(saved.vaThreshold);
    voice.gate.thresholdDb = saved.vaThreshold;
  }
  if (saved.shareResolution) $("share-resolution").value = saved.shareResolution;
  if (saved.shareFps) $("share-fps").value = saved.shareFps;
  if (saved.cameraQuality) $("camera-quality").value = saved.cameraQuality;
  sounds.setSink(saved.outputDevice);
  $("sound-settings").append(sounds.renderSettings(el));
  $("send-key").replaceChildren(...SEND_KEYS.map(([value, label]) => el("option", { value, textContent: label })));
  $("send-key").value = saved.sendKey || SEND_KEYS[0][0];
  applySendKey(saved.sendKey);
  $("link-previews").checked = !!saved.linkPreviews;
  $("link-previews").addEventListener("change", () => {
    settings.save({ linkPreviews: $("link-previews").checked });
    for (const m of state.messages) replaceMessage(m);
  });
  $("send-key").addEventListener("change", () => {
    settings.save({ sendKey: $("send-key").value });
    applySendKey($("send-key").value);
  });
  showSelfMute();
  $("camera-quality").addEventListener("change", () => settings.save({ cameraQuality: $("camera-quality").value }));
  $("share-resolution").addEventListener("change", () => settings.save({ shareResolution: $("share-resolution").value }));
  $("share-fps").addEventListener("change", () => settings.save({ shareFps: $("share-fps").value }));
  if (saved.shareHint) $("share-hint").value = saved.shareHint;
  if (saved.shareDegradation) $("share-degradation").value = saved.shareDegradation;
  $("low-latency").checked = !!saved.lowLatency;
  $("e2ee-mode").value = saved.e2eeMode || (saved.e2eeTestKey ? "test" : "off");
  $("e2ee-test-key").value = saved.e2eeTestKey || "";
  $("e2ee-test-key-row").hidden = $("e2ee-mode").value !== "test";
  $("e2ee-mode").addEventListener("change", () => {
    settings.save({ e2eeMode: $("e2ee-mode").value });
    $("e2ee-test-key-row").hidden = $("e2ee-mode").value !== "test";
  });
  $("e2ee-test-key").addEventListener("change", () => settings.save({ e2eeTestKey: $("e2ee-test-key").value.trim() }));
  $("share-hint").addEventListener("change", () => settings.save({ shareHint: $("share-hint").value }));
  $("share-degradation").addEventListener("change", () => settings.save({ shareDegradation: $("share-degradation").value }));
  $("low-latency").addEventListener("change", () => {
    settings.save({ lowLatency: $("low-latency").checked });
    for (const p of voice.room?.remoteParticipants.values() || []) {
      for (const pub of p.trackPublications.values()) applyPlayoutDelay(pub.track);
    }
  });
  api("GET", "/info").then((info) => {
    if (info?.source_url) $("source-link").href = info.source_url;
  }).catch(() => {});

  if (!LK) {
    setStatus("The voice library could not be loaded.", true);
  }
  const session = store.get("tinlink.session");
  if (!session?.token) {
    showLogin();
    return;
  }
  state.session = session;
  try {
    state.session.user = await api("GET", "/users/me");
    store.set("tinlink.session", state.session);
    await showMain();
  } catch (e) {
    if (e.status !== 401) showLogin(e.message);
  }
}

init();
