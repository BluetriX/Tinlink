// Pure helpers of the web client, kept free of DOM and LiveKit so they can be
// tested with `node --test apps/web/tests/*.test.js`.

/** Permission sets arrive as "VIEW_CHANNEL | SEND_MESSAGES". */
export function can(perms, flag) {
  if (!perms) return false;
  const set = perms.split("|").map((p) => p.trim());
  return set.includes(flag) || set.includes("ADMINISTRATOR");
}

/**
 * Whether a channel has messages newer than the read marker. Message ids are
 * UUIDv7 strings, which sort by creation time.
 */
export function isUnread(ch) {
  return !!ch.last_message_id && (!ch.last_read_id || ch.last_message_id > ch.last_read_id);
}

/**
 * The partial `@name` being typed before the caret, or null. Returns the
 * start index of the `@` and the typed prefix.
 */
export function mentionQuery(text, caret) {
  const before = text.slice(0, caret);
  const match = /(^|[^A-Za-z0-9_.\-])@([A-Za-z0-9_.\-]{0,32})$/.exec(before);
  if (!match) return null;
  return { start: caret - match[2].length - 1, prefix: match[2].toLowerCase() };
}

/** Members whose name or display name starts with the prefix, best first. */
export function mentionCandidates(members, prefix, limit = 8) {
  const p = prefix.toLowerCase();
  return members
    .filter((m) => m.name.startsWith(p) || (m.display_name || "").toLowerCase().startsWith(p))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, limit);
}

/**
 * Voice activation gate: opens when the level reaches the threshold and
 * stays open for `hangoverMs` after it drops, so word endings are not cut.
 */
export class Gate {
  constructor(thresholdDb = -50, hangoverMs = 500) {
    this.thresholdDb = thresholdDb;
    this.hangoverMs = hangoverMs;
    this.lastLoud = -Infinity;
  }

  /** Feeds one level sample; returns whether the gate is open. */
  update(levelDb, nowMs) {
    if (levelDb >= this.thresholdDb) this.lastLoud = nowMs;
    return nowMs - this.lastLoud <= this.hangoverMs;
  }
}

/**
 * Who is audible right now, measured on the audio itself: a participant
 * counts as speaking while their level reached `audibleDb` within the last
 * `holdMs`. Reacts within one level sample, unlike the server's active
 * speaker updates.
 */
export class SpeakingTracker {
  constructor(audibleDb = -60, holdMs = 250) {
    this.audibleDb = audibleDb;
    this.holdMs = holdMs;
    this.lastLoud = new Map();
    this.speaking = new Set();
  }

  /** Feeds one level sample; returns whether the speaking set changed. */
  update(id, levelDb, nowMs) {
    if (levelDb >= this.audibleDb) this.lastLoud.set(id, nowMs);
    const on = nowMs - (this.lastLoud.get(id) ?? -Infinity) <= this.holdMs;
    if (on === this.speaking.has(id)) return false;
    if (on) this.speaking.add(id);
    else this.speaking.delete(id);
    return true;
  }

  /** Forgets a participant; returns whether the speaking set changed. */
  remove(id) {
    this.lastLoud.delete(id);
    return this.speaking.delete(id);
  }

  clear() {
    this.lastLoud.clear();
    this.speaking.clear();
  }
}

/** Per-person compressor presets for what you hear (DynamicsCompressorNode values). */
export const COMPRESSORS = {
  light: { threshold: -30, knee: 10, ratio: 3, attack: 0.005, release: 0.2 },
  strong: { threshold: -45, knee: 6, ratio: 8, attack: 0.003, release: 0.25 },
};

/**
 * Detects talking while nothing is transmitted: fires after `talkMs` of
 * speech (pauses up to `gapMs` count as speech), then not again for
 * `cooldownMs`.
 */
export class MutedSpeechDetector {
  constructor({ talkMs = 5_000, gapMs = 2_000, cooldownMs = 30_000 } = {}) {
    Object.assign(this, { talkMs, gapMs, cooldownMs });
    this.start = null;
    this.lastSpeech = -Infinity;
    this.lastFired = -Infinity;
  }

