// 🧭 Hourly regime check for BTC, ETH and alts (sent to the main Telegram chat).
// Like an index "regime check": where price sits in today's box, what kind of day it is (trend / range / whipsaw / quiet),
// who is pushing (30-minute CVD lean, last-minute burst), dealer options gamma (BTC/ETH, from Deribit), funding and open interest,
// and what to do (go with the break / fade only at an edge / stand aside). Public data only, no accounts or keys.
// Day = the UTC day (starts 7 pm Toronto, 8 pm in summer). US-open range = 9:30–10:30 New York.
// Also writes bot/regime.json so other parts of the bot can read the current regime.
"use strict";
const fs = require("fs"), path = require("path");
const TOKEN = process.env.TELEGRAM_TOKEN || "", CHAT = process.env.TELEGRAM_CHAT_ID || "";
const TZ = process.env.TZ_NAME || "America/Toronto";
const NOW = () => +process.env.MOCK_NOW || Date.now();
const SPOT = "https://data-api.binance.vision/api/v3", FUT = "https://fapi.binance.com", DERI = "https://www.deribit.com/api/v2/public";
const MOCK = process.env.CG_REGIME_MOCK ? require(path.resolve(process.env.CG_REGIME_MOCK)) : null;

async function jget(url, ms = 10000) {
  if (MOCK) { const v = await MOCK(url); if (v == null) throw new Error("mock: no data for " + url); return v; }
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try { const r = await fetch(url, { signal: c.signal }); if (!r.ok) throw new Error(r.status + " " + url); return await r.json(); }
  finally { clearTimeout(t); }
}
const opt = p => p.catch(e => { console.error("skipped:", e.message); return null; });

// ---- coin filters (same lists as the app: no stablecoins, leveraged tokens, tokenized stocks or gold)
const STABLE = new Set(["USDT","USDC","BUSD","DAI","TUSD","FDUSD","USDP","USDD","PYUSD","EUR","USDE","USD1","RLUSD","EURC","XUSD","BFUSD"]);
const LEV = /(UP|DOWN|BULL|BEAR)$/;
let STOCKS = new Set(), GOLD = new Set(["PAXG","XAUT","XAU","KAU","PAXGOLD"]);
try {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const m = html.match(/const STOCKS=new Set\(\(([\s\S]*?)\)\.split/);
  if (m) STOCKS = new Set(m[1].replace(/["+\s]+/g, " ").trim().split(" "));
} catch (e) { /* no page next to the bot: only gold is excluded */ }
const isTradFi = b => GOLD.has(b) || (b.length > 2 && b.endsWith("B") && STOCKS.has(b.slice(0, -1)));

// ---- small helpers
const K = rows => rows.map(x => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5], tb: +x[9] }));
const ema = (a, n) => { const k = 2 / (n + 1); let e = a[0]; for (let i = 1; i < a.length; i++) e = a[i] * k + e * (1 - k); return e; };
const dp = p => p >= 1000 ? 0 : p >= 100 ? 1 : p >= 1 ? 2 : p >= 0.01 ? 4 : 6;
const fmt = (p, ref = p) => p == null ? "?" : (+p).toLocaleString("en-US", { minimumFractionDigits: dp(ref), maximumFractionDigits: dp(ref) });
const sgn = v => (v >= 0 ? "+" : "") + v.toFixed(1);
const usd = v => { const a = Math.abs(v), s = v < 0 ? "−" : ""; return a >= 1e9 ? `${s}$${(a / 1e9).toFixed(1)}B` : a >= 1e6 ? `${s}$${(a / 1e6).toFixed(0)}M` : `${s}$${(a / 1e3).toFixed(0)}K`; };
const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function nyParts(t) {   // the New York wall-clock date and time for a timestamp
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: (+p.hour % 24) * 60 + +p.minute };
}
const clock = t => new Date(t).toLocaleTimeString("en-CA", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });

