// Run with: node --test apps/web/tests/*.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHANNEL_PERMISSIONS, Gate, cameraGrid, cameraSize, MutedSpeechDetector, SpeakingTracker, TypingTracker, can, canEditRole, formatPerms, memberPosition,
  overwriteState, parsePerms, roleColor, setOverwriteState, highlightRanges, searchTerms, inputName, isUnread, mentionCandidates, mentionQuery, shareBitrate,
  shareSize, sortMembers, typingText, mentionedNames, notifyLevel, shouldNotify,
} from "../logic.js";

test("permissions", () => {
  assert.ok(can("VIEW_CHANNEL | SEND_MESSAGES", "SEND_MESSAGES"));
  assert.ok(!can("VIEW_CHANNEL", "SEND_MESSAGES"));
  assert.ok(can("ADMINISTRATOR", "KICK_MEMBERS"));
  assert.ok(!can(undefined, "VIEW_CHANNEL"));
});

test("unread channels", () => {
  assert.ok(!isUnread({ last_message_id: null, last_read_id: null }));
  assert.ok(isUnread({ last_message_id: "0192a", last_read_id: null }));
  assert.ok(isUnread({ last_message_id: "0192b", last_read_id: "0192a" }));
  assert.ok(!isUnread({ last_message_id: "0192a", last_read_id: "0192a" }));
});

test("mention query before the caret", () => {
  assert.deepEqual(mentionQuery("hi @al", 6), { start: 3, prefix: "al" });
  assert.deepEqual(mentionQuery("@", 1), { start: 0, prefix: "" });
  assert.equal(mentionQuery("mail a@b", 8), null);
  assert.equal(mentionQuery("hi @al there", 12), null);
});

test("mention candidates", () => {
  const members = [
    { name: "bob", display_name: "Bob" },
    { name: "alice", display_name: "Alice" },
    { name: "albert", display_name: "Zed" },
    { name: "x", display_name: "Alfred" },
  ];
  assert.deepEqual(mentionCandidates(members, "Al").map((m) => m.name), ["albert", "alice", "x"]);
});

test("voice activation gate keeps word endings", () => {
  const gate = new Gate(-50, 500);
  assert.equal(gate.update(-70, 0), false);
  assert.equal(gate.update(-40, 100), true);
  assert.equal(gate.update(-70, 500), true);
  assert.equal(gate.update(-70, 601), false);
});

test("speaking follows the level with a short hold", () => {
  const t = new SpeakingTracker(-60, 250);
  assert.equal(t.update("a", -80, 0), false);
  assert.equal(t.update("a", -55, 20), true);
  assert.ok(t.speaking.has("a"));
  assert.equal(t.update("a", -80, 200), false);
  assert.equal(t.update("a", -80, 271), true);
  assert.ok(!t.speaking.has("a"));
  t.update("b", -40, 300);
  assert.equal(t.remove("b"), true);
  assert.equal(t.remove("b"), false);
});

test("muted speech fires after 5 s and then cools down", () => {
  const d = new MutedSpeechDetector();
  let fired = 0;
  for (let t = 0; t <= 7_000; t += 20) if (d.update(true, false, t)) fired++;
  assert.equal(fired, 1);
  // Still talking: the cooldown suppresses repeats for 30 s.
  for (let t = 7_020; t < 34_000; t += 20) if (d.update(true, false, t)) fired++;
  assert.equal(fired, 1);
  for (let t = 34_000; t <= 42_000; t += 20) if (d.update(true, false, t)) fired++;
  assert.equal(fired, 2);
});

test("muted speech tolerates short pauses and resets on long ones", () => {
  const d = new MutedSpeechDetector();
  let fired = false;
  // 1.5 s talk, 1.5 s pause, repeated: counts as talking.
  for (let t = 0; t <= 12_000; t += 20) fired ||= d.update(t % 3000 < 1500, false, t);
  assert.ok(fired);
  const e = new MutedSpeechDetector();
  fired = false;
  // 4 s talk, 3 s pause: never 5 s in a row.
  for (let t = 0; t <= 30_000; t += 20) fired ||= e.update(t % 7000 < 4000, false, t);
  assert.ok(!fired);
  // Transmitting never fires.
  const f = new MutedSpeechDetector();
  fired = false;
  for (let t = 0; t <= 20_000; t += 20) fired ||= f.update(true, true, t);
  assert.ok(!fired);
});

test("share sizes and bitrates", () => {
  assert.deepEqual(shareSize(1080), [1920, 1080]);
  assert.equal(shareSize(0), null);
  assert.equal(shareBitrate(1080, 30), 4_000_000);
  assert.equal(shareBitrate(1440, 60), 9_000_000);
  assert.equal(shareBitrate(720, 15), 1_500_000);
});

