// 🎯 Algorithm search for a HIGH WIN RATE that still makes money after costs (1h and 4h).
// Strategies (both directions, mirrored for shorts):
//   RSI2    Connors-style dip in a trend: close beyond EMA 200 with the trend, RSI(2) < 10 → buy; exit on a close back above EMA 5
//   BBFADE  close below the lower Bollinger band (20, 2) while above EMA 200 → buy; exit at the middle band
//   EMAPB   EMAs stacked 20 > 50 > 200, price dips to EMA 20 and closes back above with a green candle → buy
//   RANGE   no trend (ADX 14 < 20): a poke below the 20-candle low that closes back inside → buy; exit mid-range
//   BRKOUT  close above the 55-candle high with the trend (the low-win-rate, big-winner kind, for comparison)
// Stops: 1.5 / 2.5 / 4 × ATR(14). Exits: the strategy's own exit, or a fixed target at 0.5R / 1R. Time stop: 24 candles.
// Costs 0.14% of position per round trip. Each result is split in time: first two-thirds (where you'd tune) vs the
// last third (unseen), so a rule only counts if it holds up in both.
// Publishes data/algobt-report.txt and a Telegram summary. Run by the live watcher on data/algobt-request.json.
"use strict";
const fs = require("fs"), path = require("path");
const MOCK = process.env.CG_FAST_MOCK ? require(path.resolve(process.env.CG_FAST_MOCK)) : null;
let REQ = {}; try { REQ = JSON.parse(process.env.FAST_REQ || "{}"); } catch (e) {}
const TOP = +(REQ.top || 30), D1H = +(REQ.days1h || 365), D4H = +(REQ.days4h || 730), COST = 0.0014;
const TOKEN = process.env.TELEGRAM_TOKEN || "", CHAT = process.env.TELEGRAM_CHAT_ID || "";
const GH_TOKEN = process.env.CG_GITHUB_TOKEN || "", GH_REPO = process.env.CG_GITHUB_REPO || "marketscanner247/crypto-grabber";
const STABLE = /^(USDC|USDE|FDUSD|TUSD|DAI|USD1|RLUSD|PYUSD|BUSD|EUR|XUSD|USDD)$/, GOLD = /^(PAXG|XAUT|XAU)$/;
const NOW = +process.env.MOCK_NOW || Date.now(), log = (...a) => console.log(new Date().toISOString(), ...a), sleep = ms => new Promise(r => setTimeout(r, ms));

