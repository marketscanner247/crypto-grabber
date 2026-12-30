// 🚨 Pump watch (information only, never a trade signal). Every 5 minutes: scan the small and mid coins the main bot skips
// (outside the top 50 by volume) on the futures markets, and flag sudden pumps or dumps that come with a volume spike.
// A second message follows if a flagged pump gives back half its move (the dump).
// Data: Bybit linear perpetuals (price, 24h turnover, open interest, funding in one call), Binance futures as a fallback.
// State (recent snapshots and what was sent) is kept in bot/pump-state.json.
"use strict";
const fs = require("fs"), path = require("path");
const FLOW = require("./flow");
const TOKEN = process.env.TELEGRAM_TOKEN || "";
const CHAT = process.env.TELEGRAM_PUMP_CHAT_ID || process.env.TELEGRAM_DYOR_CHAT_ID || process.env.TELEGRAM_CHAT_ID || "";
const NOW = () => +process.env.MOCK_NOW || Date.now();
const MOCK = process.env.CG_PUMP_MOCK ? require(path.resolve(process.env.CG_PUMP_MOCK)) : null;
const STATE = path.join(__dirname, "pump-state.json");
const MOVE = +process.env.PUMP_MOVE || 15;          // % move from the 4-hour low (pump) or high (dump)
const VOLX = +process.env.PUMP_VOLX || 4;           // last hour's volume vs a normal hour
const MINVOL = +process.env.PUMP_MIN_VOL || 1e6;    // skip coins with under $1M 24h futures volume (too thin to even watch)
const SKIP_TOP = 50, COOL = 6 * 36e5, MAXCHK = 15;
const BYBIT = "https://api.bybit.com/v5/market", BFUT = "https://fapi.binance.com/fapi/v1";
const STABLE = /^(USDC|USDE|FDUSD|TUSD|DAI|USD1|RLUSD|PYUSD|BUSD|EUR|XUSD|USDD)$/;
const GOLD = /^(PAXG|XAUT|XAU)$/;

async function jget(url, ms = 10000) {
  if (MOCK) { const v = await MOCK(url); if (v == null) throw new Error("mock: no data for " + url); return v; }
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try { const r = await fetch(url, { signal: c.signal }); if (!r.ok) throw new Error(r.status + " " + url); return await r.json(); }
  finally { clearTimeout(t); }
}

// ---- market snapshot: [{sym, base, px, vol24, oi, fund}]
async function snapBybit() {
  const j = await jget(`${BYBIT}/tickers?category=linear`);
  return (j.result && j.result.list || []).filter(x => /USDT$/.test(x.symbol)).map(x => ({ sym: x.symbol, base: x.symbol.replace(/USDT$/, "").replace(/^1000+/, ""),
    px: +x.lastPrice, vol24: +x.turnover24h, oi: +x.openInterestValue || null, fund: x.fundingRate !== "" ? +x.fundingRate * 100 : null, src: "bybit" }));
}
async function snapBinance() {
  const j = await jget(`${BFUT}/ticker/24hr`);
  return j.filter(x => /USDT$/.test(x.symbol)).map(x => ({ sym: x.symbol, base: x.symbol.replace(/USDT$/, "").replace(/^1000+/, ""), px: +x.lastPrice, vol24: +x.quoteVolume, oi: null, fund: null, src: "binance" }));
}
// hourly candles [{t,h,l,c,qv}] oldest first
async function hours(c) {
  if (c.src === "bybit") { const j = await jget(`${BYBIT}/kline?category=linear&symbol=${c.sym}&interval=60&limit=26`);
    return (j.result.list || []).map(x => ({ t: +x[0], h: +x[2], l: +x[3], c: +x[4], qv: +x[6] })).reverse(); }
  const j = await jget(`${BFUT}/klines?symbol=${c.sym}&interval=1h&limit=26`);
  return j.map(x => ({ t: +x[0], h: +x[2], l: +x[3], c: +x[4], qv: +x[7] }));
}

const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const usd = v => v == null ? "?" : v >= 1e9 ? `$${(v / 1e9).toFixed(1)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${(v / 1e3).toFixed(0)}K`;
const fmtP = p => p >= 100 ? p.toFixed(2) : p >= 1 ? p.toFixed(4) : p >= 0.01 ? p.toFixed(5) : p.toPrecision(4);
const sg = v => `${v >= 0 ? "+" : ""}${v.toFixed(0)}%`;
const med = a => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const links = b => [`<a href="https://www.coinglass.com/currencies/${encodeURIComponent(b)}">Coinglass</a>`,
  `<a href="https://dexscreener.com/search?q=${encodeURIComponent(b)}">DexScreener</a>`, `<a href="https://x.com/search?q=%24${encodeURIComponent(b)}&f=live">X</a>`].join(" · ");