test("push-to-talk input names", () => {
  assert.equal(inputName({ type: "keydown", code: "F8" }), "F8");
  assert.equal(inputName({ type: "mousedown", button: 3 }), "Mouse4");
  assert.equal(inputName({ type: "pointerdown", button: 0 }), null);
});

test("member list puts online members first", () => {
  const members = [
    { name: "zed", online: true },
    { name: "bob", display_name: "Bob", online: false },
    { name: "x", display_name: "Alice", online: true },
    { name: "carl" },
  ];
  assert.deepEqual(sortMembers(members).map((m) => m.name), ["x", "zed", "bob", "carl"]);
});

test("typing notices expire and end with a message", () => {
  const t = new TypingTracker(5000);
  t.add("c1", "u1", "bob", 0);
  t.add("c1", "u2", "alice", 1000);
  t.add("c2", "u3", "carl", 0);
  assert.deepEqual(t.names("c1", 2000), ["alice", "bob"]);
  assert.deepEqual(t.names("c1", 5500), ["alice"]);
  t.add("c1", "u2", "alice", 5500);
  assert.deepEqual(t.names("c1", 9000), ["alice"]);
  t.remove("c1", "u2");
  assert.deepEqual(t.names("c1", 9000), []);
  assert.deepEqual(t.names("c2", 9000), []);
});

test("typing text", () => {
  assert.equal(typingText([]), "");
  assert.equal(typingText(["bob"]), "bob is typing…");
  assert.equal(typingText(["a", "b", "c"]), "a, b and c are typing…");
  assert.equal(typingText(["a", "b", "c", "d"]), "Several people are typing…");
});

test("search terms split like the server", () => {
  assert.deepEqual(searchTerms("Pizza, fr!"), ["pizza", "fr"]);
  assert.deepEqual(searchTerms("Grüße 2026"), ["grüße", "2026"]);
  assert.deepEqual(searchTerms(" ?! "), []);
});

test("highlight ranges at word starts", () => {
  assert.deepEqual(highlightRanges("Pizza am Freitag? pizza!", ["piz", "fr"]), [[0, 3], [9, 11], [18, 21]]);
  // Not inside words, overlaps merge.
  assert.deepEqual(highlightRanges("Salamipizza", ["piz"]), []);
  assert.deepEqual(highlightRanges("freitag", ["fr", "frei"]), [[0, 4]]);
});

test("permission strings", () => {
  const set = parsePerms("SEND_MESSAGES | VIEW_CHANNEL|FUTURE_FLAG");
  assert.ok(set.has("VIEW_CHANNEL") && set.has("FUTURE_FLAG"));
  assert.equal(formatPerms(set), "VIEW_CHANNEL | SEND_MESSAGES | FUTURE_FLAG");
  assert.equal(formatPerms(parsePerms("")), "");
  assert.equal(CHANNEL_PERMISSIONS.length, 10);
});

test("overwrite tri-state", () => {
  let ow = { target: { kind: "role", id: "r" }, allow: "", deny: "VIEW_CHANNEL" };
  assert.equal(overwriteState(ow, "VIEW_CHANNEL"), "deny");
  assert.equal(overwriteState(ow, "SPEAK"), "inherit");
  ow = setOverwriteState(ow, "VIEW_CHANNEL", "allow");
  ow = setOverwriteState(ow, "SPEAK", "deny");
  assert.deepEqual([ow.allow, ow.deny], ["VIEW_CHANNEL", "SPEAK"]);
  ow = setOverwriteState(ow, "SPEAK", "inherit");
  assert.equal(ow.deny, "");
  assert.equal(ow.target.id, "r");
});

test("role hierarchy helpers", () => {
  const roles = [{ id: "a", position: 3 }, { id: "b", position: 1 }];
  assert.equal(memberPosition({ role_ids: ["a", "b"] }, roles), 3);
  assert.equal(memberPosition({ role_ids: [] }, roles), 0);
  assert.ok(canEditRole({ position: 1 }, 3));
  assert.ok(!canEditRole({ position: 3 }, 3));
  assert.ok(canEditRole({ everyone: true, position: 0 }, 0));
  assert.equal(roleColor(0x3366ff), "#3366ff");
  assert.equal(roleColor(null), null);
});

