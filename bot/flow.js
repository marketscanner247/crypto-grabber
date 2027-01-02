// Futures flow for one coin, for the alert messages: open interest and price change over 5m / 15m / 1h / 24h,
// a plain-English read of the two together, RSI on 15m / 1h / 4h / 1d, and the long/short account ratio.
// Binance futures first, Bybit if Binance can't be reached. Cached per process for 2 minutes.
//   price ↑ + OI ↑  new longs: the move up has fuel          price ↑ + OI ↓  shorts covering: a squeeze, often fades
//   price ↓ + OI ↑  new shorts: the move down has fuel       price ↓ + OI ↓  long flush: often near the end of the drop
// Messages carry a marker (token(sym, dir)); resolve(html) swaps it for the block just before sending.
"use strict";
const path = require("path");
const MOCK = process.env.CG_FLOW_MOCK ? require(path.resolve(process.env.CG_FLOW_MOCK)) : null;
const BF = "https://fapi.binance.com", BY = "https://api.bybit.com/v5/market";
const NOW = () => +process.env.MOCK_NOW || Date.now();
const cache = new Map();
let prefer = null;   // "binance" | "bybit", whichever worked last

async function jget(url, ms = 6000) {
  if (MOCK) { const v = await MOCK(url); if (v == null) throw new Error("no data " + url); return v; }
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try { const r = await fetch(url, { signal: c.signal }); if (!r.ok) throw new Error(r.status + " " + url); return await r.json(); }
  finally { clearTimeout(t); }
}
function rsi(cl, n = 14) {
  if (cl.length < n + 2) return null;
  let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = cl[i] - cl[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= n; l /= n;
  for (let i = n + 1; i < cl.length; i++) { const d = cl[i] - cl[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
// change from the value `steps` 5-minute bars ago to the latest
const chg = (a, steps) => a.length > steps && a[a.length - 1 - steps] > 0 ? (a[a.length - 1] / a[a.length - 1 - steps] - 1) * 100 : null;
const opt = p => p.catch(() => null);
// the coin's own 4h trend: +1 close above its EMA 50, −1 below
function trendOf(cl) { if (!cl || cl.length < 60) return 0; const k = 2 / 51; let e = cl[0]; for (let i = 1; i < cl.length; i++) e = cl[i] * k + e * (1 - k); return Math.sign(cl[cl.length - 1] - e); }

async function viaBinance(sym) {
  const k = iv => jget(`${BF}/fapi/v1/klines?symbol=${sym}&interval=${iv}&limit=${iv === "5m" ? 289 : 120}`).then(r => r.map(x => +x[4]));
  const ls = p => opt(jget(`${BF}/futures/data/globalLongShortAccountRatio?symbol=${sym}&period=${p}&limit=1`).then(r => +r[r.length - 1].longShortRatio));
  // Binance's biggest futures accounts: their long/short position ratio now vs 4 hours ago
  const top = opt(jget(`${BF}/futures/data/topLongShortPositionRatio?symbol=${sym}&period=1h&limit=5`).then(r => r.length >= 2 ? [+r[0].longShortRatio, +r[r.length - 1].longShortRatio] : null));
  const [oi, p5, c15, c1h, c4h, c1d, l5, l15, l1h, l1d, tp] = await Promise.all([
    jget(`${BF}/futures/data/openInterestHist?symbol=${sym}&period=5m&limit=289`).then(r => r.map(x => +x.sumOpenInterestValue)),
    k("5m"), k("15m"), k("1h"), k("4h"), k("1d"), ls("5m"), ls("15m"), ls("1h"), ls("1d"), top]);
  return { oi, p5, rsi: [rsi(c15), rsi(c1h), rsi(c4h), rsi(c1d)], ls: [l5, l15, l1h, l1d], top: tp, tr4: trendOf(c4h) };
}
async function viaBybit(sym) {
  const k = iv => jget(`${BY}/kline?category=linear&symbol=${sym}&interval=${iv}&limit=${iv === "5" ? 289 : 120}`).then(r => r.result.list.map(x => +x[4]).reverse());
  const ls = p => opt(jget(`${BY}/account-ratio?category=linear&symbol=${sym}&period=${p}&limit=1`).then(r => { const x = r.result.list[0]; return +x.buyRatio / +x.sellRatio; }));
  // Bybit's 5-minute open interest goes back 200 bars (~16.7h): the 24h change comes from the hourly series
  const [oi5, oi1h, p5, c15, c1h, c4h, c1d, l5, l15, l1h, l1d] = await Promise.all([
    jget(`${BY}/open-interest?category=linear&symbol=${sym}&intervalTime=5min&limit=200`).then(r => r.result.list.map(x => +x.openInterest).reverse()),
    opt(jget(`${BY}/open-interest?category=linear&symbol=${sym}&intervalTime=1h&limit=25`).then(r => r.result.list.map(x => +x.openInterest).reverse())),
    k("5"), k("15"), k("60"), k("240"), k("D"), ls("5min"), ls("15min"), ls("1h"), ls("1d")]);
  return { oi: oi5, oi24: oi1h ? chg(oi1h, 24) : null, p5, rsi: [rsi(c15), rsi(c1h), rsi(c4h), rsi(c1d)], ls: [l5, l15, l1h, l1d], tr4: trendOf(c4h) };
}

async function get(sym) {
  sym = String(sym || "").toUpperCase(); if (!/USDT$/.test(sym)) sym += "USDT";
  const c = cache.get(sym); if (c && NOW() - c.t < 120000) return c.v;
  const order = prefer === "bybit" ? [viaBybit, viaBinance] : [viaBinance, viaBybit];
  let raw = null;
  for (const f of order) { try { raw = await f(sym); prefer = f === viaBybit ? "bybit" : "binance"; break; } catch (e) { /* try the other */ } }
  if (!raw) { cache.set(sym, { t: NOW(), v: null }); return null; }
  const W = [1, 3, 12, 288];   // 5m, 15m, 1h, 24h in 5-minute bars
  const v = { sym, tr4: raw.tr4 || 0, top: raw.top || null, whale: whaleOf(sym), oi: W.map((w, i) => i === 3 && raw.oi24 != null ? raw.oi24 : chg(raw.oi, w)), px: W.map(w => chg(raw.p5, w)), rsi: raw.rsi, ls: raw.ls };
  cache.set(sym, { t: NOW(), v }); return v;
}

// 🐋 large market orders from bot/whales.js (the always-on tracker): net $ over the last hour and 15 minutes
function whaleOf(sym) {
  let j; try { j = JSON.parse(require("fs").readFileSync(path.join(__dirname, "whales.json"), "utf8")); } catch (e) { return null; }
  if (!j || NOW() - j.t > 3 * 6e4) return null;
  const c = j.coins && j.coins[sym]; if (!c) return null;
  const m0 = Math.floor(NOW() / 6e4), sum = n => { let b = 0, s = 0, nb = 0, ns = 0; for (let m = m0 - n + 1; m <= m0; m++) { const x = c.m[m]; if (x) { b += x[0]; s += x[1]; nb += x[2]; ns += x[3]; } } return { b, s, nb, ns, net: b - s }; };
  return { thr: c.thr, h1: sum(60), m15: sum(15), h4: sum(240) };
}
const usd = v => { const a = Math.abs(v), s = v < 0 ? "−" : "+"; return a >= 1e9 ? `${s}$${(a / 1e9).toFixed(1)}B` : a >= 1e6 ? `${s}$${(a / 1e6).toFixed(1)}M` : `${s}$${(a / 1e3).toFixed(0)}K`; };
function whaleLine(v, dir) {
  const w = v.whale, t = v.top, bits = [];
  let lean = 0;
  if (w && w.h1.nb + w.h1.ns > 0) {
    const tot = w.h1.b + w.h1.s, side = w.h1.net > 0 ? "bought" : "sold";
    bits.push(`net ${usd(w.h1.net).replace(/^[+−]/, "")} ${side} in 1h (${w.h1.nb + w.h1.ns} large orders ≥$${w.thr / 1e3}K: ${w.h1.nb} buy${w.h1.nb === 1 ? "" : "s"}, ${w.h1.ns} sell${w.h1.ns === 1 ? "" : "s"}) · 15m ${usd(w.m15.net)} · 4h ${usd(w.h4.net)}`);
    if (tot > 0 && Math.abs(w.h1.net) / tot >= 0.2) lean += w.h1.net > 0 ? 1 : -1;
  } else if (w) bits.push(`no large orders in the last hour (≥$${w.thr / 1e3}K)`);
  if (t) {
    const [a, b] = t, ch = a > 0 ? b / a - 1 : 0;
    bits.push(`top traders ${a.toFixed(2)} → ${b.toFixed(2)} in 4h${ch >= 0.05 ? " (adding longs)" : ch <= -0.05 ? " (adding shorts)" : ""}`);
    if (Math.abs(ch) >= 0.05) lean += ch > 0 ? 1 : -1;
  }
  if (!bits.length) return "";
  const fit = !dir || !lean ? "" : (lean > 0) === (dir === "long") ? ` ✓ fits this ${dir}` : ` ✗ whales leaning ${lean > 0 ? "long" : "short"}, against this ${dir}`;
  return `🐋 Whales: ${bits.join(" · ")}${fit}`;
}
// the read of price and open interest together, on the 1h (15m if the hour is flat)
function readOf(v) {
  for (const i of [2, 1]) {
    const p = v.px[i], o = v.oi[i]; if (p == null || o == null) continue;
    const pm = i === 2 ? 0.5 : 0.3, om = i === 2 ? 1 : 0.5; if (Math.abs(p) < pm || Math.abs(o) < om) continue;
    const tf = i === 2 ? "1h" : "15m";
    if (p > 0 && o > 0) return { k: "newLongs", tf, txt: "🟢 new longs opening: the move up has fuel" };
    if (p > 0 && o < 0) return { k: "squeeze", tf, txt: "🟠 shorts covering: a squeeze, these often fade" };
    if (p < 0 && o > 0) return { k: "newShorts", tf, txt: "🔴 new shorts opening: the move down has fuel" };
    return { k: "flush", tf, txt: "🟣 long flush: longs closing, often near the end of the drop" };
  }
  return null;
}
const fit = (k, dir) => !dir ? "" : dir === "long" ? (k === "flush" || k === "newLongs" ? " ✓ fits this long" : k === "newShorts" ? " ✗ against this long (sellers still adding)" : k === "squeeze" ? " ✗ late for a long (squeezes often fade)" : "")
  : (k === "squeeze" || k === "newShorts" ? " ✓ fits this short" : k === "newLongs" ? " ✗ against this short (buyers still adding)" : k === "flush" ? " ✗ late for a short (the drop may be ending)" : "");
const pc = v => v == null ? "–" : Math.abs(v) < 0.05 ? "0.0%" : `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;

// Plain-English verdict: each signal votes for (✓) or against (✗) the trade; neutral signals stay out.
// One summary line plus at most 3 short reasons, strongest first. Pump-watch (no direction) gets a one-line read.
function votes(v, dir) {
  const L = [], long = dir === "long", sd = long ? 1 : -1;
  const r = readOf(v);
  if (r) {
    const m = { newLongs: [1, "new buyers are piling in"], squeeze: [0, "shorts are closing (a squeeze)"], newShorts: [-1, "new sellers are piling in"], flush: [0, "longs are bailing out (a flush)"] }[r.k];
    if (r.k === "newLongs" || r.k === "newShorts") L.push({ w: 3, ok: m[0] === sd, txt: m[1] });
    else if (r.k === "flush") L.push({ w: 2, ok: long, txt: long ? "sellers look exhausted (longs already flushed out)" : "the drop may be ending (longs already flushed out)" });
    else L.push({ w: 2, ok: !long, txt: long ? "the rise is shorts covering, these often fade" : "the rise is shorts covering, these often fade" });
  }
  const r4 = v.rsi[2], r1 = v.rsi[1];
  if (r4 != null && r4 >= 75) L.push({ w: 2, ok: !long, txt: `price is stretched high (4h RSI ${Math.round(r4)})` });
  else if (r4 != null && r4 <= 25) L.push({ w: 2, ok: long, txt: `price is stretched low (4h RSI ${Math.round(r4)})` });
  else if (r1 != null && r1 >= 75) L.push({ w: 1, ok: !long, txt: `price is stretched high (1h RSI ${Math.round(r1)})` });
  else if (r1 != null && r1 <= 25) L.push({ w: 1, ok: long, txt: `price is stretched low (1h RSI ${Math.round(r1)})` });
  const w = v.whale, t = v.top;
  let wl = 0, wtxt = "";
  if (w && w.h1.b + w.h1.s > 0 && Math.abs(w.h1.net) / (w.h1.b + w.h1.s) >= 0.2) { wl = Math.sign(w.h1.net); wtxt = `big orders ${usd(w.h1.net).replace(/^[+−]/, "")} net ${wl > 0 ? "buying" : "selling"} in the last hour`; }
  else if (t && t[0] > 0 && Math.abs(t[1] / t[0] - 1) >= 0.05) { wl = t[1] > t[0] ? 1 : -1; wtxt = `top traders adding ${wl > 0 ? "longs" : "shorts"}`; }
  if (wl) L.push({ w: 2, ok: wl === sd, txt: wtxt });
  const ls = v.ls[2] ?? v.ls[0];
  if (ls != null && ls >= 1.8) L.push({ w: 1, ok: !long, txt: "most traders are already long (crowded)" });
  else if (ls != null && ls <= 0.6) L.push({ w: 1, ok: long, txt: "most traders are already short (crowded)" });
  return L.sort((a, b) => b.w - a.w);
}
function block(v, dir) {
  if (!v) return "";
  if (!dir) { const r = readOf(v); return r ? `📊 ${r.txt.replace(/^\S+ /, "")}` : ""; }
  const L = votes(v, dir); if (!L.length) return "";   // nothing notable: leave the check out
  const yes = L.filter(x => x.ok).length, no = L.length - yes;
  const head = no === 0 ? "🟢 Market check: supports this trade" : yes === 0 ? "🔴 Market check: against this trade" : yes > no ? `🟢 Market check: mostly supports (${yes} for, ${no} against)` : yes < no ? `🟠 Market check: mostly against (${yes} for, ${no} against)` : `🟡 Market check: mixed (${yes} for, ${no} against)`;
  return [`<b>${head}</b>`, ...L.slice(0, 3).map(x => `${x.ok ? "✓" : "✗"} ${x.txt[0].toUpperCase()}${x.txt.slice(1)}`)].join("\n");
}

// the marker starts with its own line break, so it never shares a line another step rewrites (e.g. "Price now:")
const MARK = /\n\u2063FLOW\|([A-Z0-9]+)\|(long|short|)\u2063/g;
const token = (sym, dir) => `\n\u2063FLOW|${String(sym || "").toUpperCase().replace(/[^A-Z0-9]/g, "")}|${dir === "long" || dir === "short" ? dir : ""}\u2063`;
// swap every marker for its block; anything not ready within `ms` is dropped so a slow API never delays an alert much
async function resolve(html, ms = 8000) {
  html = String(html); const m = [...html.matchAll(MARK)]; if (!m.length) return html;
  const out = await Promise.all(m.map(x => Promise.race([get(x[1]).then(v => block(v, x[2])).catch(() => ""), new Promise(r => setTimeout(() => r(""), ms))])));
  let i = 0; return html.replace(MARK, () => { const b = out[i++]; return b ? "\n\n" + b : ""; });   // a blank line before the market check
}
// Should a new setup be held back? Yes when the market check is fully against it (with a strong reason), or when
// the coin's own 4h trend runs the other way AND open interest shows the other side piling in.
// 15m setups also need the coin's own 4h trend on their side (the fast-trend backtests' best filter).
async function veto(sym, dir, tf) {
  if (dir !== "long" && dir !== "short") return null;
  let v; try { v = await Promise.race([get(sym), new Promise(r => setTimeout(() => r(null), 8000))]); } catch (e) { return null; }
  if (!v) return null;
  const L = votes(v, dir), sd = dir === "long" ? 1 : -1, r = readOf(v);
  const piling = r && (dir === "short" ? r.k === "newLongs" : r.k === "newShorts");
  if (v.tr4 === -sd && piling) return `4h trend is ${sd > 0 ? "down" : "up"} and new ${sd > 0 ? "sellers" : "buyers"} are piling in`;
  if (L.length && L.every(x => !x.ok) && L.some(x => x.w >= 2)) return `market check against: ${L.map(x => x.txt).join("; ")}`;
  return null;
}
// 15m / 1h setups against the coin's own 4h trend are sent as quick scalps (1R target, half size) instead of normal trades
async function scalpWhy(sym, dir, tf) {
  if (tf !== "15m" && tf !== "1h") return null;
  let v; try { v = await Promise.race([get(sym), new Promise(r => setTimeout(() => r(null), 8000))]); } catch (e) { return null; }
  if (!v || !v.tr4) return null;
  const sd = dir === "long" ? 1 : -1;
  return v.tr4 === -sd ? `against the coin's 4h ${sd > 0 ? "downtrend" : "uptrend"}` : null;
}
module.exports = { get, block, readOf, token, resolve, veto, scalpWhy };
