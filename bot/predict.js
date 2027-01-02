// 🔮 Daily next-day call for ETH (or any coin), graded the next day, with a running scorecard.
// Made right after the UTC daily close (7 pm Toronto, 8 pm in summer) from the daily chart only:
//   +1 / −1 each: close vs EMA 20 · EMA 20 vs EMA 50 · RSI(14) vs its 14-day average · MACD histogram rising/falling ·
//   where the day closed in its range (top 30% / bottom 30%) · 3-day momentum · RSI stretched (>70 → −1, <30 → +1)
//   Sum > 0 → UP, < 0 → DOWN, 0 → no call. |sum| = confidence (strong at 3+).
// "Right" = the next daily candle closes in the called direction. Modes:
//   default  make today's call if not made yet, grade yesterday's, post to Telegram, publish data/predictions.json
//   backtest (FAST_REQ {"mode":"backtest"}) test the same rules on the last 2 years vs simple baselines,
//            publish data/predict-report.txt
"use strict";
const fs = require("fs"), path = require("path");
let REQ = {}; try { REQ = JSON.parse(process.env.FAST_REQ || "{}"); } catch (e) {}
const SYM = (REQ.sym || process.env.PREDICT_SYM || "ETH").toUpperCase(), PAIR = SYM + "USDT";
const TOKEN = process.env.TELEGRAM_TOKEN || "", CHAT = process.env.TELEGRAM_CHAT_ID || "";
const GH_TOKEN = process.env.CG_GITHUB_TOKEN || "", GH_REPO = process.env.CG_GITHUB_REPO || "marketscanner247/crypto-grabber";
const MOCK = process.env.CG_PRED_MOCK ? require(path.resolve(process.env.CG_PRED_MOCK)) : null;
const NOW = +process.env.MOCK_NOW || Date.now();
const STORE = path.join(__dirname, `predict-${SYM}.json`);

async function jget(url) { if (MOCK) return MOCK(url); const r = await fetch(url, { signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(r.status + " " + url); return r.json(); }
async function daily(limit) {
  let rows;
  try { rows = await jget(`https://data-api.binance.vision/api/v3/klines?symbol=${PAIR}&interval=1d&limit=${limit}`); }
  catch (e) { rows = await jget(`https://fapi.binance.com/fapi/v1/klines?symbol=${PAIR}&interval=1d&limit=${limit}`); }
  const end = Math.floor(NOW / 864e5) * 864e5;
  return rows.map(x => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4] })).filter(k => k.t < end);   // closed days only
}
const ema = (a, n) => { const k = 2 / (n + 1), o = [a[0]]; for (let i = 1; i < a.length; i++) o[i] = a[i] * k + o[i - 1] * (1 - k); return o; };
function rsi(c, n = 14) { const o = new Array(c.length).fill(NaN); let g = 0, l = 0; for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1], u = Math.max(d, 0), w = Math.max(-d, 0); if (i <= n) { g += u / n; l += w / n; if (i === n) o[i] = 100 - 100 / (1 + g / (l || 1e-12)); } else { g = (g * (n - 1) + u) / n; l = (l * (n - 1) + w) / n; o[i] = 100 - 100 / (1 + g / (l || 1e-12)); } } return o; }
// the call for the day after candle i, from candles 0..i only
function callAt(K, i, ind) {
  const { e20, e50, R, Rs, H } = ind, k = K[i], f = {};
  f.ema20 = Math.sign(k.c - e20[i]);
  f.trend = Math.sign(e20[i] - e50[i]);
  f.rsiAvg = Math.sign(R[i] - Rs[i]);
  f.macd = Math.sign(H[i] - H[i - 1]);
  const pos = k.h > k.l ? (k.c - k.l) / (k.h - k.l) : 0.5; f.close = pos >= 0.7 ? 1 : pos <= 0.3 ? -1 : 0;
  f.mom3 = Math.sign(k.c - K[i - 3].c);
  f.stretch = R[i] > 70 ? -1 : R[i] < 30 ? 1 : 0;
  const score = Object.values(f).reduce((a, b) => a + b, 0);
  return { score, dir: score > 0 ? "UP" : score < 0 ? "DOWN" : "NONE", f, pos, rsi: R[i] };
}
function indicators(K) {
  const c = K.map(k => k.c), e12 = ema(c, 12), e26 = ema(c, 26), m = c.map((_, i) => e12[i] - e26[i]), sig = ema(m, 9), R = rsi(c);
  const Rs = R.map((_, i) => { if (i < 28) return NaN; let s = 0; for (let k = i - 13; k <= i; k++) s += R[k]; return s / 14; });
  return { e20: ema(c, 20), e50: ema(c, 50), R, Rs, H: m.map((x, i) => x - sig[i]) };
}
const LAB = { ema20: "close vs EMA 20", trend: "EMA 20 vs EMA 50", rsiAvg: "RSI vs its average", macd: "MACD histogram", close: "where the day closed", mom3: "3-day momentum", stretch: "RSI stretched" };
const pct = (a, b) => b ? `${Math.round(a / b * 100)}%` : "–";
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const day = t => new Date(t).toISOString().slice(0, 10);

