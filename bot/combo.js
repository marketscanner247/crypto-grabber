// 🧮 Combination search over the backtester's trade dump ({labs, trades:[{at, ct, tf, dir, sym, R, f:[label idx]}]}).
// Finds the conditions (single, pairs, triples) and a weighted score model that give the best win rate and average R
// with the smallest drawdown, while guarding against luck:
//   • split in time: "tuned" = first 2/3, "unseen" = last 1/3; a rule must be profitable in both
//   • minimum 100 trades (30+ unseen)
//   • luck line: the same search on shuffled results (30 times); real rules must beat the best shuffled result
//   • triples only from conditions chosen on the tuned part
// Then: risk controls (max open per direction, daily loss stop, equity-curve half size) and position sizing (Kelly).
"use strict";
const MIN_N = 100, MIN_U = 30, MIN_F = 40;

function rng(seed) { let x = seed >>> 0 || 1; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 4294967296; }; }
function shuffled(a, r) { const b = a.slice(); for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; }

function analyse(D, pop) {
  const T = D.trades.filter(pop.f).sort((a, b) => a.at - b.at), N = T.length;
  if (N < MIN_N * 2) return null;
  const t0 = T[0].at, t1 = T[N - 1].at, cut = t0 + (t1 - t0) * 2 / 3, isU = T.map(t => t.at >= cut);
  const R0 = T.map(t => t.R);
  // condition → list of trade indices
  const L = D.labs.map(() => []); T.forEach((t, i) => { for (const k of t.f) L[k].push(i); });
  const feats = L.map((l, k) => ({ k, l })).filter(x => x.l.length >= MIN_F && x.l.length <= N - MIN_F);
  const mask = feats.map(x => { const m = new Uint8Array(N); for (const i of x.l) m[i] = 1; return m; });
  const quick = (idx, R) => { let nt = 0, st = 0, nu = 0, su = 0, w = 0; for (const i of idx) { if (isU[i]) { nu++; su += R[i]; } else { nt++; st += R[i]; } if (R[i] > 0) w++; } return { n: idx.length, nt, nu, at: nt ? st / nt : 0, au: nu ? su / nu : 0, avg: (st + su) / idx.length, win: w / idx.length }; };
  // robust score: the weaker of the two periods, shrunk toward 0 for small samples
  const score = q => q.n >= MIN_N && q.nu >= MIN_U && q.at > 0 && q.au > 0 ? Math.min(q.at, q.au) * q.n / (q.n + 150) : -Infinity;
  const inter = (a, mb) => a.filter(i => mb[i]);
  function search(R, triples) {
    const out = [];
    const sing = feats.map((x, a) => ({ c: [x.k], idx: x.l, q: quick(x.l, R), a }));
    out.push(...sing);
    for (let a = 0; a < feats.length; a++) for (let b = a + 1; b < feats.length; b++) { const idx = inter(feats[a].l, mask[b]); if (idx.length >= MIN_N) out.push({ c: [feats[a].k, feats[b].k], idx, q: quick(idx, R) }); }
    if (triples) {   // conditions picked on the tuned part only
      const top = sing.filter(s => s.q.nt >= MIN_F).sort((x, y) => y.q.at - x.q.at).slice(0, 22).map(s => s.a);
      for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) { const ab = inter(feats[top[i]].l, mask[top[j]]); if (ab.length < MIN_N) continue;
        for (let k = j + 1; k < top.length; k++) { const idx = inter(ab, mask[top[k]]); if (idx.length >= MIN_N) out.push({ c: [feats[top[i]].k, feats[top[j]].k, feats[top[k]].k], idx, q: quick(idx, R) }); } }
    }
    for (const o of out) o.s = score(o.q);
    return out;
  }
  const real = search(R0, true), base = quick(T.map((_, i) => i), R0);
  // luck line: best score the same (singles + pairs) search finds when results are shuffled
  const r = rng(12345), luck = [];
  for (let p = 0; p < 30; p++) { const Rs = shuffled(R0, r); let best = -Infinity; for (const o of search(Rs, false)) if (o.s > best) best = o.s; luck.push(best); }
  luck.sort((a, b) => a - b); const luckLine = luck[Math.floor(luck.length * 0.95)] > 0 ? luck[Math.floor(luck.length * 0.95)] : 0;
  const passing = real.filter(o => o.s > -Infinity).sort((a, b) => b.s - a.s);
  // weighted score model: weights learned on the tuned part, threshold chosen on the tuned part, judged on the unseen part
  const tunedIdx = T.map((_, i) => i).filter(i => !isU[i]), tunedAvg = tunedIdx.reduce((a, i) => a + R0[i], 0) / tunedIdx.length;
  const W = new Float64Array(D.labs.length);
  feats.forEach((x, a) => { const tin = x.l.filter(i => !isU[i]); if (tin.length < MIN_F) return; const inAvg = tin.reduce((s, i) => s + R0[i], 0) / tin.length;
    const outN = tunedIdx.length - tin.length; if (outN < MIN_F) return; const outAvg = (tunedAvg * tunedIdx.length - inAvg * tin.length) / outN; W[x.k] = (inAvg - outAvg) * tin.length / (tin.length + 60); });
  const sc = T.map(t => t.f.reduce((s, k) => s + W[k], 0));
  let model = null;
  for (const keep of [0.2, 0.3, 0.4, 0.5, 0.6]) {
    const thr = tunedIdx.map(i => sc[i]).sort((a, b) => b - a)[Math.floor(tunedIdx.length * keep)];
    const idx = T.map((_, i) => i).filter(i => sc[i] >= thr), q = quick(idx, R0);
    if (!model || q.at > model.q.at) model = { keep, thr, idx, q };
  }
  const topW = [...W].map((w, k) => [k, w]).filter(x => x[1] !== 0).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 10);
  return { pop: pop.name, T, N, cut, base, passing, luckLine, model, topW, isU };
}

