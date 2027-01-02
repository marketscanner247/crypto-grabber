// Runs the page's full backtester (bot/backtest.js) for a request from data/cgbt-request.json and publishes the
// printed report to data/cgbt-report.txt, so a backtest can be started and read without logging in to the server.
"use strict";
const { spawn } = require("child_process"), path = require("path");
let REQ = {}; try { REQ = JSON.parse(process.env.FAST_REQ || "{}"); } catch (e) {}
const GH_TOKEN = process.env.CG_GITHUB_TOKEN || "", GH_REPO = process.env.CG_GITHUB_REPO || "marketscanner247/crypto-grabber";
const env = { ...process.env, BT_DAYS: String(REQ.days || 180), BT_TFS: REQ.tfs || "1h,4h", BT_SET: REQ.set || "zone", BT_TOP: String(REQ.top || 50) };
let out = "";
const kid = spawn(process.execPath, [path.join(__dirname, "backtest.js")], { cwd: __dirname, env });
kid.stdout.on("data", c => { out += c; process.stdout.write(c); }); kid.stderr.on("data", c => { out += c; process.stderr.write(c); });
kid.on("exit", async code => {
  const report = `BACKTEST · set ${env.BT_SET} · ${env.BT_TFS} · ${env.BT_DAYS} days · top ${env.BT_TOP} · ${new Date().toISOString().slice(0, 16)}Z · exit ${code}\n\n${out}`;
  if (GH_TOKEN) {
    const H = { authorization: `Bearer ${GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "crypto-grabber-cgbt", "content-type": "application/json" }, p = "data/cgbt-report.txt";
    try { const cur = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}?ref=main`, { headers: H }).then(r => r.ok ? r.json() : null).catch(() => null);
      const put = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}`, { method: "PUT", headers: H, body: JSON.stringify({ message: "cgbt: report", content: Buffer.from(report).toString("base64"), sha: cur && cur.sha, branch: "main" }) });
      console.log(`published ${p}: ${put.status}`); } catch (e) { console.log("publish failed:", e.message); }
  }
  process.exit(code || 0);
});