// ---- options gamma from Deribit (one call per coin): naive dealer gamma = long calls, short puts, Black-Scholes gamma
// per contract from Deribit's mark IV. Expiries within 30 days. Returns net $ gamma per 1% move, the flip level and the walls.
function bsGamma(S, K, iv, T) { if (!(S > 0 && K > 0 && iv > 0 && T > 0)) return 0; const s = iv * Math.sqrt(T), d1 = (Math.log(S / K) + 0.5 * iv * iv * T) / s; return Math.exp(-d1 * d1 / 2) / Math.sqrt(2 * Math.PI) / (S * s); }
const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
async function gammaOf(cur, spot) {
  const j = await jget(`${DERI}/get_book_summary_by_currency?currency=${cur}&kind=option`);
  const now = NOW(), opts = [];
  for (const x of j.result || []) {
    const m = /^[A-Z]+-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:d\d+)?)-([CP])$/.exec(x.instrument_name || ""); if (!m) continue;
    const exp = Date.UTC(2000 + +m[3], MON[m[2]], +m[1], 8), T = (exp - now) / (365 * 864e5);
    if (T <= 0 || T > 30 / 365 || !(x.open_interest > 0) || !(x.mark_iv > 0)) continue;
    opts.push({ K: +m[4].replace("d", "."), call: m[5] === "C", oi: +x.open_interest, iv: x.mark_iv / 100, T });
  }
  if (!opts.length) return null;
  const net = S => opts.reduce((a, o) => a + (o.call ? 1 : -1) * bsGamma(S, o.K, o.iv, o.T) * o.oi * S * S * 0.01, 0);
  const g = net(spot);
  let flip = null;   // where net gamma changes sign, nearest to the price (within ±15%)
  for (let i = 0; i < 60 && flip == null; i++) for (const s of [1, -1]) {
    const a = spot * (1 + s * i * 0.0025), b = spot * (1 + s * (i + 1) * 0.0025);
    if (Math.sign(net(a)) !== Math.sign(net(b))) { flip = (a + b) / 2; break; }
  }
  const byK = (call, above) => { const m = new Map(); for (const o of opts) if (o.call === call && (above ? o.K > spot : o.K < spot)) m.set(o.K, (m.get(o.K) || 0) + o.oi); let best = null; for (const [k, v] of m) if (!best || v > best[1]) best = [k, v]; return best && best[0]; };
  return { net: g, flip, callWall: byK(true, true), putWall: byK(false, false) };
}

// ---- funding and 24h open-interest change (Binance futures; skipped quietly if unavailable)
async function perpOf(sym) {
  const [p, oi] = await Promise.all([opt(jget(`${FUT}/fapi/v1/premiumIndex?symbol=${sym}`)), opt(jget(`${FUT}/futures/data/openInterestHist?symbol=${sym}&period=1h&limit=25`))]);
  const a = (oi || []).map(x => +x.sumOpenInterest);
  return { funding: p ? +p.lastFundingRate * 100 : null, oiChg: a.length > 1 && a[0] > 0 ? (a[a.length - 1] / a[0] - 1) * 100 : null };
}