test("webcam grid stays close to square", () => {
  assert.deepEqual(cameraGrid(0), { cols: 1, rows: 1 });
  assert.deepEqual(cameraGrid(1), { cols: 1, rows: 1 });
  assert.deepEqual(cameraGrid(2), { cols: 2, rows: 1 });
  assert.deepEqual(cameraGrid(3), { cols: 2, rows: 2 });
  assert.deepEqual(cameraGrid(5), { cols: 3, rows: 2 });
  assert.deepEqual(cameraGrid(10), { cols: 4, rows: 3 });
  assert.deepEqual(cameraSize(360), [640, 360]);
  assert.deepEqual(cameraSize(undefined), [1280, 720]);
});

test("mentioned names match the server", () => {
  assert.deepEqual(mentionedNames("hi @Alice and @bob. mail a@b.de, @alice again"), ["alice", "bob"]);
  assert.deepEqual(mentionedNames("@x-"), ["x"]);
  assert.deepEqual(mentionedNames("no mention @"), []);
});

test("links in message text", async () => {
  const { linkSegments } = await import("../logic.js");
  const links = (text) => linkSegments(text).filter((p) => p.href).map((p) => [p.text, p.href]);
  assert.deepEqual(linkSegments("no links here"), [{ text: "no links here" }]);
  assert.deepEqual(linkSegments("see https://example.com/a?b=1."), [
    { text: "see " }, { text: "https://example.com/a?b=1", href: "https://example.com/a?b=1" }, { text: "." }]);
  assert.deepEqual(links("www.heise.de, cool"), [["www.heise.de", "https://www.heise.de"]]);
  assert.deepEqual(links("(https://de.wikipedia.org/wiki/Foo_(Bar))"), [["https://de.wikipedia.org/wiki/Foo_(Bar)", "https://de.wikipedia.org/wiki/Foo_(Bar)"]]);
  assert.deepEqual(links("javascript:alert(1) ftp://x.y http://nodot"), []);
  assert.deepEqual(links("a http://a.de b https://b.de/x!"), [["http://a.de", "http://a.de"], ["https://b.de/x", "https://b.de/x"]]);
  assert.deepEqual(links("awww.foo.de"), []);
});

test("message formatting", async () => {
  const { formatMessage, plainText } = await import("../logic.js");
  const f = (text) => JSON.stringify(formatMessage(text));
  assert.equal(f("plain"), JSON.stringify([{ type: "text", text: "plain" }]));
  assert.deepEqual(formatMessage("a **b** c"), [
    { type: "text", text: "a " }, { type: "bold", children: [{ type: "text", text: "b" }] }, { type: "text", text: " c" }]);
  assert.deepEqual(formatMessage("*it* _it_ ~~s~~ ||sp oiler||").map((n) => n.type),
    ["italic", "text", "italic", "text", "strike", "text", "spoiler"]);
  assert.deepEqual(formatMessage("**bold *both* end**")[0].children[1].type, "italic");
  // Code is literal.
  assert.deepEqual(formatMessage("use `**x**` now"), [
    { type: "text", text: "use " }, { type: "code", text: "**x**" }, { type: "text", text: " now" }]);
  assert.deepEqual(formatMessage("look:\n```js\nlet a = *b*;\n```\ndone"), [
    { type: "text", text: "look:" }, { type: "codeblock", lang: "js", text: "let a = *b*;" }, { type: "text", text: "done" }]);
  // Underscores and stars inside words and URLs stay.
  assert.equal(plainText(formatMessage("snake_case_name 2 * 3 * 4")), "snake_case_name 2 * 3 * 4");
  assert.deepEqual(formatMessage("see https://x.de/a_b_c and *x*").map((n) => n.type), ["text", "link", "text", "italic"]);
  assert.deepEqual(formatMessage("**https://x.de**")[0].children, [{ type: "link", text: "https://x.de", href: "https://x.de" }]);
  // Lonely marks stay text.
  assert.equal(plainText(formatMessage("a * b ** c || d ~~")), "a * b ** c || d ~~");
  assert.equal(plainText(formatMessage("the end: ||he dies||")), "the end: ▒▒▒");
});

test("reactions", async () => {
  const { groupReactions, validEmoji } = await import("../logic.js");
  assert.ok(validEmoji("👍") && validEmoji("❤️") && validEmoji("🇩🇪") && validEmoji("👨‍👩‍👧"));
  assert.ok(!validEmoji("abc") && !validEmoji("") && !validEmoji("<b>") && !validEmoji(5));
  const groups = groupReactions([
    { id: "1", user_id: "a", emoji: "👍" }, { id: "2", user_id: "me", emoji: "😂" },
    { id: "3", user_id: "me", emoji: "👍" }, { id: "4", user_id: "b" },
  ], "me");
  assert.deepEqual(groups, [
    { emoji: "👍", users: ["a", "me"], mine: "3" }, { emoji: "😂", users: ["me"], mine: "2" }]);
});