async function jget(url) {
  if (MOCK) { const v = await MOCK(url); if (v == null) throw new Error("mock: no data " + url); return v; }
  for (let i = 0; i < 3; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(15000) }); if (r.status === 429 || r.status === 418) { await sleep(30000); continue; } if (!r.ok) throw new Error(r.status + " " + url); return await r.json(); }
    catch (e) { if (i === 2) throw e; await sleep(2000); }
  }
}
let SRC = "binance";
const IVMS = { "1h": 36e5, "4h": 144e5 };
async function klines(sym, iv, days) {
  const ms = IVMS[iv], end = Math.floor(NOW / ms) * ms, out = []; let t = end - days * 864e5;
  while (t < end) {
    let rows;
    if (SRC === "binance") rows = (await jget(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=${iv}&startTime=${t}&limit=1500`)).map(x => [+x[0], +x[1], +x[2], +x[3], +x[4]]);
    else { const j = await jget(`https://api.bybit.com/v5/market/kline?category=linear&symbol=${sym}&interval=${iv === "1h" ? "60" : "240"}&start=${t}&end=${Math.min(end, t + 999 * ms)}&limit=1000`); rows = j.result.list.map(x => [+x[0], +x[1], +x[2], +x[3], +x[4]]).reverse(); }
    rows = rows.filter(r => r[0] < end); if (!rows.length) break;
    for (const r of rows) if (!out.length || r[0] > out[out.length - 1][0]) out.push(r);
    t = rows[rows.length - 1][0] + ms; if (!MOCK) await sleep(130);
  }
  return { t: out.map(r => r[0]), o: out.map(r => r[1]), h: out.map(r => r[2]), l: out.map(r => r[3]), c: out.map(r => r[4]) };
}
async function universe() {
  try { return (await jget("https://fapi.binance.com/fapi/v1/ticker/24hr")).filter(x => /USDT$/.test(x.symbol)).map(x => ({ sym: x.symbol, vol: +x.quoteVolume })); }
  catch (e) { log("Binance futures unavailable, using Bybit:", e.message); SRC = "bybit"; return (await jget("https://api.bybit.com/v5/market/tickers?category=linear")).result.list.filter(x => /USDT$/.test(x.symbol)).map(x => ({ sym: x.symbol, vol: +x.turnover24h })); }
}

// ---- indicators
const ema = (a, n) => { const k = 2 / (n + 1), o = [a[0]]; for (let i = 1; i < a.length; i++) o[i] = a[i] * k + o[i - 1] * (1 - k); return o; };
const sma = (a, n) => { const o = new Array(a.length).fill(NaN); let s = 0; for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) o[i] = s / n; } return o; };
function stdev(a, n, m) { const o = new Array(a.length).fill(NaN); for (let i = n - 1; i < a.length; i++) { let v = 0; for (let k = i - n + 1; k <= i; k++) v += (a[k] - m[i]) ** 2; o[i] = Math.sqrt(v / n); } return o; }
function rsi(c, n) { const o = new Array(c.length).fill(NaN); let g = 0, l = 0; for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0); if (i <= n) { g += up / n; l += dn / n; if (i === n) o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } } return o; }
function atr(d, n) { const o = new Array(d.c.length).fill(NaN); let s = 0; for (let i = 1; i < d.c.length; i++) { const tr = Math.max(d.h[i] - d.l[i], Math.abs(d.h[i] - d.c[i - 1]), Math.abs(d.l[i] - d.c[i - 1])); if (i <= n) { s += tr; if (i === n) o[i] = s / n; } else o[i] = (o[i - 1] * (n - 1) + tr) / n; } return o; }
function adx(d, n) {
  const N = d.c.length, o = new Array(N).fill(NaN); let tr = 0, pd = 0, md = 0, ax = NaN, cnt = 0;
  for (let i = 1; i < N; i++) {
    const up = d.h[i] - d.h[i - 1], dn = d.l[i - 1] - d.l[i], t = Math.max(d.h[i] - d.l[i], Math.abs(d.h[i] - d.c[i - 1]), Math.abs(d.l[i] - d.c[i - 1]));
    const p = up > dn && up > 0 ? up : 0, m = dn > up && dn > 0 ? dn : 0;
    if (i <= n) { tr += t; pd += p; md += m; continue; }
    tr = tr - tr / n + t; pd = pd - pd / n + p; md = md - md / n + m;
    const pdi = 100 * pd / tr, mdi = 100 * md / tr, dx = pdi + mdi > 0 ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0;
    if (cnt < n) { ax = isNaN(ax) ? dx / n : ax + dx / n; cnt++; if (cnt === n) o[i] = ax; } else { ax = (ax * (n - 1) + dx) / n; o[i] = ax; }
  }
  return o;
}