  /** Feeds one sample; returns true when the hint should be shown. */
  update(speaking, transmitting, nowMs) {
    if (transmitting) {
      this.start = null;
      return false;
    }
    if (speaking) {
      if (this.start === null || nowMs - this.lastSpeech > this.gapMs) this.start = nowMs;
      this.lastSpeech = nowMs;
    } else if (this.start !== null && nowMs - this.lastSpeech > this.gapMs) {
      this.start = null;
    }
    // Only fire while talking, not in a pause.
    if (speaking && this.start !== null && nowMs - this.start >= this.talkMs && nowMs - this.lastFired >= this.cooldownMs) {
      this.lastFired = nowMs;
      this.start = null;
      return true;
    }
    return false;
  }
}

/** Capture size for a share resolution choice (0 = native). */
export function shareSize(height) {
  const sizes = { 1440: [2560, 1440], 1080: [1920, 1080], 720: [1280, 720] };
  return sizes[height] || null;
}

/** Bitrate in bit/s for a screen share of the given height and frame rate. */
export function shareBitrate(height, fps) {
  const base = height >= 1440 || !height ? 6_000_000 : height >= 1080 ? 4_000_000 : 2_500_000;
  return Math.round(base * (fps > 30 ? 1.5 : fps < 30 ? 0.6 : 1));
}

/** Columns and rows of the webcam grid for `count` tiles: as square as possible, wider than tall. */
export function cameraGrid(count) {
  const cols = Math.max(1, Math.ceil(Math.sqrt(count)));
  return { cols, rows: Math.max(1, Math.ceil(count / cols)) };
}

/** Capture size of a webcam quality choice (by height, 16:9). */
export function cameraSize(height) {
  const sizes = { 720: [1280, 720], 540: [960, 540], 360: [640, 360] };
  return sizes[height] || sizes[720];
}

/** Name of a key or mouse button as used for push-to-talk. */
export function inputName(ev) {
  if (ev.type.startsWith("mouse") || ev.type.startsWith("pointer")) {
    return { 1: "Mouse3", 3: "Mouse4", 4: "Mouse5" }[ev.button] || null;
  }
  return ev.code || null;
}

/** Members sorted for the member list: online first, then by name. */
export function sortMembers(members) {
  const label = (m) => (m.display_name || m.name).toLowerCase();
  return [...members].sort((a, b) => (b.online === true) - (a.online === true) || label(a).localeCompare(label(b)));
}

/**
 * Who is typing where. A notice lasts `ttlMs` unless renewed; a message from
 * that user ends it early.
 */
export class TypingTracker {
  constructor(ttlMs = 5_000) {
    this.ttlMs = ttlMs;
    this.entries = new Map(); // "channel/user" -> { channelId, userId, name, until }
  }

  add(channelId, userId, name, nowMs) {
    this.entries.set(`${channelId}/${userId}`, { channelId, userId, name, until: nowMs + this.ttlMs });
  }

  remove(channelId, userId) {
    this.entries.delete(`${channelId}/${userId}`);
  }

  /** Names typing in a channel right now; drops expired entries. */
  names(channelId, nowMs) {
    const names = [];
    for (const [key, e] of this.entries) {
      if (e.until <= nowMs) this.entries.delete(key);
      else if (e.channelId === channelId) names.push(e.name);
    }
    return names.sort();
  }
}

/** "alice is typing…", "alice and bob are typing…", "Several people are typing…". */
export function typingText(names) {
  if (!names.length) return "";
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length <= 3) return `${names.slice(0, -1).join(", ")} and ${names.at(-1)} are typing…`;
  return "Several people are typing…";
}