test("code highlighting", async () => {
  const { highlightCode } = await import("../logic.js");
  const types = (code, lang) => highlightCode(code, lang).filter((t) => t.type !== "plain").map((t) => [t.type, t.text]);
  assert.deepEqual(types('const a = "x // y"; // note\nreturn 42;', "js"), [
    ["keyword", "const"], ["string", '"x // y"'], ["comment", "// note"], ["keyword", "return"], ["number", "42"]]);
  assert.deepEqual(types("# hi\nif x: pass", "py"), [["comment", "# hi"], ["keyword", "if"], ["keyword", "pass"]]);
  assert.deepEqual(types("SELECT 1 -- one", "sql"), [["keyword", "SELECT"], ["number", "1"], ["comment", "-- one"]]);
  assert.deepEqual(types("Return x1 /* open"), [["comment", "/* open"]]);
  assert.equal(highlightCode("a 'b\\'c' d").map((t) => t.text).join(""), "a 'b\\'c' d");
});

test("formatting buttons wrap the selection", async () => {
  const { wrapSelection } = await import("../logic.js");
  assert.deepEqual(wrapSelection("say hi now", 4, 6, "**"), { text: "say **hi** now", start: 6, end: 8 });
  assert.deepEqual(wrapSelection("ab", 2, 2, "*"), { text: "ab**", start: 3, end: 3 });
  assert.deepEqual(wrapSelection("look x", 5, 6, "```\n", "\n```"), { text: "look \n```\nx\n```", start: 10, end: 11 });
});

test("code highlighting per language", async () => {
  const { highlightCode } = await import("../logic.js");
  const types = (code, lang) => highlightCode(code, lang).filter((t) => t.type !== "plain").map((t) => [t.type, t.text]);
  assert.deepEqual(types("def f(x):\n    return None  # nothing", "py"), [
    ["keyword", "def"], ["keyword", "return"], ["keyword", "None"], ["comment", "# nothing"]]);
  assert.deepEqual(types('<# block\ncomment #>\nForEach ($item in $env:PATH) { Get-Item $item -Force } # end', "ps"), [
    ["comment", "<# block\ncomment #>"], ["keyword", "ForEach"], ["variable", "$item"], ["keyword", "in"],
    ["variable", "$env:PATH"], ["function", "Get-Item"], ["variable", "$item"], ["comment", "# end"]]);
  assert.deepEqual(types('if [ -n "$HOME" ]; then echo ${USER} $#; fi # done', "bash"), [
    ["keyword", "if"], ["string", '"$HOME"'], ["keyword", "then"], ["keyword", "echo"], ["variable", "${USER}"],
    ["variable", "$#"], ["keyword", "fi"], ["comment", "# done"]]);
  assert.deepEqual(types("services:\n  web:\n    image: nginx:1.27 # pinned\n    ports: [80]\n  - name: x", "yaml"), [
    ["key", "services"], ["key", "web"], ["key", "image"], ["number", "1.27"], ["comment", "# pinned"], ["key", "ports"],
    ["number", "80"], ["key", "name"]]);
  assert.deepEqual(types('{"a": "b", "n": 1.5, "ok": true, "x": null}', "json"), [
    ["key", '"a"'], ["string", '"b"'], ["key", '"n"'], ["number", "1.5"], ["key", '"ok"'], ["keyword", "true"],
    ["key", '"x"'], ["keyword", "null"]]);
  // Unterminated block comments run to the end.
  assert.deepEqual(types("x /* open\nstill", "js"), [["comment", "/* open\nstill"]]);
});

test("spoiler blocks", async () => {
  const { formatMessage, plainText, wrapSelection } = await import("../logic.js");
  const nodes = formatMessage("before\n||\nsecret **bold**\n```py\nx = 1\n```\n||\nafter");
  assert.deepEqual(nodes.map((n) => n.type), ["text", "spoilerblock", "text"]);
  assert.deepEqual(nodes[1].children.map((n) => n.type), ["text", "bold", "codeblock"]);
  assert.equal(nodes[0].text, "before");
  assert.equal(nodes[2].text, "after");
  assert.equal(plainText(nodes), "before▒▒▒after");
  // Inline spoilers and lonely bars are no blocks.
  assert.deepEqual(formatMessage("a ||b|| c").map((n) => n.type), ["text", "spoiler", "text"]);
  assert.deepEqual(formatMessage("||\nno end").map((n) => n.type), ["text"]);
  assert.deepEqual(wrapSelection("x\ny", 0, 3, "||\n", "\n||"), { text: "||\nx\ny\n||", start: 3, end: 6 });
  assert.deepEqual(wrapSelection("ab cd", 3, 4, "||\n", "\n||"), { text: "ab \n||\nc\n||\nd", start: 7, end: 8 });
});