async function send(html) {
  if (!TOKEN || !CHAT) { console.log("[dry run]\n" + html.replace(/<[^>]+>/g, "") + "\n"); return true; }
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
  const now = NOW();
  let st = { snaps: [], sent: {} }; try { st = JSON.parse(fs.readFileSync(STATE, "utf8")); } catch (e) {}
  let all; try { all = await snapBybit(); } catch (e) { console.error("Bybit unavailable:", e.message); all = await snapBinance(); }
  all = all.filter(c => c.px > 0 && !STABLE.test(c.base) && !GOLD.test(c.base));
  const top = new Set(all.slice().sort((a, b) => b.vol24 - a.vol24).slice(0, SKIP_TOP).map(c => c.sym));
  const small = all.filter(c => !top.has(c.sym) && c.vol24 >= MINVOL);
  // the snapshot from about an hour ago (45–75 minutes), for the 1-hour price and open-interest change
  const old = st.snaps.filter(s => now - s.t >= 45 * 6e4 && now - s.t <= 75 * 6e4).sort((a, b) => Math.abs(now - a.t - 36e5) - Math.abs(now - b.t - 36e5))[0];
  const ago = c => old && old.p[c.sym] ? { px: old.p[c.sym][0], oi: old.p[c.sym][1] } : null;
  // candidates: a 10%+ move in the last hour (or, before there is an hour of history, 25%+ in 24h), biggest first
  const cand = small.map(c => { const a = ago(c); return { ...c, ch1: a ? (c.px / a.px - 1) * 100 : null, oi1: a && a.oi && c.oi ? (c.oi / a.oi - 1) * 100 : null }; })
    .filter(c => c.ch1 != null ? Math.abs(c.ch1) >= 10 : false)
    .sort((a, b) => Math.abs(b.ch1) - Math.abs(a.ch1)).slice(0, MAXCHK);
  const msgs = [];
  for (const c of cand) {
    const last = st.sent[c.sym]; if (last && now - last.t < COOL) continue;
    let H; try { H = await hours(c); } catch (e) { continue; }
    if (H.length < 10) continue;
    const prior = H.slice(0, -2).slice(-24), normal = med(prior.map(h => h.qv)), recent = H.slice(-2);
    // last ~hour of volume: the current (partial) hour scaled by how much of it has passed, plus the previous hour's share
    const frac = Math.min(1, Math.max(0.1, (now - recent[1].t) / 36e5)), lastHr = recent[1].qv + recent[0].qv * (1 - frac), volx = normal > 0 ? lastHr / normal : 0;
    const w = H.slice(-4), lo = Math.min(...w.map(h => h.l)), hi = Math.max(...w.map(h => h.h));
    const up = c.ch1 > 0, move = up ? (c.px / lo - 1) * 100 : (c.px / hi - 1) * 100;
    if (Math.abs(move) < MOVE || volx < VOLX) continue;
    const ext = up ? (c.px - lo) / Math.max(1e-12, hi - lo) : (hi - c.px) / Math.max(1e-12, hi - lo);   // 1 = still at the extreme
    const phase = ext >= 0.8 ? (up ? "still near the high" : "still near the low") : ext >= 0.5 ? (up ? "pulling back from the high" : "bouncing off the low") : (up ? "already fading" : "already bouncing hard");
    const oiTxt = c.oi1 != null ? `open interest ${sg(c.oi1)} in 1h${c.oi1 >= 30 ? " (leverage piling in)" : c.oi1 <= -15 ? " (positions closing)" : ""}` : null;
    const fTxt = c.fund != null ? `funding ${c.fund >= 0 ? "+" : ""}${c.fund.toFixed(3)}%${Math.abs(c.fund) >= 0.1 ? (c.fund > 0 ? " (longs crowded)" : " (shorts crowded)") : ""}` : null;
    msgs.push(`🚨 <b>PUMP WATCH · ${esc(c.base)} ${up ? "PUMP" : "DUMP"} ${sg(move)}</b> · info only\n` +
      `${fmtP(up ? lo : hi)} → ${fmtP(c.px)} in under 4h (${sg(c.ch1)} in the last hour), ${phase}\n` +
      `Volume ${volx.toFixed(0)}× a normal hour · 24h futures volume ${usd(c.vol24)}${[oiTxt, fTxt].filter(Boolean).map(x => " · " + x).join("")}${FLOW.token(c.sym, "")}\n` +
      `${up ? "Small coins that spike like this often give most of it back. " : ""}Not a trade signal: thin markets, stops can be skipped. Check why: ${links(c.base)}`);
    st.sent[c.sym] = { t: now, up, lo, hi: up ? Math.max(hi, c.px) : hi, from: up ? lo : hi, px: c.px, base: c.base, dumped: false };
  }
  // follow-up: a flagged pump that has given back half its move within 24h
  const pxOf = Object.fromEntries(all.map(c => [c.sym, c.px]));
  for (const [sym, a] of Object.entries(st.sent)) {
    if (now - a.t > 864e5) { delete st.sent[sym]; continue; }
    const px = pxOf[sym]; if (!px || a.dumped || !a.up) continue;
    a.hi = Math.max(a.hi, px);
    const gave = (a.hi - px) / Math.max(1e-12, a.hi - a.from);
    if (gave >= 0.5 && now - a.t >= 10 * 6e4) {
      msgs.push(`📉 <b>PUMP WATCH · ${esc(a.base)} gave back ${Math.round(gave * 100)}% of the pump</b> · info only\n` +
        `${fmtP(a.from)} → high ${fmtP(a.hi)} → now ${fmtP(px)} (${sg((px / a.hi - 1) * 100)} from the high), ${Math.round((now - a.t) / 6e4)} min after the alert.\n${links(a.base)}`);
      a.dumped = true;
    }
  }
  // keep 2.5 hours of snapshots: price and open interest per coin
  st.snaps.push({ t: now, p: Object.fromEntries(all.map(c => [c.sym, [c.px, c.oi]])) });
  st.snaps = st.snaps.filter(s => now - s.t <= 150 * 6e4);
  for (const m of msgs) await send(await FLOW.resolve(m));
  fs.writeFileSync(STATE + ".tmp", JSON.stringify(st)); fs.renameSync(STATE + ".tmp", STATE);
  console.log(`${new Date(now).toISOString()} pump watch: ${small.length} small coins, ${cand.length} moving 10%+ in 1h, ${msgs.length} sent${old ? "" : " (building the first hour of history)"}`);
})().catch(e => { console.error("Pump watch failed:", e.message); process.exit(1); });