async function publish(p, body, msg) {
  if (!GH_TOKEN || MOCK) return;
  const H = { authorization: `Bearer ${GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "crypto-grabber-predict", "content-type": "application/json" };
  try { const cur = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}?ref=main`, { headers: H }).then(r => r.ok ? r.json() : null).catch(() => null);
    await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}`, { method: "PUT", headers: H, body: JSON.stringify({ message: msg, content: Buffer.from(body).toString("base64"), sha: cur && cur.sha, branch: "main" }) }); }
  catch (e) { console.error("publish failed:", e.message); }
}
async function send(html) {
  if (!TOKEN || !CHAT || MOCK) { console.log(html.replace(/<[^>]+>/g, "")); return; }
  await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: CHAT, text: html, parse_mode: "HTML", disable_web_page_preview: true }) }).catch(() => {});
}

async function backtest() {
  const K = await daily(1000), ind = indicators(K), rows = [];
  for (let i = 60; i < K.length - 1; i++) { const c = callAt(K, i, ind), up = K[i + 1].c > K[i].c; rows.push({ ...c, up, mv: (K[i + 1].c / K[i].c - 1) * 100, t: K[i + 1].t }); }
  const last = rows.slice(-730), called = last.filter(r => r.dir !== "NONE"), ok = r => (r.dir === "UP") === r.up;
  const L = [`NEXT-DAY CALL BACKTEST · ${SYM} · ${last.length} days (${day(last[0].t)} to ${day(last[last.length - 1].t)})`, `Right = the next daily candle closed in the called direction.`, ""];
  L.push(`All calls: ${called.filter(ok).length} right of ${called.length} (${pct(called.filter(ok).length, called.length)}), no call on ${last.length - called.length} days`);
  for (const th of [2, 3, 4]) { const s = called.filter(r => Math.abs(r.score) >= th); L.push(`Confidence ${th}+: ${s.filter(ok).length} of ${s.length} (${pct(s.filter(ok).length, s.length)})`); }
  const ups = called.filter(r => r.dir === "UP"), dns = called.filter(r => r.dir === "DOWN");
  L.push(`UP calls: ${pct(ups.filter(ok).length, ups.length)} of ${ups.length} · DOWN calls: ${pct(dns.filter(ok).length, dns.length)} of ${dns.length}`);
  const half = Math.floor(called.length / 2); L.push(`First year: ${pct(called.slice(0, half).filter(ok).length, half)} · second year: ${pct(called.slice(half).filter(ok).length, called.length - half)}`);
  // does it pay? go the called way for one day, 0.1% costs
  const pnl = called.reduce((a, r) => a + (r.dir === "UP" ? r.mv : -r.mv) - 0.1, 0); L.push(`Trading every call for one day (no leverage, 0.1% costs): ${pnl >= 0 ? "+" : ""}${pnl.toFixed(0)}% summed`);
  L.push("", "Baselines (what a coin flip looks like here):");
  L.push(`Always UP: ${pct(last.filter(r => r.up).length, last.length)} · Same as today's candle: ${pct(last.filter((r, i) => i > 0 && (last[i - 1].mv > 0) === r.up).length, last.length - 1)}`);
  L.push("", "Each input on its own (when it isn't 0):");
  for (const k of Object.keys(LAB)) { const s = last.filter(r => r.f[k] !== 0); L.push(`  ${LAB[k].padEnd(24)} ${pct(s.filter(r => (r.f[k] > 0) === r.up).length, s.length)} of ${s.length}`); }
  const report = L.join("\n"); console.log(report);
  await publish("data/predict-report.txt", report, "predict: backtest report");
  const all = pct(called.filter(ok).length, called.length), s3 = called.filter(r => Math.abs(r.score) >= 3);
  await send(`🔮 <b>${SYM} next-day call backtest</b> (2 years)\nAll calls: ${all} right · strong calls (3+): ${pct(s3.filter(ok).length, s3.length)} of ${s3.length}\nAlways-up baseline: ${pct(last.filter(r => r.up).length, last.length)}\nFull report: data/predict-report.txt on GitHub`);
}