// ---- the regime read for one coin
async function readCoin(sym, withGamma) {
  const now = NOW(), day0 = Math.floor(now / 864e5) * 864e5;
  const [d1, h4, m5, m1, w1, perp, gam] = await Promise.all([
    jget(`${SPOT}/klines?symbol=${sym}&interval=1d&limit=16`).then(K),
    jget(`${SPOT}/klines?symbol=${sym}&interval=4h&limit=260`).then(K),
    jget(`${SPOT}/klines?symbol=${sym}&interval=5m&limit=300`).then(K),
    jget(`${SPOT}/klines?symbol=${sym}&interval=1m&limit=61`).then(K),
    opt(jget(`${SPOT}/klines?symbol=${sym}&interval=1w&limit=1`).then(K)),
    perpOf(sym),
    withGamma ? opt(jget(`${SPOT}/ticker/price?symbol=${sym}`).then(t => gammaOf(sym.replace("USDT", ""), +t.price))) : null]);
  const px = m1[m1.length - 1].c;
  const today = m5.filter(c => c.t >= day0); if (!today.length) today.push(m5[m5.length - 1]);
  const hi = Math.max(...today.map(c => c.h)), lo = Math.min(...today.map(c => c.l)), open = today[0].o;
  const prev = d1.filter(c => c.t < day0), pd = prev[prev.length - 1];
  const adr = prev.slice(-14).reduce((a, c) => a + (c.h - c.l), 0) / Math.max(1, prev.slice(-14).length);
  const used = adr > 0 ? (hi - lo) / adr : 0;
  // VWAP from the start of the UTC day, and how often price crossed it (5m closes; a cross counts only once price gets
  // 5% of a normal day's range past it, so hugging VWAP isn't counted as chop)
  let pv = 0, vv = 0, crosses = 0, side = 0; const band = 0.05 * adr;
  for (const c of today) { pv += (c.h + c.l + c.c) / 3 * c.v; vv += c.v; const w = pv / vv, s = c.c > w + band ? 1 : c.c < w - band ? -1 : side; if (side && s !== side) crosses++; side = s; }
  const vwap = vv > 0 ? pv / vv : px;
  // US-open range: 9:30–10:30 New York, today (only once that hour is done)
  const nyNow = nyParts(now);
  let orH = null, orL = null;
  if (nyNow.min >= 630) { const or = m5.filter(c => { const n = nyParts(c.t); return n.day === nyNow.day && n.min >= 570 && n.min < 630; }); if (or.length) { orH = Math.max(...or.map(c => c.h)); orL = Math.min(...or.map(c => c.l)); } }
  // who's pushing: taker buys minus sells over 30 minutes, scaled −1 … +1; and the last closed minute vs the hour
  const closed = m1.slice(0, -1), del = c => 2 * c.tb - c.v, last30 = closed.slice(-30);
  const lean = last30.reduce((a, c) => a + del(c), 0) / Math.max(1e-12, last30.reduce((a, c) => a + c.v, 0));
  const lastM = closed[closed.length - 1], avgAbs = closed.slice(0, -1).reduce((a, c) => a + Math.abs(del(c)), 0) / Math.max(1, closed.length - 1);
  const burst = avgAbs > 0 && Math.abs(del(lastM)) >= 2.5 * avgAbs ? (del(lastM) > 0 ? 1 : -1) : 0;
  // trend on the 4h: EMA 50 vs 200 and price vs EMA 200
  const cl = h4.map(c => c.c), e50 = ema(cl, 50), e200 = ema(cl, 200);
  const trend4h = px > e200 && e50 > e200 ? 1 : px < e200 && e50 < e200 ? -1 : 0;
  // where price sits in today's box (0 = day low, 1 = day high)
  const pos = hi > lo ? (px - lo) / (hi - lo) : 0.5;
  let dayType;
  if (used < 0.35 && crosses <= 4) dayType = "QUIET";
  else if (crosses >= 5 || (used >= 0.8 && pos > 0.35 && pos < 0.65)) dayType = "WHIPSAW";
  else if (used >= 0.6 && crosses <= 4 && ((pos >= 0.75 && px > vwap) || (pos <= 0.25 && px < vwap))) dayType = pos >= 0.75 ? "TREND UP" : "TREND DOWN";
  else dayType = "RANGE";
  const regime = dayType.startsWith("TREND") ? "trend" : "range";
  const score = trend4h + (px > vwap ? 0.5 : -0.5) + (lean > 0.15 ? 0.5 : lean < -0.15 ? -0.5 : 0);
  const bias = score >= 1 ? "bullish" : score <= -1 ? "bearish" : "neutral";
  return { sym, px, hi, lo, open, pd, adr, used, vwap, crosses, orH, orL, lean, burst, trend4h, e200, pos, dayType, regime, bias,
    wOpen: w1 && w1[0] ? w1[0].o : null, perp, gam };
}

// ---- what to do, in words
function action(r) {
  const up = r.dayType === "TREND UP", dn = r.dayType === "TREND DOWN";
  if (up) return { short: "go with it", txt: `It's trending up, so I'd only buy pullbacks: VWAP ${fmt(r.vwap)} holding, or a break and hold above ${fmt(r.hi)}. No shorts until VWAP is lost.` };
  if (dn) return { short: "go with it", txt: `It's trending down, so I'd only sell bounces: VWAP ${fmt(r.vwap)} capping, or a break and hold below ${fmt(r.lo)}. No longs until VWAP is reclaimed.` };
  if (r.dayType === "QUIET") return { short: "wait", txt: `Only ${Math.round(r.used * 100)}% of a normal day's range is used, so a bigger move can still come. I'd wait for a break of ${fmt(r.hi)} or ${fmt(r.lo)} and trade the hold, not the first poke.` };
  const edgeHi = r.pos >= 0.85, edgeLo = r.pos <= 0.15;
  if (edgeHi) return { short: "edge: watch", txt: `Price is at the top of the box. In a ${r.dayType.toLowerCase()} day I'd fade a rejection at ${fmt(r.hi)} back toward VWAP ${fmt(r.vwap)}, and only chase if it holds above.` };
  if (edgeLo) return { short: "edge: watch", txt: `Price is at the bottom of the box. In a ${r.dayType.toLowerCase()} day I'd buy ${fmt(r.lo)} holding, aiming for VWAP ${fmt(r.vwap)}, and only short if it breaks and stays below.` };
  return { short: "stand aside", txt: `I'm standing aside in the ${r.pos >= 0.5 ? "upper" : "lower"} middle of the box and will fade only at an edge: a rejection at ${fmt(r.hi)}, or ${fmt(r.lo)} holding.` };
}