test("zooming into screen shares", async () => {
  const { zoomAt, clampView, MAX_ZOOM } = await import("../logic.js");
  const size = { width: 800, height: 400 };
  const fit = { zoom: 1, x: 0, y: 0 };
  // The point under the cursor stays where it is.
  const v = zoomAt(fit, { x: 200, y: 100 }, 2, size);
  assert.deepEqual(v, { zoom: 2, x: -200, y: -100 });
  assert.equal((200 - v.x) / v.zoom, 200);
  // Never smaller than the element, never beyond the edges, never above the maximum.
  assert.deepEqual(zoomAt(v, { x: 0, y: 0 }, 0.1, size), fit);
  assert.deepEqual(clampView({ zoom: 2, x: 50, y: -900 }, size), { zoom: 2, x: 0, y: -400 });
  assert.equal(zoomAt(fit, { x: 0, y: 0 }, 100, size).zoom, MAX_ZOOM);
});

test("notification levels", () => {
  assert.equal(notifyLevel(null, false), "mentions");
  assert.equal(notifyLevel(undefined, true), "all");
  assert.equal(notifyLevel("off", true), "off");
  assert.equal(notifyLevel("bogus", false), "mentions");
  assert.ok(!shouldNotify(null, false, false));
  assert.ok(shouldNotify(null, false, true));
  assert.ok(shouldNotify(null, true, false));
  assert.ok(shouldNotify("all", false, false));
  assert.ok(!shouldNotify("mentions", true, false));
  assert.ok(shouldNotify("mentions", true, true));
  assert.ok(!shouldNotify("off", false, true));
  assert.ok(!shouldNotify("off", true, true));
});

test("send key", async () => {
  const { isSendKey, sendKeyLabel } = await import("../logic.js");
  const key = (mods = {}) => ({ key: "Enter", ...mods });
  assert.ok(isSendKey(key({ ctrlKey: true }), undefined));
  assert.ok(isSendKey(key({ metaKey: true }), "ctrlEnter"));
  assert.ok(!isSendKey(key(), "ctrlEnter"));
  assert.ok(isSendKey(key(), "enter"));
  assert.ok(!isSendKey(key({ shiftKey: true }), "enter"));
  assert.ok(!isSendKey(key({ ctrlKey: true }), "enter"));
  assert.ok(isSendKey(key({ shiftKey: true }), "shiftEnter"));
  assert.ok(!isSendKey(key(), "shiftEnter"));
  assert.ok(!isSendKey(key({ isComposing: true }), "enter"));
  assert.ok(!isSendKey({ key: "a" }, "enter"));
  assert.equal(sendKeyLabel("enter"), "Enter");
  assert.equal(sendKeyLabel(undefined), "Ctrl+Enter");
});

test("moderation texts", async () => {
  const { auditText, durationText, timedOut } = await import("../logic.js");
  assert.equal(durationText(5), "5 min");
  assert.equal(durationText(60), "1 h");
  assert.equal(durationText(90), "1 h 30 min");
  assert.equal(durationText(1440), "1 day");
  assert.equal(durationText(10080), "7 days");
  assert.equal(auditText({ action: "member_banned", actor_name: "Erik", target_name: "Bob", details: { reason: "spam" } }),
    "Erik banned Bob (spam)");
  assert.equal(auditText({ action: "member_timed_out", actor_name: "Erik", target_name: "Bob", details: { minutes: 60 } }),
    "Erik put Bob in a timeout for 1 h");
  assert.equal(auditText({ action: "role_assigned", actor_name: null, target_name: null, details: { role: "Mod" } }),
    "Someone gave a former user the role Mod");
  assert.equal(auditText({ action: "something_new", actor_name: "Erik", details: {} }), "Erik: something_new");
  assert.ok(timedOut({ timeout_until: "2999-01-01T00:00:00Z" }));
  assert.ok(!timedOut({ timeout_until: "2000-01-01T00:00:00Z" }));
  assert.ok(!timedOut({ timeout_until: null }));
  assert.ok(!timedOut(undefined));
});

test("preview link", async () => {
  const { previewLink } = await import("../logic.js");
  assert.equal(previewLink("look at https://example.org/a, nice"), "https://example.org/a");
  assert.equal(previewLink("**bold www.example.org**"), "https://www.example.org");
  assert.equal(previewLink("||https://secret.example.org|| and `https://code.example.org`"), null);
  assert.equal(previewLink("no link"), null);
});