/** Search words as the server splits them: runs of letters and digits. */
export function searchTerms(query) {
  return query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * Ranges [start, end) in `text` where a word starts with one of the terms,
 * sorted and without overlaps, for highlighting search hits.
 */
export function highlightRanges(text, terms) {
  const ranges = [];
  const lower = text.toLowerCase();
  for (const term of terms) {
    let i = lower.indexOf(term);
    while (i >= 0) {
      if (i === 0 || !/[\p{L}\p{N}]/u.test(lower[i - 1])) ranges.push([i, i + term.length]);
      i = lower.indexOf(term, i + 1);
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const r of ranges) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  return merged;
}

/** Group-wide permissions shown in the role editor, in display order. */
export const PERMISSIONS = [
  ["VIEW_CHANNEL", "View channels"],
  ["SEND_MESSAGES", "Send messages"],
  ["ATTACH_FILES", "Attach files"],
  ["CONNECT", "Join voice"],
  ["SPEAK", "Speak"],
  ["SHARE_SCREEN", "Share screen and camera"],
  ["CREATE_OWN_CHANNELS", "Create own channels"],
  ["MANAGE_CHANNELS", "Manage channels"],
  ["MANAGE_MESSAGES", "Delete others' messages"],
  ["MUTE_MEMBERS", "Mute members"],
  ["MOVE_MEMBERS", "Move and disconnect members"],
  ["KICK_MEMBERS", "Kick members"],
  ["MANAGE_ROLES", "Manage roles"],
  ["MANAGE_GROUP", "Manage group and invites"],
  ["ADMINISTRATOR", "Administrator (everything)"],
];

/** Permissions that make sense per channel, for the overwrite editor. */
export const CHANNEL_PERMISSIONS = PERMISSIONS.filter(([flag]) => [
  "VIEW_CHANNEL", "SEND_MESSAGES", "ATTACH_FILES", "CONNECT", "SPEAK", "SHARE_SCREEN",
  "MANAGE_CHANNELS", "MANAGE_MESSAGES", "MUTE_MEMBERS", "MOVE_MEMBERS",
].includes(flag));

/** "A | B" → Set of flags. */
export function parsePerms(perms) {
  return new Set((perms || "").split("|").map((p) => p.trim()).filter(Boolean));
}

/** Set of flags → "A | B" in display order; unknown flags are kept at the end. */
export function formatPerms(flags) {
  const known = PERMISSIONS.map(([f]) => f).filter((f) => flags.has(f));
  const unknown = [...flags].filter((f) => !PERMISSIONS.some(([k]) => k === f));
  return [...known, ...unknown].join(" | ");
}

/** "allow", "deny" or "inherit" for one flag of an overwrite. */
export function overwriteState(ow, flag) {
  if (parsePerms(ow.allow).has(flag)) return "allow";
  if (parsePerms(ow.deny).has(flag)) return "deny";
  return "inherit";
}

/** The overwrite with one flag set to "allow", "deny" or "inherit". */
export function setOverwriteState(ow, flag, value) {
  const allow = parsePerms(ow.allow);
  const deny = parsePerms(ow.deny);
  allow.delete(flag);
  deny.delete(flag);
  if (value === "allow") allow.add(flag);
  if (value === "deny") deny.add(flag);
  return { ...ow, allow: formatPerms(allow), deny: formatPerms(deny) };
}

/** Whether a role can be edited by someone whose highest role is at `myPosition`. */
export function canEditRole(role, myPosition) {
  return role.everyone || role.position < myPosition;
}

/** Highest role position of a member (0 = only @everyone). */
export function memberPosition(member, roles) {
  return Math.max(0, ...roles.filter((r) => (member.role_ids || []).includes(r.id)).map((r) => r.position));
}

/** CSS color for a role color stored as 0xRRGGBB, or null. */
export function roleColor(color) {
  return color == null ? null : `#${color.toString(16).padStart(6, "0")}`;
}

/**
 * Lower-cased user names mentioned with `@name`, like the server finds them
 * in plain messages; for encrypted ones the client names the users.
 */
export function mentionedNames(text) {
  const nameChar = /[A-Za-z0-9_.-]/;
  const names = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "@" || (i > 0 && nameChar.test(text[i - 1]))) continue;
    let end = i + 1;
    while (end < text.length && nameChar.test(text[end])) end++;
    const name = text.slice(i + 1, end).replace(/[.-]+$/, "").toLowerCase();
    if (name.length >= 1 && name.length <= 32 && !names.includes(name)) names.push(name);
  }
  return names;
}

const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>"]+/giu;
const CLOSING = { ")": "(", "]": "[", "}": "{" };

/**
 * Splits message text into plain parts and links: [{ text }] or
 * [{ text, href }]. Only http(s) URLs and "www." hosts become links;
 * trailing punctuation and unbalanced closing brackets stay outside.
 */