function levelsOf(r) {   // the levels that matter, highest first, deduped (within 0.1%)
  const L = [r.hi, r.lo, r.vwap, r.orH, r.orL, r.pd && r.pd.h, r.pd && r.pd.l, r.open, r.wOpen, r.gam && r.gam.flip]
    .filter(v => v != null && isFinite(v) && Math.abs(v - r.px) <= Math.max(1.5 * r.adr, 1.2 * (r.hi - r.lo))).sort((a, b) => b - a);
  const out = []; for (const v of L) if (!out.length || Math.abs(out[out.length - 1] / v - 1) > 0.001) out.push(v);
  return out.slice(0, 9);
}

function coinBlock(r, name) {
  const a = action(r), g = r.gam, f = r.perp || {};
  const where = r.px >= r.hi * 0.999 ? `at the day high ${fmt(r.hi)}` : r.px <= r.lo * 1.001 ? `at the day low ${fmt(r.lo)}` :
    r.orH != null && r.px > r.orH ? `above the ${fmt(r.orH)} US-open range high, under the ${fmt(r.hi)} day high` :
    r.orL != null && r.px < r.orL ? `below the ${fmt(r.orL)} US-open range low, above the ${fmt(r.lo)} day low` :
    `${r.px > r.vwap ? "above" : "below"} VWAP ${fmt(r.vwap)}, between the ${fmt(r.lo)} low and ${fmt(r.hi)} high`;
  const bits = [];
  if (g) bits.push(`Options gamma is ${g.net >= 0 ? "positive (dealers damp moves)" : "negative (dealers chase moves)"}${g.flip ? `, flipping near ${fmt(g.flip)}` : ""}${g.callWall ? `, call wall ${fmt(g.callWall)}` : ""}${g.putWall ? `, put wall ${fmt(g.putWall)}` : ""}`);
  bits.push(`the 30-minute lean is ${r.lean >= 0 ? "+" : "−"}${Math.abs(r.lean).toFixed(2)}`);
  bits.push(`${Math.round(r.used * 100)}% of the 14-day range is used`);
  if (r.crosses) bits.push(`VWAP crossed ${r.crosses}× today`);
  const pos = [f.funding != null ? `funding ${f.funding >= 0 ? "+" : ""}${f.funding.toFixed(3)}%` : null, f.oiChg != null ? `open interest ${sgn(f.oiChg)}% in 24h` : null].filter(Boolean).join(", ");
  const burst = r.burst ? ` ${r.burst > 0 ? "Buyers" : "Sellers"} hit the market hard in the last minute, but that is one minute and not a trend.` : "";
  const trend = r.trend4h > 0 ? "4h trend up (above EMA 200)" : r.trend4h < 0 ? "4h trend down (below EMA 200)" : "4h trend mixed";
  return `<b>${name}</b> · regime ${r.regime} · bias ${r.bias} · day type ${r.dayType} · <b>${a.short}</b>\n` +
    `levels ${levelsOf(r).map(v => fmt(v, r.px)).join(" · ")}\n` +
    `${esc(name)} is at ${fmt(r.px)}, ${where}. ${bits.join(", ")}. ${trend}${pos ? `; ${pos}` : ""}. ${a.txt}${burst}`;
}

