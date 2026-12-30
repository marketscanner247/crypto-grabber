// ⚡ Fast-trend backtest (5m / 15m quick moves), fees and slippage included.
// Indicators, as on the exchange chart: EMA 25 / 50 / 100 and a SuperTrend-style trend line (ATR 10 × 3) that flips
// green/red. Three setups, both directions:
//   FLIP  the trend line flips with price on the right side of EMA 100
//   PULL  in an established trend (line green and EMAs stacked 25 > 50 > 100) price dips to EMA 25 and closes back above
//   BRK   a close beyond the 20-candle high (low) on 2× normal volume, with the trend line agreeing
// Filters: none · 1h trend agrees (close vs 1h EMA 50) · 1h trend and BTC's 1h trend agree.
// Exits:   1.5R target · 2R target · half at 1R then trail the rest on the trend line.
// Entry at the next candle's open after the signal candle closes; stop at the trend line (0.15%–3% away, else skipped);
// if a candle touches both stop and target the stop counts (conservative). Costs: 0.14% of position per round trip
// (0.05% taker each side + 0.02% slippage each side), also shown at 0.09% for limit-order entries.
// Universe: the top coins by Binance futures volume (Bybit if Binance is unreachable).
// Writes bot/fastbt-result.json, publishes data/fastbt-report.txt + data/fastbt-result.json to GitHub, posts a summary.
"use strict";
const fs = require("fs"), path = require("path");
const MOCK = process.env.CG_FAST_MOCK ? require(path.resolve(process.env.CG_FAST_MOCK)) : null;
let REQ = {}; try { REQ = JSON.parse(process.env.FAST_REQ || "{}"); } catch (e) {}
const TOP = +(REQ.top || process.env.FAST_TOP || 30), D5 = +(REQ.days5 || 60), D15 = +(REQ.days15 || 120);
const COST = 0.0014, COST_MAKER = 0.0009;
const TOKEN = process.env.TELEGRAM_TOKEN || "", CHAT = process.env.TELEGRAM_CHAT_ID || "";
const GH_TOKEN = process.env.CG_GITHUB_TOKEN || "", GH_REPO = process.env.CG_GITHUB_REPO || "marketscanner247/crypto-grabber";
const STABLE = /^(USDC|USDE|FDUSD|TUSD|DAI|USD1|RLUSD|PYUSD|BUSD|EUR|XUSD|USDD)$/, GOLD = /^(PAXG|XAUT|XAU)$/;
const NOW = +process.env.MOCK_NOW || Date.now();
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function jget(url) {
  if (MOCK) { const v = await MOCK(url); if (v == null) throw new Error("mock: no data " + url); return v; }
  for (let i = 0; i < 3; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(15000) }); if (r.status === 429 || r.status === 418) { await sleep(30000); continue; } if (!r.ok) throw new Error(r.status + " " + url); return await r.json(); }
    catch (e) { if (i === 2) throw e; await sleep(2000); }
  }
}
let SRC = "binance";
const IVMS = { "5m": 3e5, "15m": 9e5, "1h": 36e5, "4h": 144e5 };
async function klines(sym, iv, days) {
  const ms = IVMS[iv], end = Math.floor(NOW / ms) * ms, start = end - days * 864e5, out = [];
  let t = start;
  while (t < end) {
    let rows;
    if (SRC === "binance") {
      rows = (await jget(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=${iv}&startTime=${t}&limit=1500`)).map(x => [+x[0], +x[1], +x[2], +x[3], +x[4], +x[7]]);
    } else {
      const biv = { "5m": "5", "15m": "15", "1h": "60", "4h": "240" }[iv];
      const j = await jget(`https://api.bybit.com/v5/market/kline?category=linear&symbol=${sym}&interval=${biv}&start=${t}&end=${Math.min(end, t + 999 * ms)}&limit=1000`);
      rows = j.result.list.map(x => [+x[0], +x[1], +x[2], +x[3], +x[4], +x[6]]).reverse();
    }
    rows = rows.filter(r => r[0] < end);   // closed candles only
    if (!rows.length) break;
    for (const r of rows) if (!out.length || r[0] > out[out.length - 1][0]) out.push(r);
    t = rows[rows.length - 1][0] + ms;
    if (!MOCK) await sleep(130);
  }
  return { t: out.map(r => r[0]), o: out.map(r => r[1]), h: out.map(r => r[2]), l: out.map(r => r[3]), c: out.map(r => r[4]), v: out.map(r => r[5]) };
}
async function universe() {
  try {
    const j = await jget("https://fapi.binance.com/fapi/v1/ticker/24hr");
    return j.filter(x => /USDT$/.test(x.symbol)).map(x => ({ sym: x.symbol, vol: +x.quoteVolume }));
  } catch (e) {
    log("Binance futures unavailable, using Bybit:", e.message); SRC = "bybit";
    const j = await jget("https://api.bybit.com/v5/market/tickers?category=linear");
    return j.result.list.filter(x => /USDT$/.test(x.symbol)).map(x => ({ sym: x.symbol, vol: +x.turnover24h }));
  }
}

// ---- indicators
function ema(a, n) { const k = 2 / (n + 1), o = new Array(a.length); o[0] = a[0]; for (let i = 1; i < a.length; i++) o[i] = a[i] * k + o[i - 1] * (1 - k); return o; }
function atr(d, n) { const o = new Array(d.c.length).fill(NaN); let s = 0; for (let i = 1; i < d.c.length; i++) { const tr = Math.max(d.h[i] - d.l[i], Math.abs(d.h[i] - d.c[i - 1]), Math.abs(d.l[i] - d.c[i - 1])); if (i <= n) { s += tr; if (i === n) o[i] = s / n; } else o[i] = (o[i - 1] * (n - 1) + tr) / n; } return o; }
function supertrend(d, n = 10, m = 3) {
  const A = atr(d, n), N = d.c.length, line = new Array(N).fill(NaN), dir = new Array(N).fill(0);
  let up = NaN, dn = NaN, dr = 1;
  for (let i = 0; i < N; i++) {
    if (!isFinite(A[i])) continue;
    const mid = (d.h[i] + d.l[i]) / 2, bu = mid + m * A[i], bl = mid - m * A[i];
    const pu = up, pl = dn;
    up = !isFinite(pu) || bu < pu || d.c[i - 1] > pu ? bu : pu;      // upper band (resistance)
    dn = !isFinite(pl) || bl > pl || d.c[i - 1] < pl ? bl : pl;      // lower band (support)
    if (dr === 1 && d.c[i] < dn) dr = -1; else if (dr === -1 && d.c[i] > up) dr = 1;
    dir[i] = dr; line[i] = dr === 1 ? dn : up;
  }
  return { line, dir };
}
function sma(a, n) { const o = new Array(a.length).fill(NaN); let s = 0; for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) o[i] = s / n; } return o; }
// the 1h trend at a lower-timeframe candle's close: sign of (1h close − 1h EMA 50) for the last 1h candle closed by then
function htfAt(h1, ms = 36e5) {
  const e = ema(h1.c, 50);
  return tClose => { let lo = 0, hi = h1.t.length - 1, k = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (h1.t[m] + ms <= tClose) { k = m; lo = m + 1; } else hi = m - 1; } return k < 60 ? 0 : Math.sign(h1.c[k] - e[k]); };
}