// FIBxx: in a trend, after an impulse of 4+ ATR within the last 60 candles, the FIRST pullback to that retracement level
// that closes back on the trend side → enter. CTLxx: the same rule at non-Fibonacci levels, as a control: if Fibonacci
// levels are special they should beat these.
const FIBS = { FIB38: 0.382, FIB50: 0.5, FIB62: 0.618, FIB79: 0.786, CTL45: 0.45, CTL56: 0.56, CTL70: 0.70 };
// 8/20/200 EMAs: X820 = EMA 8 crosses EMA 20 on the EMA 200's side; PB20 = stacked 8 > 20 > 200, price dips to EMA 20
// and closes back above; PB8 = same but only a dip to EMA 8 (strong trends). Own exit: close back through EMA 20.
const E820 = ["X820", "PB20", "PB8"];
const STRATS = ["RSI2", "BBFADE", "EMAPB", "RANGE", "BRKOUT", ...Object.keys(FIBS), ...E820], STOPS = [1.5, 2.5, 4], MAXB = 24;
const EXITS_OF = s => FIBS[s] ? ["swing", "0.5R", "1R"] : s === "BRKOUT" || E820.includes(s) ? ["own", "0.5R", "1R", "half1R"] : ["own", "0.5R", "1R"];
const EXITS = ["own", "swing", "0.5R", "1R", "half1R"];
function run(d) {
  const N = d.c.length, c = d.c, e8 = ema(c, 8), e5 = ema(c, 5), e20 = ema(c, 20), e50 = ema(c, 50), e200 = ema(c, 200), r2 = rsi(c, 2), A = atr(d, 14), X = adx(d, 14);
  const bm = sma(c, 20), bs = stdev(c, 20, bm), T = [], busy = {};
  for (let i = 210; i < N - 1; i++) {
    const sig = [];
    const tr = Math.sign(c[i] - e200[i]);
    if (tr === 1 && r2[i] < 10) sig.push(["RSI2", 1]); if (tr === -1 && r2[i] > 90) sig.push(["RSI2", -1]);
    if (tr === 1 && c[i] < bm[i] - 2 * bs[i]) sig.push(["BBFADE", 1]); if (tr === -1 && c[i] > bm[i] + 2 * bs[i]) sig.push(["BBFADE", -1]);
    if (e20[i] > e50[i] && e50[i] > e200[i] && d.l[i] <= e20[i] && c[i] > e20[i] && c[i] > d.o[i]) sig.push(["EMAPB", 1]);
    if (e20[i] < e50[i] && e50[i] < e200[i] && d.h[i] >= e20[i] && c[i] < e20[i] && c[i] < d.o[i]) sig.push(["EMAPB", -1]);
    let hh = -Infinity, ll = Infinity, hh55 = -Infinity, ll55 = Infinity;
    for (let k = i - 20; k < i; k++) { hh = Math.max(hh, d.h[k]); ll = Math.min(ll, d.l[k]); }
    for (let k = i - 55; k < i; k++) { hh55 = Math.max(hh55, d.h[k]); ll55 = Math.min(ll55, d.l[k]); }
    if (X[i] < 20 && d.l[i] < ll && c[i] > ll) sig.push(["RANGE", 1]); if (X[i] < 20 && d.h[i] > hh && c[i] < hh) sig.push(["RANGE", -1]);
    if (tr === 1 && c[i] > hh55) sig.push(["BRKOUT", 1]); if (tr === -1 && c[i] < ll55) sig.push(["BRKOUT", -1]);
    // 8 / 20 / 200
    if (e8[i] > e20[i] && e8[i - 1] <= e20[i - 1] && c[i] > e200[i]) sig.push(["X820", 1]);
    if (e8[i] < e20[i] && e8[i - 1] >= e20[i - 1] && c[i] < e200[i]) sig.push(["X820", -1]);
    const up3 = e8[i] > e20[i] && e20[i] > e200[i], dn3 = e8[i] < e20[i] && e20[i] < e200[i];
    if (up3 && d.l[i] <= e20[i] && c[i] > e20[i] && c[i] > d.o[i]) sig.push(["PB20", 1]);
    if (dn3 && d.h[i] >= e20[i] && c[i] < e20[i] && c[i] < d.o[i]) sig.push(["PB20", -1]);
    if (up3 && d.l[i] <= e8[i] && d.l[i] > e20[i] && c[i] > e8[i] && c[i] > d.o[i]) sig.push(["PB8", 1]);
    if (dn3 && d.h[i] >= e8[i] && d.h[i] < e20[i] && c[i] < e8[i] && c[i] < d.o[i]) sig.push(["PB8", -1]);
    // the last impulse: highest high and lowest low of the previous 60 candles, in trend order
    let H = -Infinity, ih = -1, Lo = Infinity, il = -1;
    for (let k = i - 60; k < i; k++) { if (d.h[k] > H) { H = d.h[k]; ih = k; } if (d.l[k] < Lo) { Lo = d.l[k]; il = k; } }
    const swing = {};
    if (H - Lo >= 4 * A[i]) {
      if (tr === 1 && il < ih && i - ih <= 30) { let mn = Infinity; for (let k = ih + 1; k < i; k++) mn = Math.min(mn, d.l[k]);
        for (const [name, r] of Object.entries(FIBS)) { const lev = H - r * (H - Lo); if (mn > lev && d.l[i] <= lev && c[i] > lev && d.l[i] > Lo) { sig.push([name, 1]); swing[name] = H; } } }
      if (tr === -1 && ih < il && i - il <= 30) { let mx = -Infinity; for (let k = il + 1; k < i; k++) mx = Math.max(mx, d.h[k]);
        for (const [name, r] of Object.entries(FIBS)) { const lev = Lo + r * (H - Lo); if (mx < lev && d.h[i] >= lev && c[i] < lev && d.h[i] < H) { sig.push([name, -1]); swing[name] = Lo; } } }
    }
    if (!sig.length || !(A[i] > 0)) continue;
    const mid = (hh + ll) / 2;
    for (const [s, dir] of sig) for (const k of STOPS) for (const ex of EXITS_OF(s)) {
      const key = `${s}|${k}|${ex}|${dir}`; if (busy[key] > i) continue;
      const entry = d.o[i + 1], risk = k * A[i], stop = entry - dir * risk, rp = risk / entry;
      if (rp < 0.002 || rp > 0.15) continue;
      const tgt = ex === "0.5R" ? entry + dir * 0.5 * risk : ex === "1R" || ex === "half1R" ? entry + dir * risk : ex === "swing" ? swing[s] : null;
      if (ex === "swing" && !((tgt - entry) * dir > 0.2 * risk)) continue;   // the old high/low is too close to be a target
      let R = null, j = i + 1, half = false;
      for (; j < N && j <= i + MAXB; j++) {
        if (half) {   // half banked at 1R, stop at entry, the rest trails until a close beyond EMA 20
          if (dir === 1 ? d.l[j] <= entry : d.h[j] >= entry) { R = 0.5; break; }
          if (dir === 1 ? c[j] < e20[j] : c[j] > e20[j]) { R = 0.5 + 0.5 * (c[j] - entry) * dir / risk; break; }
          continue;
        }
        const hitS = dir === 1 ? d.l[j] <= stop : d.h[j] >= stop;
        if (hitS) { R = -1; break; }
        if (ex === "half1R") { if (dir === 1 ? d.h[j] >= tgt : d.l[j] <= tgt) half = true; continue; }
        if (ex === "swing") { if (dir === 1 ? d.h[j] >= tgt : d.l[j] <= tgt) { R = (tgt - entry) * dir / risk; break; } continue; }
        if (tgt != null) { if (dir === 1 ? d.h[j] >= tgt : d.l[j] <= tgt) { R = ex === "0.5R" ? 0.5 : 1; break; } }
        else {   // the strategy's own exit, at the close
          const out = s === "RSI2" ? (dir === 1 ? c[j] > e5[j] : c[j] < e5[j]) : s === "BBFADE" ? (dir === 1 ? c[j] >= bm[j] : c[j] <= bm[j])
            : s === "RANGE" ? (dir === 1 ? c[j] >= mid : c[j] <= mid) : s === "EMAPB" ? (dir === 1 ? c[j] < e50[j] || d.h[j] >= entry + 2 * risk : c[j] > e50[j] || d.l[j] <= entry - 2 * risk)
            : E820.includes(s) ? (dir === 1 ? c[j] < e20[j] : c[j] > e20[j])
            : (dir === 1 ? c[j] < e20[j] : c[j] > e20[j]);
          if (out) { R = s === "EMAPB" && (dir === 1 ? d.h[j] >= entry + 2 * risk : d.l[j] <= entry - 2 * risk) ? 2 : (c[j] - entry) * dir / risk; break; }
        }
      }
      if (R == null) { j = Math.min(N - 1, i + MAXB); R = half ? 0.5 + 0.5 * (c[j] - entry) * dir / risk : (c[j] - entry) * dir / risk; }
      busy[key] = j;
      T.push({ s, k, ex, dir, t: d.t[i + 1], R: R - COST / rp });
    }
  }
  return T;
}

