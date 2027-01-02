// 🐋 Whale backtest: would large-order flow have improved the win rate of our own past trades?
// For closed trades from data/trades.json (last N days), rebuild from Binance's trade history the LARGE market orders
// (fills with the same time and side = one order) in the 60 and 15 minutes before the entry, and compare win rate /
// average R when whales leaned WITH the trade, AGAINST it, or neither. Several size thresholds are tested.
// Publishes data/whalebt-report.txt and posts a summary to Telegram. Run by the live watcher on data/whalebt-request.json.
"use strict";
const fs = require("fs"), path = require("path");
let REQ = {}; try { REQ = JSON.parse(process.env.FAST_REQ || "{}"); } catch (e) {}
const DAYS = +(REQ.days || 30), MAXN = +(REQ.max || 700), MAXPAGES = +(REQ.pages || 40);
const TOKEN = process.env.TELEGRAM_TOKEN || "", CHAT = process.env.TELEGRAM_CHAT_ID || "";
const GH_TOKEN = process.env.CG_GITHUB_TOKEN || "", GH_REPO = process.env.CG_GITHUB_REPO || "marketscanner247/crypto-grabber";
const MOCK = process.env.CG_WHALE_MOCK ? require(path.resolve(process.env.CG_WHALE_MOCK)) : null;
const log = (...a) => console.log(new Date().toISOString(), ...a), sleep = ms => new Promise(r => setTimeout(r, ms));
const FIN = ["t1_be", "stopped", "timeout", "t2"];

async function jget(url) {
  if (MOCK) return MOCK(url);
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (r.status === 429 || r.status === 418) { log("rate limited, waiting 60 s"); await sleep(60000); continue; }
      if (!r.ok) throw new Error(r.status + " " + url.slice(0, 90)); return await r.json();
    } catch (e) { if (i === 3) throw e; await sleep(3000); }
  }
}
let BASE = "https://fapi.binance.com/fapi/v1", GAP = 600;   // futures trades; spot if futures is blocked
// every market order ≥ $10K between t0 and t1: [time, usd, +1 buy / −1 sell]
async function orders(sym, t0, t1) {
  const out = new Map(); let url = `${BASE}/aggTrades?symbol=${sym}&startTime=${t0}&endTime=${t1}&limit=1000`, pages = 0;
  while (url) {
    const rows = await jget(url); pages++; if (!MOCK) await sleep(GAP);
    if (!rows || !rows.length) break;
    let last = null;
    for (const x of rows) { if (x.T > t1) { last = null; break; } last = x;
      const k = `${x.T}|${x.m ? "s" : "b"}`, o = out.get(k) || { t: x.T, usd: 0, s: x.m ? -1 : 1 }; o.usd += +x.p * +x.q; out.set(k, o); }
    if (!last || rows.length < 1000) break;
    if (pages >= MAXPAGES) return null;   // too busy to rebuild within the page budget: skip this trade
    url = `${BASE}/aggTrades?symbol=${sym}&fromId=${last.a + 1}&limit=1000`;
  }
  return [...out.values()].filter(o => o.usd >= 10000);
}
const lean = (os, thr, from) => { let b = 0, s = 0, n = 0; for (const o of os) if (o.t >= from && o.usd >= thr) { n++; if (o.s > 0) b += o.usd; else s += o.usd; } const tot = b + s; return { net: b - s, n, lean: tot > 0 && Math.abs(b - s) / tot >= 0.2 ? Math.sign(b - s) : 0 }; };

