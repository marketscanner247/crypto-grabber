// Reply threads: the first Telegram message about a trade (its setup or entry post) is remembered, and every later
// message about that trade (entered, Target 1, stop moved, stop hit, closed) is sent as a reply to it, so tapping the
// quote jumps back to the original post. Shared by alert.js and watch.js through bot/threads.json.
"use strict";
const fs = require("fs"), path = require("path");
const F = path.join(__dirname, "threads.json"), KEEP = 30 * 864e5;
const load = () => { try { return JSON.parse(fs.readFileSync(F, "utf8")); } catch (e) { return {}; } };
const id = (chat, key) => `${chat}|${String(key || "").replace(/^dyor:/, "")}`;
function get(chat, key) { if (!key) return null; const v = load()[id(chat, key)]; return v ? v.m : null; }
function set(chat, key, m) {
  if (!key || !m) return;
  const all = load(), k = id(chat, key); if (all[k]) return;   // keep the first post
  all[k] = { m, t: Date.now() };
  for (const [x, v] of Object.entries(all)) if (Date.now() - v.t > KEEP) delete all[x];
  try { fs.writeFileSync(F + ".tmp", JSON.stringify(all)); fs.renameSync(F + ".tmp", F); } catch (e) {}
}
// extra fields for sendMessage: reply to the first post if there is one (sent anyway if it was deleted)
const reply = (chat, key) => { const m = get(chat, key); return m ? { reply_parameters: { message_id: m, allow_sending_without_reply: true } } : {}; };
module.exports = { get, set, reply };