async function altsBlock(btc) {
  const rows = await jget(`${SPOT}/ticker/24hr`);
  const top = rows.filter(t => t.symbol.endsWith("USDT") && +t.count > 0).map(t => ({ b: t.symbol.slice(0, -4), qv: +t.quoteVolume, ch: +t.priceChangePercent, px: +t.lastPrice, w: +t.weightedAvgPrice }))
    .filter(t => !STABLE.has(t.b) && !LEV.test(t.b) && !isTradFi(t.b)).sort((a, b) => b.qv - a.qv).slice(0, 50);
  const b = top.find(t => t.b === "BTC"), alts = top.filter(t => t.b !== "BTC" && t.b !== "ETH");
  if (!b || alts.length < 5) return null;
  const rel = alts.map(t => ({ ...t, rel: t.ch - b.ch })).sort((x, y) => y.rel - x.rel);
  const above = alts.filter(t => t.px > t.w).length, beat = rel.filter(t => t.rel > 0).length, n = alts.length;
  const read = beat >= n * 0.65 ? "alts are outperforming BTC (risk-on)" : beat <= n * 0.35 ? "alts are lagging BTC (risk-off, BTC-only day)" : "alts are mixed vs BTC";
  const tip = beat <= n * 0.35 && btc.trend4h <= 0 ? " Alt longs are the weakest bet here: only the strongest names, and only at support." :
    beat >= n * 0.65 && btc.dayType !== "WHIPSAW" ? " Alt longs on pullbacks have the wind behind them." : "";
  const nm = a => a.map(t => `${esc(t.b)} ${sgn(t.rel)}`).join(", ");
  return { above, n, beat, txt: `<b>ALTS</b> (top ${n} by volume, vs BTC over 24h)\nStrongest ${nm(rel.slice(0, 3))} · weakest ${nm(rel.slice(-3).reverse())}\n${above} of ${n} are above their 24h VWAP and ${beat} are beating BTC, so ${read}.${tip}` };
}

// ---- big money on BTC: the Coinbase premium (US buyers) and the US spot ETF flows
// Premium = Coinbase BTC-USD vs Binance BTC-USDT, adjusted for USDT's own price on Coinbase. Above +0.05%: US buyers
// paying up; below −0.05%: US selling. Averages over the last hour and day from 5-minute closes.
async function cbPremium() {
  const CB = "https://api.exchange.coinbase.com/products";
  const [cb, bin, usdt] = await Promise.all([
    jget(`${CB}/BTC-USD/candles?granularity=300`),                                  // newest first: [time, low, high, open, close, vol]
    jget(`${SPOT}/klines?symbol=BTCUSDT&interval=5m&limit=300`),
    opt(jget(`${CB}/USDT-USD/ticker`).then(t => +t.price))]);
  const u = usdt > 0.97 && usdt < 1.03 ? usdt : 1, b = new Map(bin.map(x => [Math.floor(+x[0] / 1000), +x[4]]));
  const pts = cb.map(x => [+x[0], +x[4]]).filter(([t]) => b.has(t)).map(([t, c]) => [t, (c / (b.get(t) * u) - 1) * 100]).sort((x, y) => x[0] - y[0]);
  if (pts.length < 12) return null;
  const avg = n => { const a = pts.slice(-n); return a.reduce((s, p) => s + p[1], 0) / a.length; };
  return { now: pts[pts.length - 1][1], h1: avg(12), d1: avg(288) };
}
// Farside's daily table (US$ millions, outflows in brackets): the latest day and the last 5 trading days
async function etfFlows(coin) {
  const url = coin === "ETH" ? "https://farside.co.uk/ethereum-etf-flow/" : "https://farside.co.uk/btc/";
  let html;
  if (MOCK) html = await MOCK(url);
  else { const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36" } }); if (!r.ok) throw new Error(r.status + " " + url); html = await r.text(); }
  const num = t => { t = t.replace(/,/g, "").trim(); if (!t || t === "-") return null; const m = /^\((.+)\)$/.exec(t); const v = parseFloat(m ? m[1] : t); return isFinite(v) ? (m ? -v : v) : null; };
  const rows = [];
  for (const tr of String(html).split(/<\/tr>/i)) {
    const cells = [...tr.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(m => m[1].replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").trim());
    if (cells.length < 3 || !/^\d{1,2} [A-Z][a-z]{2} \d{4}$/.test(cells[0])) continue;
    const tot = num(cells[cells.length - 1]); if (tot == null) continue;
    rows.push({ date: cells[0], tot });
  }
  if (!rows.length) return null;
  const last = rows[rows.length - 1], wk = rows.slice(-5).reduce((a, r) => a + r.tot, 0);
  let streak = 0; for (let i = rows.length - 1; i >= 0 && Math.sign(rows[i].tot) === Math.sign(last.tot) && last.tot !== 0; i--) streak++;
  return { date: last.date, last: last.tot, wk, streak };
}
function bigMoneyBlock(prem, btcEtf, ethEtf) {
  const L = [];
  if (prem) {
    const read = prem.h1 >= 0.05 ? "US buyers paying up (bullish)" : prem.h1 <= -0.05 ? "US selling, Coinbase at a discount (bearish)" : "neutral";
    L.push(`Coinbase premium ${prem.now >= 0 ? "+" : ""}${prem.now.toFixed(3)}% (1h avg ${prem.h1 >= 0 ? "+" : ""}${prem.h1.toFixed(3)}%, 24h ${prem.d1 >= 0 ? "+" : ""}${prem.d1.toFixed(3)}%): ${read}`);
  }
  const m = v => `${v < 0 ? "−" : "+"}$${Math.abs(v) >= 1000 ? (Math.abs(v) / 1000).toFixed(2) + "B" : Math.abs(v).toFixed(0) + "M"}`;
  for (const [n, e] of [["BTC", btcEtf], ["ETH", ethEtf]]) if (e)
    L.push(`${n} ETFs ${e.date}: ${m(e.last)} · last 5 days ${m(e.wk)}${e.streak >= 3 ? ` · ${e.streak} ${e.last > 0 ? "inflow" : "outflow"} days in a row` : ""}`);
  return L.length ? `<b>BIG MONEY</b>\n${L.join("\n")}` : null;
}

async function send(html) {
  if (!TOKEN || !CHAT) { console.log("\n[dry run, no Telegram secrets]\n" + html.replace(/<[^>]+>/g, "")); return true; }
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: CHAT, text: html, parse_mode: "HTML", disable_web_page_preview: true }) });
      const j = await r.json(); if (j.ok) return true; console.error("Telegram said:", j.description);
      if (r.status !== 429) return false; await new Promise(res => setTimeout(res, ((j.parameters && j.parameters.retry_after) || 3) * 1000));
    } catch (e) { console.error("Telegram send failed:", e.message); await new Promise(res => setTimeout(res, 2000)); }
  }
  return false;
}

