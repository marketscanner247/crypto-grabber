// Runs the backtester in dump mode (every setup, every condition, 2 years) and then the combination search (combo.js).
// Publishes data/combo-report.txt and data/combo-best.json, and posts a summary. Request: data/combojob-request.json
// {"id", "days", "tfs", "top"}.
"use strict";
const { spawn } = require("child_process"), path = require("path"), fs = require("fs");
let REQ = {}; try { REQ = JSON.parse(process.env.FAST_REQ || "{}"); } catch (e) {}
const GH_TOKEN = process.env.CG_GITHUB_TOKEN || "", GH_REPO = process.env.CG_GITHUB_REPO || "marketscanner247/crypto-grabber";
const TOKEN = process.env.TELEGRAM_TOKEN || "", CHAT = process.env.TELEGRAM_CHAT_ID || "";
const DUMP = path.join(__dirname, "combo-data.json");
const env = { ...process.env, BT_DAYS: String(REQ.days || 730), BT_TFS: REQ.tfs || "1h,4h", BT_SET: "dump", BT_TOP: String(REQ.top || 50), BT_DUMP: DUMP, TELEGRAM_TOKEN: "" };
async function publish(p, body, msg) {
  if (!GH_TOKEN) return;
  const H = { authorization: `Bearer ${GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "crypto-grabber-combo", "content-type": "application/json" };
  try { const cur = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}?ref=main`, { headers: H }).then(r => r.ok ? r.json() : null).catch(() => null);
    const put = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}`, { method: "PUT", headers: H, body: JSON.stringify({ message: msg, content: Buffer.from(body).toString("base64"), sha: cur && cur.sha, branch: "main" }) });
    console.log(`published ${p}: ${put.status}`); } catch (e) { console.log("publish failed:", e.message); }
}
console.log(`combination search: backtesting ${env.BT_TFS}, ${env.BT_DAYS} days, top ${env.BT_TOP} (dump mode)`);
const kid = spawn(process.execPath, [path.join(__dirname, "backtest.js")], { cwd: __dirname, env, stdio: ["ignore", "inherit", "inherit"] });
kid.on("exit", async code => {
  if (!fs.existsSync(DUMP)) { await publish("data/combo-report.txt", `COMBINATION SEARCH failed: the backtest (exit ${code}) wrote no trade dump.`, "combo: failed"); process.exit(1); }
  const D = JSON.parse(fs.readFileSync(DUMP, "utf8")), { report } = require("./combo.js");
  const meta = `· ${env.BT_TFS} · ${env.BT_DAYS} days · top ${env.BT_TOP} · ${new Date().toISOString().slice(0, 16)}Z`;
  const out = report(D, meta); console.log(out.text);
  await publish("data/combo-report.txt", out.text, "combo: report");
  await publish("data/combo-best.json", JSON.stringify({ at: Date.now(), meta, champions: out.champions }, null, 1), "combo: best rules");
  if (TOKEN && CHAT) {
    const pc = v => `${Math.round(v * 100)}%`, f = v => (v >= 0 ? "+" : "") + v.toFixed(2);
    const top = out.champions.slice(0, 3).map(c => `• ${c.pop}: ${Array.isArray(c.rule) ? c.rule.join(" + ") : c.rule} → ${pc(c.win)} win, ${f(c.avg)}R/trade (unseen ${f(c.unseen)}R), ${c.n} trades`).join("\n");
    await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: CHAT, text: `🧮 Combination search done (${env.BT_TFS}, ${env.BT_DAYS} days)\n${top || "No combination beat the luck line."}\nFull report: data/combo-report.txt on GitHub` }) }).catch(() => {});
  }
  process.exit(0);
});