// ---- simulate one coin / timeframe; returns trades for every setup × filter × exit
// filters use the coin's OWN trend (1h / 4h: close vs EMA 50); "1h+BTC" also needs BTC's 1h trend (only if requested)
const SETUPS = ["FLIP", "PULL", "BRK"], FILTERS = REQ.filters || ["none", "1h", "4h", "1h+4h"], EXITS = ["1.5R", "2R", "half@1R+trail"];
function runCoin(d, ivms, htf, btcHtf, isBtc, htf4) {
  const N = d.c.length, e25 = ema(d.c, 25), e50 = ema(d.c, 50), e100 = ema(d.c, 100), st = supertrend(d), vma = sma(d.v, 20);
  const trades = [], busy = {};   // one open trade per setup/filter/exit at a time
  let lastPull = { 1: -99, "-1": -99 };
  for (let i = 120; i < N - 1; i++) {
    const sigs = [];
    const dr = st.dir[i];
    if (dr !== 0 && st.dir[i - 1] === -dr && Math.sign(d.c[i] - e100[i]) === dr) sigs.push(["FLIP", dr]);
    const stacked = dr === 1 ? e25[i] > e50[i] && e50[i] > e100[i] : e25[i] < e50[i] && e50[i] < e100[i];
    const held = st.dir[i - 1] === dr && st.dir[i - 2] === dr && st.dir[i - 3] === dr;
    if (dr && stacked && held && i - lastPull[dr] >= 6 && (dr === 1 ? d.l[i] <= e25[i] && d.c[i] > e25[i] && d.c[i] > d.o[i] : d.h[i] >= e25[i] && d.c[i] < e25[i] && d.c[i] < d.o[i])) { sigs.push(["PULL", dr]); lastPull[dr] = i; }
    let hh = -Infinity, ll = Infinity; for (let k = i - 20; k < i; k++) { if (d.h[k] > hh) hh = d.h[k]; if (d.l[k] < ll) ll = d.l[k]; }
    if (isFinite(vma[i - 1]) && d.v[i] >= 2 * vma[i - 1]) { if (dr === 1 && d.c[i] > hh) sigs.push(["BRK", 1]); if (dr === -1 && d.c[i] < ll) sigs.push(["BRK", -1]); }
    if (!sigs.length) continue;
    const tClose = d.t[i] + ivms, h = htf(tClose), b = isBtc ? h : btcHtf(tClose), h4 = htf4(tClose);
    for (const [setup, dir] of sigs) {
      const entry = d.o[i + 1], stop = st.line[i], risk = dir === 1 ? entry - stop : stop - entry, rp = risk / entry;
      if (!(risk > 0) || rp < 0.0015 || rp > 0.03) continue;
      for (const filt of FILTERS) {
        if ((filt === "1h" || filt === "1h+4h" || filt === "1h+BTC") && h !== dir) continue;
        if ((filt === "4h" || filt === "1h+4h") && h4 !== dir) continue;
        if (filt === "1h+BTC" && b !== dir) continue;
        for (const ex of EXITS) {
          const key = `${setup}|${filt}|${ex}`; if (busy[key] > i) continue;
          const r = exitOf(d, st, i + 1, dir, entry, stop, risk, ex);
          busy[key] = r.j;
          trades.push({ setup, filt, ex, dir, t: d.t[i + 1], R: r.R, rp, bars: r.j - i });
        }
      }
    }
  }
  return trades;
}
function exitOf(d, st, j0, dir, entry, stop, risk, ex) {
  const N = d.c.length, maxBars = ex === "half@1R+trail" ? 96 : 48, tgt = ex === "1.5R" ? 1.5 : ex === "2R" ? 2 : 1;
  const T = entry + dir * tgt * risk;
  let half = false, sl = stop;
  for (let j = j0; j < N && j < j0 + maxBars; j++) {
    const hitS = dir === 1 ? d.l[j] <= sl : d.h[j] >= sl, hitT = dir === 1 ? d.h[j] >= T : d.l[j] <= T;
    if (!half) {
      if (hitS) return { R: (sl - entry) * dir / risk, j };
      if (hitT) { if (ex !== "half@1R+trail") return { R: tgt, j }; half = true; sl = entry; continue; }
    } else {
      // trail the rest on the trend line: the stop used in a candle is the one known before it opened (no look-ahead);
      // exit at that stop, or at the close when the line flips; then raise the stop to this candle's line for the next one
      if (hitS) return { R: 0.5 + 0.5 * (sl - entry) * dir / risk, j };
      if (st.dir[j] === -dir) return { R: 0.5 + 0.5 * (d.c[j] - entry) * dir / risk, j };
      const line = st.line[j]; if (st.dir[j] === dir && isFinite(line)) sl = dir === 1 ? Math.max(sl, line) : Math.min(sl, line);
    }
  }
  const j = Math.min(N - 1, j0 + maxBars - 1), last = (d.c[j] - entry) * dir / risk;
  return { R: half ? 0.5 + 0.5 * last : last, j };
}

