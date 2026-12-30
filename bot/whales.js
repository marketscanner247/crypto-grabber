// 🐋 Whale tracker (always on). Streams every trade on the top 50 futures coins and keeps a per-minute tally of LARGE
// market orders: how many dollars of big buys vs big sells hit the market. Fills of one market order (same time, same side)
// count as one order. "Large" depends on the coin's size: $250K on BTC/ETH-sized markets down to $20K on small ones.
// Writes bot/whales.json every 30 s; flow.js reads it for the 🐋 line in alerts. Binance futures, Bybit as a fallback.
"use strict";
const fs = require("fs"), path = require("path");
let WS = globalThis.WebSocket; if (!WS) try { WS = require("ws"); } catch (e) {}
const OUT = path.join(__dirname, "whales.json"), SELF = __filename, selfM = fs.statSync(SELF).mtimeMs;
const TOP = +process.env.WHALE_TOP || 50, KEEP_MIN = 24 * 60;
const STABLE = /^(USDC|USDE|FDUSD|TUSD|DAI|USD1|RLUSD|PYUSD|BUSD|EUR|XUSD|USDD)$/, GOLD = /^(PAXG|XAUT|XAU)$/;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const BREST = process.env.WHALE_REST || "https://fapi.binance.com", BWS = process.env.WHALE_WS || "wss://fstream.binance.com";   // overridable for tests
const tierOf = vol => vol >= 5e9 ? 250e3 : vol >= 1e9 ? 100e3 : vol >= 2e8 ? 50e3 : 20e3;

let coins = {};   // SYMBOL -> { thr, m: { minute: [buy$, sell$, nBuy, nSell] } }
try { const j = JSON.parse(fs.readFileSync(OUT, "utf8")); if (Date.now() - j.t < 36e5) coins = j.coins || {}; } catch (e) {}
const pend = new Map();   // one market order = fills with the same symbol, time and side
function fill(sym, t, px, qty, sellerAggressor) {
  const k = `${sym}|${t}|${sellerAggressor ? "s" : "b"}`, p = pend.get(k);
  if (p) p.usd += px * qty; else pend.set(k, { sym, t, sell: sellerAggressor, usd: px * qty, at: Date.now() });
}
function flush(force) {   // orders are complete once no new fill has come for 300 ms
  const now = Date.now();
  for (const [k, o] of pend) {
    if (!force && now - o.at < 300) continue;
    pend.delete(k);
    const c = coins[o.sym]; if (!c || o.usd < c.thr) continue;
    const m = Math.floor(o.t / 6e4), b = c.m[m] || (c.m[m] = [0, 0, 0, 0]);
    if (o.sell) { b[1] += o.usd; b[3]++; } else { b[0] += o.usd; b[2]++; }
  }
}
function save() {
  flush(false);
  const cut = Math.floor(Date.now() / 6e4) - KEEP_MIN;
  for (const c of Object.values(coins)) for (const m of Object.keys(c.m)) if (+m < cut) delete c.m[m];
  const body = JSON.stringify({ t: Date.now(), src: source, coins });
  fs.writeFileSync(OUT + ".tmp", body); fs.renameSync(OUT + ".tmp", OUT);
}

async function jget(url) { const r = await fetch(url, { signal: AbortSignal.timeout(10000) }); if (!r.ok) throw new Error(r.status + " " + url); return r.json(); }
async function topList() {
  try {
    const j = await jget(`${BREST}/fapi/v1/ticker/24hr`);
    return { src: "binance", list: j.filter(x => /USDT$/.test(x.symbol)).map(x => ({ sym: x.symbol, vol: +x.quoteVolume })) };
  } catch (e) {
    log("Binance futures unavailable, using Bybit:", e.message);
    const j = await jget("https://api.bybit.com/v5/market/tickers?category=linear");
    return { src: "bybit", list: j.result.list.filter(x => /USDT$/.test(x.symbol)).map(x => ({ sym: x.symbol, vol: +x.turnover24h })) };
  }
}

let ws = null, source = "", lastMsg = Date.now();
async function connect() {
  let t; try { t = await topList(); } catch (e) { log("Couldn't get the coin list:", e.message); return setTimeout(connect, 30e3); }
  source = t.src;
  const top = t.list.filter(x => { const b = x.sym.replace(/USDT$/, ""); return !STABLE.test(b) && !GOLD.test(b); }).sort((a, b) => b.vol - a.vol).slice(0, TOP);
  const keep = {}; for (const x of top) keep[x.sym] = { thr: tierOf(x.vol), m: (coins[x.sym] && coins[x.sym].m) || {} };
  coins = keep;
  const syms = top.map(x => x.sym);
  if (source === "binance") {
    ws = new WS(`${BWS}/stream?streams=` + syms.map(s => s.toLowerCase() + "@aggTrade").join("/"));
    ws.onmessage = ev => { lastMsg = Date.now(); try { const d = JSON.parse(ev.data).data; if (d && d.e === "aggTrade") fill(d.s, d.T, +d.p, +d.q, d.m); } catch (e) {} };
  } else {
    ws = new WS("wss://stream.bybit.com/v5/public/linear");
    ws.onopen = () => { for (let i = 0; i < syms.length; i += 10) ws.send(JSON.stringify({ op: "subscribe", args: syms.slice(i, i + 10).map(s => "publicTrade." + s) })); };
    ws.onmessage = ev => { lastMsg = Date.now(); try { const j = JSON.parse(ev.data); if (/^publicTrade\./.test(j.topic || "")) for (const x of j.data) fill(x.s, x.T, +x.p, +x.v, x.S === "Sell"); } catch (e) {} };
    const ping = setInterval(() => { try { ws.send('{"op":"ping"}'); } catch (e) { clearInterval(ping); } }, 20e3);
  }
  ws.onopen = ws.onopen || (() => {});
  const opened = ws.onopen; ws.onopen = () => { log(`Streaming ${syms.length} coins from ${source} (large = ${tierOf(1e10) / 1e3}K on the biggest down to 20K)`); opened(); };
  ws.onclose = () => { log("Stream closed, reconnecting"); setTimeout(connect, 5e3); };
  ws.onerror = e => log("Stream error:", e.message || "");
}

if (!WS) { log("No WebSocket available: run  cg update  to install it."); setInterval(() => {}, 6e4); }
else {
  connect();
  setInterval(save, 30e3);
  setInterval(() => { if (Date.now() - lastMsg > 120e3 && ws) { log("No trades for 2 min, reconnecting"); lastMsg = Date.now(); try { ws.close(); } catch (e) {} } }, 30e3);
  setInterval(() => { try { ws.onclose = () => {}; ws.close(); } catch (e) {} connect(); }, 6 * 36e5);   // refresh the top-50 list
  setInterval(() => { try { if (fs.statSync(SELF).mtimeMs !== selfM) { save(); process.exit(0); } } catch (e) {} }, 15e3);   // restart after an update
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { try { flush(true); save(); } catch (e) {} process.exit(0); });
}