const st = a => { if (!a.length) return null; let eq = 0, pk = 0, dd = 0; for (const x of a) { eq += x.R; pk = Math.max(pk, eq); dd = Math.min(dd, eq - pk); }
  const w = a.filter(x => x.R > 0), gw = w.reduce((s, x) => s + x.R, 0), gl = -a.filter(x => x.R <= 0).reduce((s, x) => s + x.R, 0);
  return { n: a.length, win: w.length / a.length, avg: eq / a.length, pf: gl > 0 ? gw / gl : 99, dd }; };
const f = v => (v >= 0 ? "+" : "") + v.toFixed(2);

(async () => {
  const t0 = Date.now();
  const coins = (await universe()).filter(x => { const b = x.sym.replace(/USDT$/, ""); return !STABLE.test(b) && !GOLD.test(b); }).sort((a, b) => b.vol - a.vol).slice(0, TOP).map(x => x.sym);
  log(`algorithm search: ${coins.length} coins, 1h × ${D1H} days, 4h × ${D4H} days, data ${SRC}`);
  const res = { "1h": [], "4h": [] }, span = {};
  for (const sym of coins) {
    for (const [tf, days] of [["1h", D1H], ["4h", D4H]]) {
      try { const d = await klines(sym, tf, days); if (d.c.length < 400) continue; res[tf].push(...run(d)); span[tf] = [Math.min(span[tf]?.[0] ?? Infinity, d.t[0]), NOW]; }
      catch (e) { log(`${sym} ${tf} skipped: ${e.message}`); }
    }
    log(`${sym} done`);
  }
  const rows = [];
  for (const tf of ["1h", "4h"]) {
    const [a, b] = span[tf] || [0, NOW], cut = a + (b - a) * 2 / 3;
    for (const s of STRATS) for (const k of STOPS) for (const ex of EXITS) for (const dir of [0, 1, -1]) {
      const tr = res[tf].filter(x => x.s === s && x.k === k && x.ex === ex && (!dir || x.dir === dir)).sort((p, q) => p.t - q.t);
      const all = st(tr); if (!all || all.n < 60) continue;
      const is = st(tr.filter(x => x.t < cut)), oos = st(tr.filter(x => x.t >= cut)); if (!is || !oos) continue;
      rows.push({ tf, s, k, ex, dir: dir === 1 ? "long" : dir === -1 ? "short" : "both", all, is, oos, perDay: all.n / ((b - a) / 864e5) });
    }
  }
  const line = r => `${r.tf} ${r.s.padEnd(6)} ${r.dir.padEnd(5)} stop ${String(r.k).padEnd(3)}ATR exit ${r.ex.padEnd(6)} n=${String(r.all.n).padStart(5)} win ${(r.all.win * 100).toFixed(0)}% avg ${f(r.all.avg)}R PF ${r.all.pf.toFixed(2)} DD ${r.all.dd.toFixed(0)}R | tuned part: win ${(r.is.win * 100).toFixed(0)}% ${f(r.is.avg)}R | unseen part: win ${(r.oos.win * 100).toFixed(0)}% ${f(r.oos.avg)}R | ${r.perDay.toFixed(1)}/day`;
  const goal = rows.filter(r => r.all.n >= 100 && r.oos.n >= 30 && r.is.win >= 0.65 && r.oos.win >= 0.65 && r.is.avg > 0 && r.oos.avg > 0).sort((a, b) => b.oos.avg - a.oos.avg);
  const L = [`ALGORITHM SEARCH · ${new Date(NOW).toISOString().slice(0, 16)}Z · ${coins.length} coins · 1h ${D1H}d, 4h ${D4H}d · data ${SRC}`,
    `All R after 0.14% costs per round trip. "tuned part" = first 2/3 of the period, "unseen part" = last 1/3.`, "",
    `🎯 GOAL MET (65%+ win AND profitable after costs in BOTH parts, 100+ trades; on random prices about 1 in 270 passes by luck): ${goal.length}`];
  for (const r of goal.slice(0, 20)) L.push(line(r));
  L.push("", "Highest win rate overall (profitable or not), top 15:");
  for (const r of rows.slice().sort((a, b) => b.all.win - a.all.win).slice(0, 15)) L.push(line(r));
  L.push("", "Most profitable in the unseen part (60+ trades), top 15:");
  for (const r of rows.filter(r => r.oos.n >= 20).sort((a, b) => b.oos.avg - a.oos.avg).slice(0, 15)) L.push(line(r));
  L.push("", "Each strategy's best version (by unseen-part average R):");
  for (const tf of ["1h", "4h"]) for (const s of STRATS) { const b = rows.filter(r => r.tf === tf && r.s === s).sort((a, b2) => b2.oos.avg - a.oos.avg)[0]; if (b) L.push(line(b)); }
  L.push("", "FIBONACCI vs LOOK-ALIKE LEVELS (same rules; 38/50/62/79 are Fibonacci, 45/56/70 are controls):");
  for (const tf of ["1h", "4h"]) for (const ex of ["swing", "1R"]) {
    L.push(`  ${tf}, exit ${ex === "swing" ? "at the old high/low" : "1R"}, stop 2.5 ATR, both directions:`);
    for (const s of ["FIB38", "CTL45", "FIB50", "CTL56", "FIB62", "CTL70", "FIB79"]) { const r = rows.find(x => x.tf === tf && x.s === s && x.k === 2.5 && x.ex === ex && x.dir === "both"); L.push("    " + (r ? line(r) : `${s}: fewer than 60 trades`)); }
  }
  const avgOf = (pre, tf) => { const q = rows.filter(x => x.tf === tf && x.s.startsWith(pre) && x.dir === "both"); const n = q.reduce((a, x) => a + x.all.n, 0); return n ? { n, avg: q.reduce((a, x) => a + x.all.avg * x.all.n, 0) / n, win: q.reduce((a, x) => a + x.all.win * x.all.n, 0) / n } : null; };
  for (const tf of ["1h", "4h"]) { const F = avgOf("FIB", tf), C = avgOf("CTL", tf); if (F && C) L.push(`  ${tf} overall: Fibonacci levels win ${(F.win * 100).toFixed(0)}%, ${f(F.avg)}R/trade · look-alike levels win ${(C.win * 100).toFixed(0)}%, ${f(C.avg)}R/trade`); }
  L.push("", "8 / 20 / 200 EMAs (X820 = 8 crosses 20 with the 200; PB20 = dip to EMA 20 in a stacked trend; PB8 = dip to EMA 8):");
  for (const tf of ["1h", "4h"]) for (const st8 of E820) { const q = rows.filter(r => r.tf === tf && r.s === st8).sort((a, b) => b.oos.avg - a.oos.avg); for (const r of q.slice(0, 3)) L.push("  " + line(r)); }
  L.push("", "BREAKOUT HYBRID (half at 1R, stop to entry, rest trails on EMA 20):");
  for (const tf of ["1h", "4h"]) for (const dir of ["long", "short", "both"]) for (const k of STOPS) { const r = rows.find(x => x.tf === tf && x.s === "BRKOUT" && x.ex === "half1R" && x.k === k && x.dir === dir); if (r) L.push("  " + line(r)); }
  L.push("", `Took ${Math.round((Date.now() - t0) / 60000)} min.`);
  const report = L.join("\n"); console.log(report);
  fs.writeFileSync(path.join(__dirname, "algobt-result.json"), JSON.stringify({ t: NOW, coins, rows }));
  if (GH_TOKEN && !MOCK) {
    const H = { authorization: `Bearer ${GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "crypto-grabber-algobt", "content-type": "application/json" }, p = "data/algobt-report.txt";
    try { const cur = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}?ref=main`, { headers: H }).then(r => r.ok ? r.json() : null).catch(() => null);
      const put = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}`, { method: "PUT", headers: H, body: JSON.stringify({ message: "algobt: report", content: Buffer.from(report).toString("base64"), sha: cur && cur.sha, branch: "main" }) });
      log(`published ${p}: ${put.status}`); } catch (e) { log("publish failed:", e.message); }
  }
  if (TOKEN && CHAT && !MOCK) {
    const top = goal.slice(0, 5).map(r => `${r.tf} ${r.s} ${r.dir} · stop ${r.k} ATR · exit ${r.ex}: win ${(r.all.win * 100).toFixed(0)}%, ${f(r.all.avg)}R/trade (unseen: ${(r.oos.win * 100).toFixed(0)}%, ${f(r.oos.avg)}R)`).join("\n");
    await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: CHAT, parse_mode: "HTML", text: `🎯 <b>Algorithm search done</b>\n${goal.length} setups won 65%+ and made money after costs in both the tuned and the unseen period.${top ? "\n" + top.replace(/&/g, "&amp;").replace(/</g, "&lt;") : ""}\nFull report: data/algobt-report.txt on GitHub` }) }).catch(() => {});
  }
})().catch(e => { console.error("algorithm search failed:", e.message); process.exit(1); });