// ---- stats
function stats(tr, cost) {
  if (!tr.length) return null;
  const net = tr.map(t => t.R - cost / t.rp);
  const byT = tr.map((t, k) => [t.t, net[k]]).sort((a, b) => a[0] - b[0]);
  let eq = 0, pk = 0, dd = 0; for (const [, r] of byT) { eq += r; pk = Math.max(pk, eq); dd = Math.min(dd, eq - pk); }
  const w = net.filter(r => r > 0), l = net.filter(r => r <= 0), gw = w.reduce((a, b) => a + b, 0), gl = -l.reduce((a, b) => a + b, 0);
  return { n: tr.length, win: w.length / tr.length, avg: eq / tr.length, tot: eq, pf: gl > 0 ? gw / gl : Infinity, dd, gross: tr.reduce((a, t) => a + t.R, 0) / tr.length, stop: tr.reduce((a, t) => a + t.rp, 0) / tr.length * 100 };
}
const f = (v, d = 2) => (v >= 0 ? "+" : "") + v.toFixed(d);

(async () => {
  const t0 = Date.now();
  const all = (await universe()).filter(x => { const b = x.sym.replace(/USDT$/, ""); return !STABLE.test(b) && !GOLD.test(b); }).sort((a, b) => b.vol - a.vol);
  const coins = all.slice(0, TOP).map(x => x.sym); if (!coins.includes("BTCUSDT")) coins.unshift("BTCUSDT");
  log(`fast-trend backtest: ${coins.length} coins, 5m × ${D5} days, 15m × ${D15} days, data from ${SRC}`);
  const hDays = Math.max(D5, D15) + 10;
  const btcH = htfAt(await klines("BTCUSDT", "1h", hDays));
  const res = { "5m": [], "15m": [] }, perCoin = {};
  for (const sym of coins) {
    try {
      const h1 = await klines(sym, "1h", hDays), htf = sym === "BTCUSDT" ? btcH : htfAt(h1), htf4 = htfAt(await klines(sym, "4h", hDays + 30), 144e5);
      for (const [tf, days] of [["5m", D5], ["15m", D15]]) {
        const d = await klines(sym, tf, days); if (d.c.length < 300) continue;
        const tr = runCoin(d, IVMS[tf], htf, btcH, sym === "BTCUSDT", htf4).map(t => ({ ...t, sym, tf, rank: coins.indexOf(sym) }));
        res[tf].push(...tr);
      }
      log(`${sym} done`);
    } catch (e) { log(`${sym} skipped: ${e.message}`); }
  }
  // every combination, both directions together and split
  const rows = [];
  for (const uni of ["all", "top10"]) for (const tf of ["5m", "15m"]) for (const s of SETUPS) for (const fl of FILTERS) for (const ex of EXITS) for (const dir of [0, 1, -1]) {
    const tr = res[tf].filter(t => t.setup === s && t.filt === fl && t.ex === ex && (!dir || t.dir === dir) && (uni === "all" || t.rank < 10));
    const st = stats(tr, COST); if (!st) continue;
    const mk = stats(tr, COST_MAKER);
    rows.push({ uni, tf, setup: s, filt: fl, ex, dir: dir === 1 ? "long" : dir === -1 ? "short" : "both", ...st, makerAvg: mk.avg, makerTot: mk.tot, days: tf === "5m" ? D5 : D15 });
  }
  const allRows = rows.filter(r => r.uni === "all"), best = allRows.filter(r => r.n >= 40).sort((a, b) => b.avg - a.avg);
  const best10 = rows.filter(r => r.uni === "top10" && r.n >= 40).sort((a, b) => b.avg - a.avg);
  const L = [];
  L.push(`Filters: ${FILTERS.join(" · ")} (each coin's own trend: close vs EMA 50 on that timeframe)`);
  L.push(`FAST-TREND BACKTEST · ${new Date(NOW).toISOString().slice(0, 16)}Z · ${coins.length} coins (top by futures volume) · data ${SRC}`);
  L.push(`5m: last ${D5} days · 15m: last ${D15} days · costs 0.14% per round trip (limit-order entry 0.09% in brackets)`);
  L.push(`R = profit in units of the risk to the stop, AFTER costs. avg = per trade. PF = profit factor. DD = worst drop in R.`);
  L.push("");
  L.push("BEST 15 (40+ trades), by average R after costs:");
  const line = r => `${r.tf.padEnd(3)} ${r.setup.padEnd(4)} ${r.dir.padEnd(5)} filter ${r.filt.padEnd(6)} exit ${r.ex.padEnd(13)} n=${String(r.n).padStart(5)} win ${(r.win * 100).toFixed(0).padStart(2)}% avg ${f(r.avg)}R (${f(r.makerAvg)}) tot ${f(r.tot, 0)}R PF ${r.pf.toFixed(2)} DD ${r.dd.toFixed(0)}R gross ${f(r.gross)}R stop ${r.stop.toFixed(2)}% ${(r.n / r.days).toFixed(1)}/day`;
  for (const r of best.slice(0, 15)) L.push(line(r));
  L.push("");
  L.push("TOP 10 MOST LIQUID COINS ONLY · best 10 by average R after costs:");
  for (const r of best10.slice(0, 10)) L.push(line(r));
  L.push("");
  L.push("FILTERS COMPARED (coin's own trend), both directions, exit half@1R+trail:");
  for (const r of allRows.filter(r => r.dir === "both" && r.ex === "half@1R+trail")) L.push(line(r));
  L.push("");
  L.push("LONG vs SHORT, filter 1h+4h, exit half@1R+trail:");
  for (const r of allRows.filter(r => r.dir !== "both" && r.filt === "1h+4h" && r.ex === "half@1R+trail")) L.push(line(r));
  const pos = best.filter(r => r.avg > 0).length, posMaker = best.filter(r => r.makerAvg > 0).length, pos10 = best10.filter(r => r.avg > 0).length;
  L.push("");
  L.push(`${pos} of ${best.length} combinations with 40+ trades were profitable after costs (${posMaker} with limit-order entries); top 10 coins only: ${pos10} of ${best10.length}. Took ${Math.round((Date.now() - t0) / 1000)} s.`);
  const report = L.join("\n");
  console.log(report);
  const out = { t: NOW, req: REQ, coins, src: SRC, rows };
  fs.writeFileSync(path.join(__dirname, "fastbt-result.json"), JSON.stringify(out));
  if (GH_TOKEN && !MOCK) for (const [p, body, msg] of [["data/fastbt-report.txt", report, "fastbt: report"], ["data/fastbt-result.json", JSON.stringify(out), "fastbt: results"]]) {
    try {
      const H = { authorization: `Bearer ${GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "crypto-grabber-fastbt", "content-type": "application/json" };
      const cur = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}?ref=main`, { headers: H }).then(r => r.ok ? r.json() : null).catch(() => null);
      const put = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}`, { method: "PUT", headers: H, body: JSON.stringify({ message: msg, content: Buffer.from(body).toString("base64"), sha: cur && cur.sha, branch: "main" }) });
      log(`published ${p}: ${put.status}`);
    } catch (e) { log(`publish ${p} failed: ${e.message}`); }
  }
  if (TOKEN && CHAT && !MOCK) {
    const top = best.slice(0, 6).map(r => `${r.tf} ${r.setup} ${r.dir} · ${r.filt} · ${r.ex}: n=${r.n}, win ${(r.win * 100).toFixed(0)}%, ${f(r.avg)}R/trade after costs`).join("\n");
    const txt = `⚡ <b>Fast-trend backtest done</b> (5m ${D5}d, 15m ${D15}d, ${coins.length} coins, costs included)\n${pos} of ${best.length} combinations profitable after costs.\n<b>Best:</b>\n${top.replace(/&/g, "&amp;").replace(/</g, "&lt;")}\nFull report: data/fastbt-report.txt on GitHub`;
    await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: CHAT, text: txt, parse_mode: "HTML" }) }).catch(() => {});
  }
})().catch(e => { console.error("fast-trend backtest failed:", e.message); process.exit(1); });