async function daily_call() {
  let st = { calls: [] }; try { st = JSON.parse(fs.readFileSync(STORE, "utf8")); } catch (e) {}
  const K = await daily(200), ind = indicators(K), i = K.length - 1, k = K[i];
  const msgs = [];
  // grade the call made for the day that just closed
  const pend = st.calls.find(c => c.for === day(k.t) && c.right === undefined);
  if (pend) {
    const prev = K.find(x => day(x.t) === pend.from), mv = prev ? (k.c / prev.c - 1) * 100 : 0;
    pend.close = k.c; pend.move = +mv.toFixed(2); pend.right = pend.dir === "NONE" ? null : (pend.dir === "UP") === (mv > 0);
    const done = st.calls.filter(c => c.right === true || c.right === false), right = done.filter(c => c.right).length;
    const strong = done.filter(c => Math.abs(c.score) >= 3);
    msgs.push(`${pend.right === null ? "⚪" : pend.right ? "✅" : "❌"} <b>Yesterday's ${SYM} call: ${pend.dir}</b> → closed ${mv >= 0 ? "+" : ""}${mv.toFixed(2)}% (${k.c.toFixed(2)})${pend.right === null ? " · no call made" : pend.right ? " · right" : " · wrong"}\n` +
      `Scorecard: <b>${right} right of ${done.length} (${pct(right, done.length)})</b>${strong.length ? ` · strong calls ${pct(strong.filter(c => c.right).length, strong.length)} of ${strong.length}` : ""}`);
  }
  // today's call for tomorrow
  if (!st.calls.find(c => c.from === day(k.t))) {
    const c = callAt(K, i, ind), plus = Object.entries(c.f).filter(([, v]) => v > 0).map(([x]) => LAB[x]), minus = Object.entries(c.f).filter(([, v]) => v < 0).map(([x]) => LAB[x]);
    st.calls.push({ from: day(k.t), for: day(k.t + 864e5), dir: c.dir, score: c.score, at: k.c, f: c.f });
    const conf = Math.abs(c.score) >= 3 ? "strong" : Math.abs(c.score) >= 2 ? "medium" : Math.abs(c.score) === 1 ? "weak" : "none";
    msgs.push(`🔮 <b>${SYM} call for ${day(k.t + 864e5)}: ${c.dir === "UP" ? "🟢 UP" : c.dir === "DOWN" ? "🔴 DOWN" : "⚪ NO CALL"}</b> (score ${c.score > 0 ? "+" : ""}${c.score}, ${conf})\n` +
      `Daily close ${k.c.toFixed(2)} · RSI ${c.rsi.toFixed(0)}\n` +
      (plus.length ? `✓ up: ${plus.join(", ")}\n` : "") + (minus.length ? `✗ down: ${minus.join(", ")}\n` : "") +
      `<i>Graded tomorrow at the daily close. Not financial advice.</i>`);
  }
  st.calls = st.calls.slice(-400);
  fs.writeFileSync(STORE, JSON.stringify(st));
  if (msgs.length) { await send(msgs.join("\n\n")); await publish(`data/predictions-${SYM}.json`, JSON.stringify(st, null, 1), `predict: ${SYM} ${day(k.t)}`); }
  console.log(`${SYM} prediction: ${msgs.length ? "posted" : "already done today"}`);
}

(REQ.mode === "backtest" ? backtest() : daily_call()).catch(e => { console.error("prediction failed:", e.message); process.exit(1); });
