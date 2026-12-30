// 📡 TradingView webhook receiver. TradingView alerts (any indicator, including protected ones) POST here; each one is
// posted to Telegram and kept in bot/tv.json so the setup alerts can say "TradingView agrees / disagrees".
// Security: the URL carries a long random secret (CG_TV_SECRET), only TradingView's four webhook IPs are accepted,
// bodies are capped at 8 KB and there is a rate limit. TradingView only calls ports 80/443 and waits at most 3 seconds,
// so we answer at once and send to Telegram afterwards.
"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const SECRET = process.env.CG_TV_SECRET || "", PORT = +process.env.HOOK_PORT || 80;
const TOKEN = process.env.TELEGRAM_TOKEN || "", CHAT = process.env.TV_CHAT_ID || process.env.TELEGRAM_CHAT_ID || "";
const TV_IPS = new Set(["52.89.214.238", "34.212.75.30", "54.218.53.128", "52.32.178.7"]);
const ANY_IP = String(process.env.HOOK_ANY_IP || "") === "true";   // tests only
const STORE = path.join(__dirname, "tv.json"), KEEP = 300;
const TZ = process.env.TZ_NAME || "America/Toronto";
if (SECRET.length < 24) { console.error("No CG_TV_SECRET set (run: cg tv)"); process.exit(1); }

const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
// "BINANCE:BTCUSDT.P" → "BTC"
const baseOf = t => String(t || "").toUpperCase().replace(/^[A-Z0-9_]+:/, "").replace(/\.P$|PERP$/, "").replace(/(USDT|USDC|USD|BUSD|FDUSD)$/, "");
const sideOf = s => { s = String(s || "").toLowerCase(); return /\b(buy|long|bull|bullish|up)\b/.test(s) ? "long" : /\b(sell|short|bear|bearish|down)\b/.test(s) ? "short" : ""; };
const tfOf = v => { v = String(v || "").trim(); if (!v) return ""; if (/^\d+$/.test(v)) { const m = +v; return m % 1440 === 0 ? m / 1440 + "d" : m % 60 === 0 ? m / 60 + "h" : m + "m"; } return v.replace(/^1?D$/i, "1d").replace(/^1?W$/i, "1w").replace(/^(\d+)D$/i, "$1d").replace(/^(\d+)W$/i, "$1w"); };

function parse(body) {
  let j = null; try { j = JSON.parse(body); } catch (e) { /* plain-text alert */ }
  if (j && typeof j === "object" && !Array.isArray(j)) {
    const text = j.msg || j.message || j.text || j.comment || "";
    const action = j.action || j.side || j.signal || j.dir || "";
    return { ticker: j.ticker || j.symbol || "", tf: tfOf(j.tf || j.interval || j.timeframe), side: sideOf(action) || sideOf(text), action: String(action),
      price: j.price ?? j.close ?? null, ind: j.indicator || j.name || j.alert || "", text: String(text) };
  }
  const t = String(body).trim(), tk = (t.match(/\b([A-Z]{2,}:)?[A-Z0-9]{2,15}(USDT|USDC|USD)(\.P)?\b/) || [])[0] || "";
  return { ticker: tk, tf: "", side: sideOf(t), action: "", price: null, ind: "", text: t };
}

function store(a) {
  let L = []; try { L = JSON.parse(fs.readFileSync(STORE, "utf8")); } catch (e) {}
  L.push(a); if (L.length > KEEP) L = L.slice(-KEEP);
  const tmp = STORE + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(L)); fs.renameSync(tmp, STORE);
}

async function send(html) {
  if (!TOKEN || !CHAT) { console.log("[dry run] " + html.replace(/<[^>]+>/g, "")); return; }
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: CHAT, text: html, parse_mode: "HTML", disable_web_page_preview: true }) });
      const j = await r.json(); if (j.ok) return; console.error("Telegram said:", j.description);
      if (r.status !== 429) return; await new Promise(res => setTimeout(res, ((j.parameters && j.parameters.retry_after) || 3) * 1000));
    } catch (e) { console.error("Telegram send failed:", e.message); await new Promise(res => setTimeout(res, 2000)); }
  }
}

let win = [];   // rate limit: 30 alerts a minute
const server = http.createServer((req, res) => {
  const ip = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  const deny = (code) => { res.writeHead(code); res.end(); };
  if (req.method !== "POST") return deny(404);
  if (!ANY_IP && !TV_IPS.has(ip)) return deny(403);
  const m = /^\/tv\/([A-Za-z0-9_-]+)\/?$/.exec(req.url || "");
  if (!m || !same(m[1], SECRET)) return deny(404);
  const now = Date.now(); win = win.filter(t => now - t < 60000); if (win.length >= 30) return deny(429); win.push(now);
  let body = "", big = false;
  req.on("data", c => { if (big) return; body += c; if (body.length > 8192) { big = true; deny(413); req.destroy(); } });
  req.on("end", () => {
    if (big) return;
    res.writeHead(200, { "content-type": "text/plain" }); res.end("ok");
    const a = { t: now, ...parse(body) }; a.base = baseOf(a.ticker);
    try { store(a); } catch (e) { console.error("store failed:", e.message); }
    const icon = a.side === "long" ? "🟢" : a.side === "short" ? "🔴" : "📡";
    const head = `${icon} <b>TradingView${a.ind ? ` · ${esc(a.ind)}` : ""}${a.base ? ` · ${esc(a.base)}` : ""}${a.tf ? ` ${esc(a.tf)}` : ""}</b>`;
    const line2 = [a.action && esc(a.action.toUpperCase()), a.price != null && a.price !== "" && `at ${esc(a.price)}`].filter(Boolean).join(" ");
    const when = new Date(now).toLocaleTimeString("en-CA", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
    send(`${head}\n${line2 ? line2 + "\n" : ""}${a.text && a.text !== a.action ? esc(a.text.slice(0, 1500)) + "\n" : ""}<i>${when}</i>`);
    console.log(`${new Date(now).toISOString()} alert ${a.base || "?"} ${a.tf} ${a.side || "-"} ${a.ind || ""}`.trim());
  });
});
server.on("clientError", (e, s) => { try { s.end("HTTP/1.1 400 Bad Request\r\n\r\n"); } catch (x) {} });
server.listen(PORT, () => console.log(`TradingView webhook receiver listening on port ${PORT}`));