(async () => {
  const [btc, eth] = await Promise.all([readCoin("BTCUSDT", true), opt(readCoin("ETHUSDT", true))]);
  const [alts, prem, btcEtf, ethEtf] = await Promise.all([opt(altsBlock(btc)), opt(cbPremium()), opt(etfFlows("BTC")), opt(etfFlows("ETH"))]);
  const big = bigMoneyBlock(prem, btcEtf, ethEtf);
  const head = `🧭 <b>CRYPTO REGIME CHECK ${clock(NOW())}</b> · BTC ${btc.regime} · bias ${btc.bias} · day type ${btc.dayType} · ${action(btc).short}`;
  const msg = [head, coinBlock(btc, "BTC"), eth ? coinBlock(eth, "ETH") : null, big, alts ? alts.txt : null].filter(Boolean).join("\n\n");
  fs.writeFileSync(path.join(__dirname, "regime.json"), JSON.stringify({ t: NOW(), btc: { regime: btc.regime, bias: btc.bias, dayType: btc.dayType, action: action(btc).short, px: btc.px, hi: btc.hi, lo: btc.lo, vwap: btc.vwap, lean: +btc.lean.toFixed(3), used: +btc.used.toFixed(2), gamma: btc.gam ? Math.sign(btc.gam.net) : null },
    eth: eth ? { regime: eth.regime, bias: eth.bias, dayType: eth.dayType } : null, alts: alts ? { above: alts.above, beat: alts.beat, n: alts.n } : null,
    premium: prem ? +prem.h1.toFixed(4) : null, etf: btcEtf ? { date: btcEtf.date, last: btcEtf.last, wk: +btcEtf.wk.toFixed(1) } : null }, null, 1));
  console.log((await send(msg)) ? "Regime check sent." : "Regime check could not be sent.");
})().catch(e => { console.error("Regime check failed:", e.message); process.exit(1); });