// trades taken under risk controls → equity path stats
function riskSim(T, idx, opt = {}) {
  const maxDir = opt.maxDir || Infinity, dayStop = opt.dayStop || Infinity, eqF = !!opt.eq;
  const open = [], day = {}, taken = []; let eq = 0, pk = 0, dd = 0, wins = 0, last = [];
  for (const i of idx.slice().sort((a, b) => T[a].at - T[b].at)) {
    const t = T[i]; for (let j = open.length - 1; j >= 0; j--) if (open[j].ct <= t.at) open.splice(j, 1);
    if (open.filter(o => o.dir === t.dir).length >= maxDir) continue;
    const d = Math.floor(t.at / 864e5); if ((day[d] || 0) <= -dayStop) continue;
    const size = eqF && last.length >= 20 && last.slice(-20).reduce((a, b) => a + b, 0) < -5 ? 0.5 : 1;
    open.push(t); taken.push(t); const r = t.R * size; day[d] = (day[d] || 0) + r; last.push(r);
  }
  for (const t of taken.slice().sort((a, b) => a.ct - b.ct)) { }
  // equity in close order
  const ev = taken.map(t => t).sort((a, b) => a.ct - b.ct); let sizeIdx = 0;
  for (const t of ev) { eq += t.R; pk = Math.max(pk, eq); dd = Math.min(dd, eq - pk); if (t.R > 0) wins++; }
  return { n: taken.length, tot: eq, avg: taken.length ? eq / taken.length : 0, win: taken.length ? wins / taken.length : 0, dd };
}
function kelly(T, idx) { const w = idx.filter(i => T[i].R > 0).map(i => T[i].R), l = idx.filter(i => T[i].R <= 0).map(i => -T[i].R); if (!w.length || !l.length) return null;
  const p = w.length / idx.length, b = (w.reduce((a, x) => a + x, 0) / w.length) / (l.reduce((a, x) => a + x, 0) / l.length); return { p, b, f: p - (1 - p) / b }; }