(async () => {
  const t0 = Date.now();
  const all = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "trades.json"), "utf8")).trades;
  let list = all.filter(t => FIN.includes(t.status) && (t.fill || 0) > 0 && t.enteredAt && t.r != null && Date.now() - t.enteredAt <= DAYS * 864e5);
  // evenly spaced sample if there are too many
  list.sort((a, b) => a.enteredAt - b.enteredAt); if (list.length > MAXN) { const st = list.length / MAXN; list = Array.from({ length: MAXN }, (_, i) => list[Math.floor(i * st)]); }
  // coin size (today's 24h futures volume) sets the tiered threshold
  let vol = {};
  try { vol = Object.fromEntries((await jget("https://fapi.binance.com/fapi/v1/ticker/24hr")).map(x => [x.symbol, +x.quoteVolume])); }
  catch (e) { log("futures unavailable, using spot:", e.message); BASE = "https://data-api.binance.vision/api/v3"; GAP = 250; vol = Object.fromEntries((await jget(`${BASE}/ticker/24hr`)).map(x => [x.symbol, +x.quoteVolume])); }
  const tier = v => v >= 5e9 ? 250e3 : v >= 1e9 ? 100e3 : v >= 2e8 ? 50e3 : 20e3;
  log(`whale backtest: ${list.length} closed trades from the last ${DAYS} days, data ${BASE.includes("fapi") ? "Binance futures" : "Binance spot"}`);
  const rows = []; let skipped = 0;
  for (const [i, t] of list.entries()) {
    const sym = t.sym + "USDT"; if (!vol[sym]) { skipped++; continue; }
    try {
      const os = await orders(sym, t.enteredAt - 36e5, t.enteredAt - 1);
      if (!os) { skipped++; continue; }
      const d = t.dir === "long" ? 1 : -1, r = { R: t.r, win: t.r > 0, dir: t.dir, tf: t.tf, ch: t.dyor ? "dyor" : t.sent ? "main" : "not sent" };
      for (const [name, thr] of [["tiered", tier(vol[sym])], ["$50K", 5e4], ["$100K", 1e5], ["$250K", 2.5e5]])
        for (const [w, from] of [["60m", t.enteredAt - 36e5], ["15m", t.enteredAt - 9e5]]) { const l = lean(os, thr, from); r[`${name}|${w}`] = l.lean === 0 ? "none" : l.lean === d ? "with" : "against"; }
      rows.push(r);
    } catch (e) { skipped++; log(`${t.sym} skipped: ${e.message}`); }
    if (i % 50 === 49) log(`${i + 1} / ${list.length}`);
  }
  const st = a => a.length ? { n: a.length, win: a.filter(x => x.win).length / a.length, avg: a.reduce((s, x) => s + x.R, 0) / a.length } : null;
  const f = v => (v >= 0 ? "+" : "") + v.toFixed(2), row = (lab, s) => s ? `${lab.padEnd(34)} n=${String(s.n).padStart(4)}  win ${(s.win * 100).toFixed(0).padStart(2)}%  avg ${f(s.avg)}R` : `${lab.padEnd(34)} –`;
  const L = [`WHALE BACKTEST · ${new Date().toISOString().slice(0, 16)}Z · ${rows.length} closed trades (last ${DAYS} days), ${skipped} skipped`,
    `Large market orders on Binance in the 60 / 15 minutes before each entry. "with" = big orders leaned the trade's way`,
    `(net ≥20% of large-order volume), "against" = the other way, "none" = balanced or no large orders. R as recorded (before fees).`, "",
    row("ALL TRADES", st(rows)), ""];
  let best = null;
  for (const name of ["tiered", "$50K", "$100K", "$250K"]) for (const w of ["60m", "15m"]) {
    const k = `${name}|${w}`; L.push(`Threshold ${name}, window ${w}:`);
    const W = st(rows.filter(r => r[k] === "with")), A = st(rows.filter(r => r[k] === "against")), N = st(rows.filter(r => r[k] === "none"));
    L.push("  " + row("whales WITH the trade", W), "  " + row("whales AGAINST the trade", A), "  " + row("no clear whale lean", N), "  " + row("skip only AGAINST (the rest)", st(rows.filter(r => r[k] !== "against"))), "");
    if (W && A && W.n >= 30 && A.n >= 30) { const gap = W.avg - A.avg; if (!best || gap > best.gap) best = { k, gap, W, A }; }
  }
  L.push("By channel and direction (tiered, 60m):");
  for (const ch of ["main", "dyor"]) for (const dir of ["long", "short"]) for (const side of ["with", "against"]) {
    const s = st(rows.filter(r => r.ch === ch && r.dir === dir && r["tiered|60m"] === side)); if (s && s.n >= 10) L.push("  " + row(`${ch} ${dir}, whales ${side}`, s));
  }
  L.push("", best ? `Biggest gap: ${best.k} · with ${f(best.W.avg)}R (${(best.W.win * 100).toFixed(0)}% win) vs against ${f(best.A.avg)}R (${(best.A.win * 100).toFixed(0)}% win).` : "No split with 30+ trades on both sides.", `Took ${Math.round((Date.now() - t0) / 60000)} min.`);
  const report = L.join("\n"); console.log(report);
  if (GH_TOKEN && !MOCK) {
    const H = { authorization: `Bearer ${GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "crypto-grabber-whalebt", "content-type": "application/json" }, p = "data/whalebt-report.txt";
    try { const cur = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}?ref=main`, { headers: H }).then(r => r.ok ? r.json() : null).catch(() => null);
      const put = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}`, { method: "PUT", headers: H, body: JSON.stringify({ message: "whalebt: report", content: Buffer.from(report).toString("base64"), sha: cur && cur.sha, branch: "main" }) });
      log(`published ${p}: ${put.status}`); } catch (e) { log("publish failed:", e.message); }
  }
  if (TOKEN && CHAT && !MOCK) {
    const txt = `🐋 <b>Whale backtest done</b> (${rows.length} of our closed trades, last ${DAYS} days)\n${best ? `Whales WITH the trade: ${(best.W.win * 100).toFixed(0)}% win, ${f(best.W.avg)}R avg\nWhales AGAINST: ${(best.A.win * 100).toFixed(0)}% win, ${f(best.A.avg)}R avg\n(${best.k})` : "Not enough trades on both sides to compare."}\nFull report: data/whalebt-report.txt on GitHub`;
    await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: CHAT, text: txt, parse_mode: "HTML" }) }).catch(() => {});
  }
})().catch(e => { console.error("whale backtest failed:", e.message); process.exit(1); });