export function linkSegments(text) {
  const parts = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    let url = match[0];
    for (;;) {
      const end = url.at(-1);
      if (/[.,;:!?'*_~]/.test(end)) url = url.slice(0, -1);
      else if (CLOSING[end] && count(url, end) > count(url, CLOSING[end])) url = url.slice(0, -1);
      else break;
    }
    const href = /^www\./i.test(url) ? `https://${url}` : url;
    if (!isLinkable(href)) continue;
    if (match.index > last) parts.push({ text: text.slice(last, match.index) });
    parts.push({ text: url, href });
    last = match.index + url.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

function count(text, char) {
  return text.split(char).length - 1;
}

function isLinkable(href) {
  try {
    const url = new URL(href);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.includes(".");
  } catch {
    return false;
  }
}

/** Inline styles: `**bold**`, `~~strike~~`, `||spoiler||`, `*italic*` and `_italic_`. */
const INLINE_STYLES = [
  ["bold", 2, /\*\*(?=\S)([\s\S]*?\S)\*\*/g],
  ["strike", 2, /~~(?=\S)([\s\S]*?\S)~~/g],
  ["spoiler", 2, /\|\|(?=\S)([\s\S]*?\S)\|\|/g],
  ["italic", 1, /\*(?=[^\s*])([\s\S]*?[^\s*])\*/g],
  ["italic", 1, /(?<![\p{L}\p{N}_])_(?=[^\s_])([\s\S]*?[^\s_])_(?![\p{L}\p{N}_])/gu],
];
const MAX_STYLE_DEPTH = 4;

/**
 * Parses the small Markdown subset of chat messages into a tree of nodes:
 * { type: "text" | "link" | "code" | "codeblock", text, href?, lang? } and
 * { type: "bold" | "italic" | "strike" | "spoiler", children }. Code is
 * literal; links inside a URL never turn into styles.
 */
export function formatMessage(text) {
  const nodes = [];
  let last = 0;
  for (const m of text.matchAll(/```(?:([\w+#.-]{1,20})\n)?([\s\S]*?)```/g)) {
    // The line breaks around a block belong to the block.
    nodes.push(...inlineCode(text.slice(last, m.index).replace(/\n$/, "")));
    nodes.push({ type: "codeblock", lang: m[1] || "", text: m[2].replace(/^\n/, "").replace(/\n$/, "") });
    last = m.index + m[0].length;
    if (text[last] === "\n") last++;
  }
  nodes.push(...inlineCode(text.slice(last)));
  return nodes;
}

function inlineCode(text) {
  const nodes = [];
  let last = 0;
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    nodes.push(...styled(text.slice(last, m.index), 0));
    nodes.push({ type: "code", text: m[1] });
    last = m.index + m[0].length;
  }
  nodes.push(...styled(text.slice(last), 0));
  return nodes;
}

function styled(text, depth) {
  if (!text) return [];
  if (depth >= MAX_STYLE_DEPTH) return linkNodes(text);
  const urls = [];
  let pos = 0;
  for (const part of linkSegments(text)) {
    if (part.href) urls.push([pos, pos + part.text.length]);
    pos += part.text.length;
  }
  const inUrl = (start, end) => urls.some(([a, b]) => start < b && a < end);
  let best = null;
  for (const [type, len, pattern] of INLINE_STYLES) {
    for (const m of text.matchAll(pattern)) {
      if (best && m.index >= best.index) break;
      const close = m.index + m[0].length - len;
      if (inUrl(m.index, m.index + len) || inUrl(close, close + len)) continue;
      best = { type, len, index: m.index, match: m };
      break;
    }
  }
  if (!best) return linkNodes(text);
  const end = best.index + best.match[0].length;
  return [
    ...linkNodes(text.slice(0, best.index)),
    { type: best.type, children: styled(best.match[1], depth + 1) },
    ...styled(text.slice(end), depth),
  ];
}

function linkNodes(text) {
  if (!text) return [];
  return linkSegments(text).map((p) => (p.href ? { type: "link", text: p.text, href: p.href } : { type: "text", text: p.text }));
}

/** The text of a message without its formatting marks, e.g. for a reply quote; spoilers stay hidden. */
export function plainText(nodes) {
  return nodes.map((n) => (n.type === "spoiler" ? "▒▒▒" : n.children ? plainText(n.children) : n.text)).join("");
}

/** Emojis offered for quick reactions. */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🎉", "🔥", "👀", "✅", "👎", "🙏", "💯"];

/** A reaction's emoji: a short string without letters, digits or spaces. */
export function validEmoji(emoji) {
  return typeof emoji === "string" && emoji.length > 0 && emoji.length <= 16
    && !/[\p{L}\p{N}\s<>]/u.test(emoji.replace(/[\u{1F1E6}-\u{1F1FF}]/gu, ""));
}

/**
 * Groups decrypted reactions by emoji, in the order each emoji first
 * appeared: [{ emoji, users: [user_id], mine: reaction_id | null }].
 */
export function groupReactions(reactions, myId) {
  const groups = new Map();
  for (const r of reactions) {
    if (!r.emoji) continue;
    let g = groups.get(r.emoji);
    if (!g) groups.set(r.emoji, (g = { emoji: r.emoji, users: [], mine: null }));
    if (!g.users.includes(r.user_id)) g.users.push(r.user_id);
    if (r.user_id === myId && !g.mine) g.mine = r.id;
  }
  return [...groups.values()];
}

/** Keywords highlighted in code blocks, shared by the common languages. */
const CODE_KEYWORDS = new Set(`
  abstract and as async await break case catch class const continue def default defer del delete do elif else enum
  except export extends false final finally fn for from func function go if impl import in instanceof interface is
  lambda let loop match mod module mut new nil none not null or package pass private protected pub public raise
  return self static struct super switch this throw throws trait true try type typeof undefined union unsafe use
  var void where while with yield select insert update from where join on group by order having limit values into
  create table drop alter set begin end then local echo fi esac done
`.trim().split(/\s+/));

/** Languages whose line comments start with "#". */
const HASH_COMMENTS = new Set(["py", "python", "sh", "bash", "zsh", "shell", "ps1", "powershell", "yaml", "yml", "toml", "rb", "ruby", "r", "perl", "conf", "ini", "dockerfile", "make", "nix"]);
/** Languages whose line comments start with "--". */
const DASH_COMMENTS = new Set(["sql", "lua", "haskell", "hs", "elm"]);

/**
 * Splits code into tokens for highlighting: [{ type, text }] with type
 * "comment", "string", "number", "keyword" or "plain". A small generic
 * tokenizer, not a parser: good enough for chat snippets in any language.
 */
export function highlightCode(code, lang = "") {
  lang = lang.toLowerCase();
  const line = HASH_COMMENTS.has(lang) ? "#" : DASH_COMMENTS.has(lang) ? "--" : "//";
  const lineComment = line === "#" ? "#[^\\n]*" : line === "--" ? "--[^\\n]*" : "\\/\\/[^\\n]*";
  const block = line === "#" ? "" : "|\\/\\*[\\s\\S]*?(?:\\*\\/|$)";
  const pattern = new RegExp(
    `(${lineComment}${block})` +
    "|(\"(?:[^\"\\\\\\n]|\\\\.)*\"?|'(?:[^'\\\\\\n]|\\\\.)*'?|`(?:[^`\\\\]|\\\\.)*`?)" +
    "|\\b(0x[\\da-f]+|\\d[\\d_]*(?:\\.\\d+)?(?:e[+-]?\\d+)?)\\b" +
    "|([A-Za-z_][\\w]*)",
    "gi",
  );
  const tokens = [];
  const push = (type, text) => {
    const last = tokens.at(-1);
    if (last && last.type === type) last.text += text;
    else tokens.push({ type, text });
  };
  let last = 0;
  for (const m of code.matchAll(pattern)) {
    if (m.index > last) push("plain", code.slice(last, m.index));
    if (m[1]) push("comment", m[0]);
    else if (m[2]) push("string", m[0]);
    else if (m[3]) push("number", m[0]);
    else push(CODE_KEYWORDS.has(m[4].toLowerCase()) && (lang === "sql" || m[4] === m[4].toLowerCase()) ? "keyword" : "plain", m[0]);
    last = m.index + m[0].length;
  }
  if (last < code.length) push("plain", code.slice(last));
  return tokens;
}

/**
 * Wraps the selection [start, end) of `text` in formatting marks; with no
 * selection the marks are inserted and the caret goes between them.
 * Returns the new text and selection.
 */
export function wrapSelection(text, start, end, before, after = before) {
  let open = before;
  // A code block starts on its own line.
  if (before.startsWith("```") && start > 0 && text[start - 1] !== "\n") open = `\n${before}`;
  const selected = text.slice(start, end);
  return {
    text: text.slice(0, start) + open + selected + after + text.slice(end),
    start: start + open.length,
    end: start + open.length + selected.length,
  };
}