function report(D, meta = "") {
  const pops = [{ name: "all trades", f: () => true }, { name: "longs", f: t => t.dir > 0 }, { name: "shorts", f: t => t.dir < 0 }];
  for (const tf of [...new Set(D.trades.map(t => t.tf))]) { pops.push({ name: `${tf} only`, f: t => t.tf === tf }); pops.push({ name: `${tf} longs`, f: t => t.tf === tf && t.dir > 0 }); pops.push({ name: `${tf} shorts`, f: t => t.tf === tf && t.dir < 0 }); }
  const f = v => (v >= 0 ? "+" : "") + v.toFixed(2), pc = v => `${Math.round(v * 100)}%`, lab = c => c.map(k => D.labs[k]).join("  +  ");
  const dd = (T, idx) => { let e = 0, p = 0, m = 0; for (const i of idx.slice().sort((a, b) => T[a].ct - T[b].ct)) { e += T[i].R; p = Math.max(p, e); m = Math.min(m, e - p); } return m; };
  const L = [`COMBINATION SEARCH ${meta}`, `${D.trades.length} trades, ${D.labs.length} conditions. R after fees. "tuned" = first 2/3 of the period, "unseen" = last 1/3.`,
    `A rule passes only with ${MIN_N}+ trades (${MIN_U}+ unseen) and profit in BOTH parts. "luck line" = the best score the same search finds on shuffled results;`,
    `rules above it are unlikely to be luck. Score = the weaker period's average R, shrunk for small samples.`, ""];
  const champions = [];
  for (const pop of pops) {
    const A = analyse(D, pop); if (!A) continue;
    const real = A.passing.filter(o => o.s > A.luckLine);
    L.push(`━━ ${pop.name.toUpperCase()} · ${A.N} trades · baseline win ${pc(A.base.win)}, avg ${f(A.base.avg)}R (tuned ${f(A.base.at)}, unseen ${f(A.base.au)}) · luck line ${A.luckLine.toFixed(3)}`);
    L.push(`${A.passing.length} rules profitable in both parts, ${real.length} above the luck line. Best:`);
    for (const o of A.passing.slice(0, 8)) L.push(`  ${o.s > A.luckLine ? "★" : "·"} ${lab(o.c)}\n      n=${o.q.n} win ${pc(o.q.win)} avg ${f(o.q.avg)}R · tuned ${f(o.q.at)} (${o.q.nt}) · unseen ${f(o.q.au)} (${o.q.nu}) · worst drop ${dd(A.T, o.idx).toFixed(1)}R`);
    const m = A.model;
    L.push(`  Score model (weights from the tuned part, top ${Math.round(m.keep * 100)}% by score): n=${m.q.n} win ${pc(m.q.win)} avg ${f(m.q.avg)}R · tuned ${f(m.q.at)} · unseen ${f(m.q.au)} · worst drop ${dd(A.T, m.idx).toFixed(1)}R`);
    L.push(`    biggest weights: ${A.topW.slice(0, 6).map(([k, w]) => `${D.labs[k]} ${w >= 0 ? "+" : ""}${w.toFixed(2)}`).join(" · ")}`);
    const best = real[0] || (m.q.au > 0 && m.q.at > 0 ? { c: null, idx: m.idx, q: m.q, model: true } : null);
    if (best) champions.push({ pop: pop.name, A, best });
    L.push("");
  }
  // the overall winner: highest unseen avg R per unit of drawdown, then risk controls and sizing
  L.push("━━ BEST OPTIONS, with risk controls (simulated in time order) ━━");
  champions.sort((a, b) => (b.best.q.au * Math.sqrt(b.best.q.n)) - (a.best.q.au * Math.sqrt(a.best.q.n)));
  for (const ch of champions.slice(0, 5)) {
    const T = ch.A.T, idx = ch.best.idx, name = ch.best.c ? lab(ch.best.c) : "score model";
    const raw = riskSim(T, idx), c1 = riskSim(T, idx, { maxDir: 2 }), c2 = riskSim(T, idx, { maxDir: 2, dayStop: 3 }), c3 = riskSim(T, idx, { maxDir: 2, dayStop: 3, eq: true }), k = kelly(T, idx);
    L.push(`▶ ${ch.pop}: ${name}`);
    L.push(`   as is:                         n=${raw.n} win ${pc(raw.win)} total ${f(raw.tot)}R avg ${f(raw.avg)}R worst drop ${raw.dd.toFixed(1)}R`);
    L.push(`   + max 2 open per direction:    n=${c1.n} win ${pc(c1.win)} total ${f(c1.tot)}R avg ${f(c1.avg)}R worst drop ${c1.dd.toFixed(1)}R`);
    L.push(`   + daily stop at −3R:           n=${c2.n} win ${pc(c2.win)} total ${f(c2.tot)}R avg ${f(c2.avg)}R worst drop ${c2.dd.toFixed(1)}R`);
    L.push(`   + half size after a bad run:   n=${c3.n} total ${f(c3.tot)}R worst drop ${c3.dd.toFixed(1)}R`);
    if (k) L.push(`   sizing: win ${pc(k.p)}, average win ${k.b.toFixed(2)}× the average loss → Kelly ${pc(Math.max(0, k.f))}; use a quarter of it, capped at 1% risk per trade → ${Math.min(1, Math.max(0, k.f) * 25).toFixed(2)}% · at that risk the worst drop ≈ ${(Math.abs(c2.dd) * Math.min(1, Math.max(0, k.f) * 25)).toFixed(0)}% of the account`);
    L.push("");
  }
  if (!champions.length) L.push("Nothing passed: no condition or combination was profitable in both the tuned and unseen periods with enough trades.");
  return { text: L.join("\n"), champions: champions.slice(0, 5).map(c => ({ pop: c.pop, rule: c.best.c ? c.best.c.map(k => D.labs[k]) : "score model", n: c.best.q.n, win: c.best.q.win, avg: c.best.q.avg, tuned: c.best.q.at, unseen: c.best.q.au })) };
}
module.exports = { report };
if (require.main === module) { const D = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8")); console.log(report(D, process.argv[3] || "").text); }
