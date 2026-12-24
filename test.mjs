// ─────────────────────────────────────────────────────────────────────────
// REGRESSION SUITE — run with:  node test.mjs
//
// Pure logic only: no network, no Telegram, no files. Runs in milliseconds so
// there's no excuse to skip it before a deploy.
//
// Every case here is a bug that actually shipped, or an invariant that was
// verified once by hand and must never silently drift. The detection rules
// changed five times in two days; this is what stops the sixth change from
// quietly breaking the fifth.
// ─────────────────────────────────────────────────────────────────────────
import { recordSetup, resolveOpen, agg, slice } from "./paper.mjs";
import { decide, matchesFilters, todayR, openCount, execStats } from "./exec.mjs";
import { detectSweep } from "./detector.mjs";
import { detectSOLFib } from "./solfib.mjs";
import { detectOTE } from "./ote.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? "  → " + extra : ""}`); }
};
const group = (n) => console.log(`\n${n}`);

// ── paper book ───────────────────────────────────────────────────────────
group("paper book");
{
  const book = { seq: 1, rows: [] };
  const base = { instKey: "V75", level: 0.618, dir: "SHORT", entry: 100, stop: 110, target: 80, source: "solfib" };
  const ep = 1783000800;
  const a = recordSetup(book, { ...base, tf: 15, setupId: `SOLFIB:SHORT:${ep}` });
  const b = recordSetup(book, { ...base, tf: 60, setupId: `SOLFIB:SHORT:${ep}` });
  // SHIPPED BUG: key lacked tf, so a 1H setup sharing a bar epoch with a 15m
  // one was dropped — corrupting the tf-vs-tf comparison the book exists for.
  ok("same bar epoch on two timeframes both record", !!a && !!b && book.rows.length === 2);
  ok("same timeframe still deduped", recordSetup(book, { ...base, tf: 15, setupId: `SOLFIB:SHORT:${ep}` }) === null);
  ok("rejects inverted geometry (stop past entry for a short)",
    recordSetup(book, { ...base, tf: 5, stop: 90, setupId: "X" }) === null);
  ok("rejects non-finite prices",
    recordSetup(book, { ...base, tf: 5, entry: NaN, setupId: "Y" }) === null);
  ok("R:R computed from risk, not range", a.rr === 2); // risk 10, reward 20

  // SHIPPED BUG (the expensive one): entry was booked at the fib LEVEL while
  // the outcome walk began at the triggering bar's CLOSE — which has already
  // moved past that level, since closing past it is what fires the alert. That
  // free head start manufactured a positive expectancy on Deriv synthetics,
  // which are random number generators and cannot hold an edge. Observed win
  // rates (43/28/16% at 0.618/0.786/0.886) matched the driftless random-walk
  // prediction for a favourable start (43.2/26.4/16.4%) almost exactly.
  // Entry must be the price available when the alert lands.
  const b2 = { seq: 1, rows: [] };
  const alertClose = 97;   // price closed 3 past the 0.618 level, in our favour
  const levelPrice = 100;
  const rec = recordSetup(b2, { instKey: "V75", tf: 15, level: 0.618, dir: "SHORT",
    entry: alertClose, levelPrice, stop: 110, target: 60, setupId: "BIAS", source: "solfib" });
  ok("entry is the tradeable price, not the fib level", rec.entry === alertClose);
  ok("fib level retained for reference only", rec.levelPrice === levelPrice);
  ok("R:R measured from the real entry, not the level",
    rec.rr === +(37 / 13).toFixed(3), `got ${rec.rr}`); // reward 97-60, risk 110-97
}
{
  const mk = (openedAt) => ({ seq: 1, rows: [{ id: 1, key: "K|15|0.618", instKey: "V75", tf: 15,
    level: 0.618, dir: "LONG", entry: 100, stop: 90, target: 120, rr: 2, openedAt, status: "open" }] });
  const bars = []; for (let i = 0; i < 250; i++) bars.push({ t: 500000 + i * 900, open: 100, high: i === 240 ? 125 : 101, low: 99, close: 100 });
  const stale = mk(1000);
  await resolveOpen(stale, async () => bars);
  // SHIPPED BUG: window started after entry, so the walk missed the real
  // first touch and reported a WIN for a position that may already have been
  // stopped out before the data began.
  ok("entry predating the data window resolves 'unknown', never a fabricated win",
    stale.rows[0].outcome === "unknown", `got ${stale.rows[0].outcome}`);
  const good = mk(500000);
  await resolveOpen(good, async () => bars);
  ok("valid window still resolves normally", good.rows[0].outcome === "win");

  // A setup opens seconds INTO a bar (the poll runs just after the prior
  // close), so the entry bar must be present in the data and must be walked.
  const stopFirst = mk(500030);
  await resolveOpen(stopFirst, async () => [{ t: 500000, open: 100, high: 105, low: 88, close: 89 }]);
  ok("stop before target is a loss at -1R", stopFirst.rows[0].outcome === "loss" && stopFirst.rows[0].R === -1);

  const both = mk(500030);
  await resolveOpen(both, async () => [{ t: 500000, open: 100, high: 125, low: 88, close: 100 }]);
  ok("stop and target in one candle counts as a loss and is flagged ambiguous",
    both.rows[0].outcome === "loss" && both.rows[0].ambiguous === true);

  // SHIPPED BUG: the resolver kept only bars STARTING after openedAt, skipping
  // the bar the trade was actually inside — the very bar where a tight stop is
  // most often taken. That turned stop-outs into wins, worst at 0.886 whose
  // stop sits ~11% of the leg away.
  const entryBar = mk(500030);
  await resolveOpen(entryBar, async () => [
    { t: 500000, open: 100, high: 105, low: 89, close: 99 },   // stop at 90 hit HERE
    { t: 500900, open: 99, high: 125, low: 98, close: 124 },   // target later
  ]);
  ok("the bar containing entry is walked, not skipped", entryBar.rows[0].outcome === "loss");
}
{
  const a = agg([{ outcome: "unknown", R: 0 }, { outcome: "win", R: 2 }, { outcome: "loss", R: -1 }]);
  ok("'unknown' excluded from win-rate and expectancy", a.n === 2 && a.unknown === 1 && a.winPct === 50);
  ok("expectancy is mean R over settled rows", a.expR === 0.5);

  // SHIPPED BUG: breakeven came from the AVERAGE planned R:R. When close
  // targets win often and far targets lose, that average is dragged up by
  // the far ones and the bar looks far too low. This bucket loses money
  // (6 wins paying 0.5R, 4 losses at -1R) yet the old formula printed
  // "60% win (needed 19%)", a loser dressed as a winner.
  const skew = agg([
    ...Array.from({ length: 6 }, () => ({ outcome: "win", R: 0.5, rr: 0.5 })),
    ...Array.from({ length: 4 }, () => ({ outcome: "loss", R: -1, rr: 10 })),
  ]);
  ok("breakeven reflects what winners actually paid", skew.bePct === 67, `got ${skew.bePct}`);
  ok("a losing bucket can never show win% above its breakeven",
    skew.expR < 0 && skew.winPct < skew.bePct);
}

// ── execution gates ──────────────────────────────────────────────────────
group("execution engine");
{
  const size = { riskUsd: 5, dist: 10, note: "0.5u" };
  const cfg = { execMaxOpen: 3, execDailyLossCapR: 3 };
  const book = { seq: 1, rows: [] };
  const mkSetup = (id) => {
    const r = recordSetup(book, { instKey: "V50", tf: 30, level: 0.618, dir: "LONG",
      entry: 100, stop: 90, target: 120, setupId: id, source: "solfib" });
    return { instKey: "V50", tf: 30, level: 0.618, dir: "LONG", entry: 100, stop: 90,
      target: 120, rr: 2, paperKey: r.key, source: "solfib" };
  };
  ok("defaults to shadow — never live without an explicit flag",
    decide({ seq: 1, halted: false, rows: [] }, book, mkSetup("m1"), cfg, size).mode === "shadow");
  ok("live only when execLive is exactly true",
    decide({ seq: 1, halted: false, rows: [] }, book, mkSetup("m2"), { ...cfg, execLive: true }, size).mode === "live");
  ok("no account configured blocks the order",
    decide({ seq: 1, halted: false, rows: [] }, book, mkSetup("m3"), cfg, null).status === "skipped");
  ok("halt blocks the order",
    decide({ seq: 1, halted: true, rows: [] }, book, mkSetup("m4"), cfg, size).status === "skipped");

  const ex = { seq: 1, halted: false, rows: [] };
  for (const id of ["c1", "c2", "c3"]) decide(ex, book, mkSetup(id), cfg, size);
  ok("max concurrent positions enforced",
    decide(ex, book, mkSetup("c4"), cfg, size).reason.includes("max concurrent"));

  for (const p of book.rows) { p.status = "closed"; p.outcome = "loss"; p.R = -1; }
  ok("realised daily loss is summed from settled orders", todayR(book, ex) === -3);
  ok("settled orders no longer count as open exposure", openCount(book, ex) === 0);
  ok("daily loss cap halts further orders",
    decide(ex, book, mkSetup("c5"), cfg, size).reason.includes("daily loss cap"));

  const dup = mkSetup("d1");
  const exd = { seq: 1, halted: false, rows: [] };
  decide(exd, book, dup, { execMaxOpen: 99, execDailyLossCapR: 0 }, size);
  ok("same setup cannot be ordered twice",
    decide(exd, book, dup, { execMaxOpen: 99, execDailyLossCapR: 0 }, size).reason.includes("duplicate"));

  const before = execStats(exd, book);
  ok("an order awaiting its outcome counts as open, not settled",
    before.taken === 1 && before.settled === 0 && before.open === 1);
  const prow = book.rows.find((x) => x.key === dup.paperKey);
  Object.assign(prow, { status: "closed", outcome: "win", R: 2 });
  const after = execStats(exd, book);
  ok("once the paper row settles the order inherits real R and $",
    after.settled === 1 && after.totalR === 2 && after.usd === 10);
}
{
  const s = { instKey: "V50", tf: 30, level: 0.886, aged: false, manip: true, source: "solfib" };
  ok("empty filter list takes everything (correct for shadow)", matchesFilters(s, []).ok);
  ok("filter matches on every field", matchesFilters(s, [{ inst: "V50", tf: 30, level: 0.886, manip: true }]).ok);
  ok("non-matching filter rejects", !matchesFilters(s, [{ inst: "V75" }]).ok);
  ok("partial filter still matches", matchesFilters(s, [{ level: 0.886 }]).ok);
  ok("boolean false is honoured, not treated as absent", !matchesFilters(s, [{ manip: false }]).ok);
}

// ── detection invariants ─────────────────────────────────────────────────
group("detection");
{
  const bar = (o, h, l, c) => ({ t: 0, open: o, high: h, low: l, close: c });
  ok("double sweep requires BOTH sides taken",
    detectSweep(bar(10, 12, 8, 11), bar(11, 13, 7, 12)) !== null);
  ok("one-sided sweep is not a signal",
    detectSweep(bar(10, 12, 8, 11), bar(11, 13, 9, 12)) === null);
  ok("bullish close reads the LOW sweep as the manipulation",
    detectSweep(bar(10, 12, 8, 11), bar(11, 13, 7, 12)).manipSide === "low");
  ok("bearish close reads the HIGH sweep as the manipulation",
    detectSweep(bar(10, 12, 8, 11), bar(11, 13, 7, 9)).manipSide === "high");
  ok("doji (close == open) has no readable intent",
    detectSweep(bar(10, 12, 8, 11), bar(11, 13, 7, 11)) === null);
}
{
  // A pure uptrend has no swept high, so nothing may fire. Guards against a
  // detector that "finds" structure in any series it is handed.
  const up = []; for (let i = 0; i < 120; i++) up.push({ t: 1700000000 + i * 3600, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i });
  ok("monotonic uptrend produces no SHORT setup", !detectSOLFib(up, { tfMin: 60 }).some((s) => s.dir === "SHORT"));
  ok("monotonic uptrend produces no OTE", detectOTE(up) === null);
  ok("empty and tiny inputs are safe", detectSOLFib([], { tfMin: 60 }).length === 0 && detectOTE([]) === null);
}
{
  // Every emitted setup must be internally coherent, whatever the input.
  const rnd = []; let p = 1000;
  let seed = 42; const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 400; i++) { const o = p, h = p + rand() * 10, l = p - rand() * 10; p = l + rand() * (h - l); rnd.push({ t: 1700000000 + i * 3600, open: o, high: h, low: l, close: p }); }
  const setups = detectSOLFib(rnd, { dispMult: 2, tfMin: 60 });
  let coherent = true;
  for (const s of setups) {
    const L = s.levels;
    if (s.dir === "SHORT") { if (!(L[0.5] < L[0.618] && L[0.618] < L[0.786] && L[0.786] < L[0.886] && L[0.886] < s.solX)) coherent = false; }
    else { if (!(L[0.5] > L[0.618] && L[0.618] > L[0.786] && L[0.786] > L[0.886] && L[0.886] > s.solX)) coherent = false; }
    if (!(s.leg > 0) || !isFinite(s.dispX)) coherent = false;
  }
  ok(`fib ladder ordered and stop beyond every level (${setups.length} setups)`, coherent);
}

// ── position sizing ──────────────────────────────────────────────────────
group("position sizing");
{
  const { positionSize } = await import("./risk.mjs");
  // $500 at 1% = $5 risk against a stormy $36.39 Gold stop = 0.137 oz.
  const tiny = await positionSize({ key: "XAUUSD" }, 4000, 4000 - 36.39, 500, 1);
  ok("tiny Gold size is never printed as 0.00 lots", tiny && !/0\.00 std lots/.test(tiny.note), tiny && tiny.note);
  ok("below 0.01 lot warns what the smallest trade really risks",
    tiny && /Below 0\.01 lot/.test(tiny.note) && /\$36\.39/.test(tiny.note));
  const normal = await positionSize({ key: "XAUUSD" }, 4000, 4000 - 5, 5000, 1);
  ok("a normal-sized Gold position carries no warning", normal && !/Below 0\.01 lot/.test(normal.note) && /10\.00 oz/.test(normal.note));
}

// ── market weather ───────────────────────────────────────────────────────
group("market weather");
{
  const { weatherReport, forecastWalk } = await import("./weather.mjs");
  const T0 = 1699999200; // on an hour boundary
  // flat-priced 1H candles whose SIZE follows sizeAt(i), so pctRange is exact
  const mk = (n, sizeAt) => Array.from({ length: n }, (_, i) => {
    const r = sizeAt(i);
    return { t: T0 + i * 3600, open: 100, high: 100 * (1 + r / 2), low: 100 * (1 - r / 2), close: 100 };
  });
  const after = (bars) => bars[bars.length - 1].t + 3600 + 60; // just after the last candle closed

  const storm = mk(1500, (i) => (i >= 1480 ? 0.03 : 0.01));
  const ws = weatherReport(storm, { now: after(storm) });
  ok("a sudden run of big candles reads STORMY", ws.ok && ws.label === "stormy" && ws.vsNormal > 1, JSON.stringify({ label: ws.label, x: ws.vsNormal }));

  const hush = mk(1500, (i) => (i >= 1480 ? 0.005 : 0.02));
  const wc = weatherReport(hush, { now: after(hush) });
  ok("a sudden run of tiny candles reads CALM", wc.ok && wc.label === "calm" && wc.vsNormal < 1, JSON.stringify({ label: wc.label, x: wc.vsNormal }));

  // CAUSALITY: the forecast at candle j must not change when later candles
  // exist. Compare the live report cut at j with the full walk's value at j.
  let s = 777;
  const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const noisy = mk(1500, () => 0.005 + 0.02 * r());
  const cut = noisy.slice(0, 1300);
  const live = weatherReport(cut, { now: after(cut) });
  let full = null;
  forecastWalk(noisy, 60, 4, (j, f) => { if (j === 1299) full = f; });
  ok("forecast uses no future candles (cut chart == full chart at that moment)",
    live.ok && full && Math.abs(live.candleNow / 100 - full.combined) < 1e-12);

  const forming = weatherReport(noisy, { now: noisy[1499].t + 1800 });
  ok("the candle still forming is ignored", forming.ok && forming.asOf === noisy[1498].t + 3600);

  const weekend = weatherReport(noisy, { now: noisy[1499].t + 3600 * 40 });
  ok("a stale chart reports market closed instead of a forecast", !weekend.ok && weekend.closed === true);

  const s80 = weatherReport(noisy, { now: after(noisy), survival: 0.8 });
  const s95 = weatherReport(noisy, { now: after(noisy), survival: 0.95 });
  ok("stop width is positive and widens when asked to survive more often",
    s80.stopDist > 0 && s95.stopDist >= s80.stopDist);

  ok("too little history refuses to guess", weatherReport(noisy.slice(0, 300), { now: after(noisy.slice(0, 300)) }).ok === false);
}

// ── first-hour rule ──────────────────────────────────────────────────────
group("first-hour rule");
{
  const { settleFirstHour } = await import("./firsthour.mjs");
  const T0 = 1700006400; // a 4H boundary
  // 22 flat 4H candles, each 2% tall, so "half a normal 4H candle" = 1% of price
  const bars4 = Array.from({ length: 23 }, (_, i) => ({ t: T0 + i * 14400, open: 100, high: 101, low: 99, close: 100 }));
  const iB = 21, bT = bars4[iB].t, cT = bars4[iB + 1].t;
  const hour = (t, open, close, extra = {}) => ({ t, open, high: Math.max(open, close), low: Math.min(open, close), close, ...extra });
  const up = [hour(cT, 100, 100.3), hour(cT + 3600, 100.3, 100.4)];

  ok("waits while C's first hour is still running",
    settleFirstHour({ instKey: "XAUUSD", dir: "LONG", bT }, bars4, [hour(cT, 100, 100.2)], cT + 1800).status === "wait");

  const L = settleFirstHour({ instKey: "XAUUSD", dir: "LONG", bT }, bars4, up, cT + 3700);
  ok("long, first hour up: booked 'your way' at the hour's close with 1% stop and target",
    L.status === "ready" && L.setup.grade === "your way" && L.setup.entry === 100.3 &&
    Math.abs(L.setup.stop - 100.3 * 0.99) < 1e-9 && Math.abs(L.setup.target - 100.3 * 1.01) < 1e-9 && L.setup.openedAt === cT + 3600,
    JSON.stringify(L.setup));
  ok("move measured in stop units (0.3% up / 1% stop ≈ 0.3)", L.status === "ready" && Math.abs(L.setup.move - 0.3 / 1.003) < 1e-6);

  const S = settleFirstHour({ instKey: "XAUUSD", dir: "SHORT", bT }, bars4, up, cT + 3700);
  ok("short, first hour up: booked 'against', stop above entry", S.status === "ready" && S.setup.grade === "against" && S.setup.stop > S.setup.entry);

  // CAUSALITY: candle B and C's own size must not set the stop distance
  const big = bars4.map((b, i) => (i >= iB ? { ...b, high: 120, low: 80 } : b));
  const L2 = settleFirstHour({ instKey: "XAUUSD", dir: "LONG", bT }, big, up, cT + 3700);
  ok("stop distance uses only the 20 candles before B", L2.status === "ready" && L2.setup.stop === L.setup.stop);

  ok("C with no hour starting at its open is dropped, not guessed",
    settleFirstHour({ instKey: "XAUUSD", dir: "LONG", bT }, bars4, [hour(cT + 3600, 100, 100.2)], cT + 7300).status === "drop");

  // the resolver must start AFTER the first hour: a pre-entry dip under the stop is not a loss
  const book = { seq: 1, rows: [] };
  const row = recordSetup(book, L.setup);
  const walk = [hour(cT, 100, 100.3, { low: 98 }), hour(cT + 3600, 100.3, 101.5)];
  const res = await resolveOpen(book, async () => walk);
  ok("booked late, it still settles from the true entry time (pre-entry dip ignored → win)",
    row && row.openedAt === cT + 3600 && res.resolved === 1 && book.rows[0].outcome === "win", JSON.stringify(book.rows[0]));

  const { firstHourWeekly } = await import("./commands.mjs");
  ok("Sunday summary stays silent until the test has booked anything", firstHourWeekly({ rows: [] }, cT) === null);
  const wk = firstHourWeekly(book, cT);
  ok("Sunday summary counts this week's trade and progress toward 100",
    wk && wk.includes("1 booked") && wk.includes("your way 1 won of 1") && wk.includes("1/100"), wk);
  const later = firstHourWeekly(book, cT + 30 * 86400);
  ok("a later week shows 0 booked but keeps the running total", later && later.includes("0 booked") && later.includes("1/100"));
}

// ── risk card ────────────────────────────────────────────────────────────
group("risk card");
{
  const { riskCardText, lossToday, dayStart } = await import("./risk-card.mjs");
  const storm = { ok: true, label: "stormy", vsNormal: 1.6, survival: 0.8, stopDist: 18.4, price: 2400 };
  const acct = { balance: 1000, riskPct: 1, dailyLossPct: 3 };
  const dist = (d) => `$${d.toFixed(2)}`;
  const card = riskCardText({ name: "GOLD", w: storm, dist, size: { note: "0.54 oz" }, account: acct, lostUsd: 10 });
  ok("card leads with weather stop, size and today's limit",
    card.startsWith("🛡️") && card.includes("STORMY") && card.includes("$18.40") && card.includes("0.54 oz") &&
    card.includes("$10.00 lost of your $30.00") && card.includes("2 full losses left"), card);
  const stopCard = riskCardText({ name: "GOLD", w: storm, dist, size: { note: "0.54 oz" }, account: acct, lostUsd: 30 });
  ok("daily limit reached: stop sign and no size offered",
    stopCard.startsWith("🛑") && stopCard.includes("Daily loss limit reached") && !stopCard.includes("0.54 oz"), stopCard);
  ok("no account set: points to /risk", riskCardText({ name: "GOLD", w: storm, dist, account: {} }).includes("/risk 500 1"));
  ok("a setup stop under half the weather stop gets a warning",
    riskCardText({ name: "GOLD", w: storm, dist, account: acct, setupStopDist: 6 }).includes("under half"));
  ok("market closed says so instead of a forecast",
    riskCardText({ name: "GOLD", w: { ok: false, closed: true }, dist, account: acct }).includes("Market closed"));
  const T = 1757700000; // 18:00 UTC
  const since = dayStart(T, -4);
  ok("the day starts at midnight in the display timezone",
    new Date((since - 4 * 3600) * 1000).toISOString().endsWith("T00:00:00.000Z") && since <= T && T - since < 86400);
  const store = { closed: [{ R: -1, closedAt: since + 60 }, { R: 0.5, closedAt: since + 120 }, { R: -2, closedAt: since - 60 }] };
  ok("today's loss nets wins against losses and ignores yesterday", Math.abs(lossToday(store, acct, since) - 5) < 1e-9);
}

// ── ICT liquidity engine ─────────────────────────────────────────────────
group("ict liquidity");
{
  const { analyzeLiquidity, nyTime } = await import("./ict.mjs");
  ok("New York clock follows daylight saving (08:00 in July, 07:00 in January for 12:00 UTC)",
    nyTime(Date.UTC(2026, 6, 1, 12) / 1000).h === 8 && nyTime(Date.UTC(2026, 0, 15, 12) / 1000).h === 7);
  const T0 = Date.UTC(2026, 2, 10, 14) / 1000;
  const mk = (rows) => rows.map(([o, h, l, c], i) => ({ t: T0 + i * 3600, open: o, high: h, low: l, close: c }));
  const filler = Array.from({ length: 14 }, (_, i) => (i % 2 ? [100.2, 100.9, 99.7, 100.1] : [100, 100.8, 99.6, 100.2]));
  const core = [
    [100, 101, 99, 100.5], [100.5, 102, 100, 101.5], [101.5, 110, 101, 108],   // swing high 110 at core 2
    [108, 109, 104, 105], [105, 106, 103, 104], [104, 105, 100, 101],          // swing low 100 at core 5
    [101, 104, 100.5, 103], [103, 107, 102.5, 106], [106, 108, 105, 107.5],
  ];
  const B = filler.length, sw = { pools: ["swing", "equal"] };
  const sweepBars = mk([...filler, ...core,
    [107.5, 111, 107, 108.5],                                                  // core 9: wick through 110, close back inside
    [108.5, 108.8, 104, 104.5], [104.5, 104.7, 101, 101.2], [101.2, 101.5, 98, 98.3], // displacement, body close under 100
    [98.3, 99, 97, 97.5], [97.5, 98, 96.5, 97], [97, 97.8, 96.8, 97.2]]);
  const A = analyzeLiquidity(sweepBars, sw);
  const s = A.sweeps.find((x) => x.idx === B + 9 && x.dir === "SHORT");
  ok("wick through a swing high that closes back inside is a sweep", !!s && s.levels.some((L) => L.price === 110) && s.extreme === 111, JSON.stringify(s));
  ok("structure shift: body close under the last swing low, with a fair value gap, sets a 50% entry and a stop past the sweep",
    !!s?.mss && s.mss.idx === B + 12 && s.mss.fvg.top === 104 && s.mss.fvg.bottom === 101.5 && s.mss.entry === 102.75 && s.mss.stop > 111, JSON.stringify(s?.mss));
  const cut = analyzeLiquidity(sweepBars.slice(0, B + 13), sw).sweeps.find((x) => x.idx === B + 9);
  ok("causal: the same sweep and shift are found when later candles don't exist yet", JSON.stringify(cut) === JSON.stringify(s));
  const runBars = mk([...filler, ...core, [107.5, 111, 107, 110.5], [110.5, 112, 110.2, 111], [111, 112.5, 110.6, 112]]);
  ok("closing through and staying through is a run, not a sweep",
    !analyzeLiquidity(runBars, sw).sweeps.some((x) => x.levels.some((L) => L.price === 110)));
  const twoBars = mk([...filler, ...core, [107.5, 111, 107, 110.5], [110.5, 110.8, 107, 107.5], [107.5, 108, 106, 106.5]]);
  const two = analyzeLiquidity(twoBars, sw).sweeps.find((x) => x.levels.some((L) => L.price === 110));
  ok("closing through then back inside on the next candle is a sweep, extreme from both candles",
    !!two && two.idx === B + 10 && two.twoCandle && two.extreme === 111, JSON.stringify(two));
  // relative pair: left high 110, right high 109.6 a little lower; one candle takes both and closes back inside
  const pairBars = mk([...filler,
    [100, 101, 99, 100.5], [100.5, 102, 100, 101.5], [101.5, 110, 101, 108], [108, 108.5, 104, 105], [105, 106, 103, 104],
    [104, 109.6, 103.5, 108], [108, 108.4, 105, 106], [106, 107, 104, 105], [105, 106, 104.5, 105.5],
    [105.5, 110.5, 105, 109], [109, 109.3, 106, 106.5]]);
  const pr = analyzeLiquidity(pairBars, { pools: ["swing", "equal", "pair"] }).sweeps.find((x) => x.idx === B + 9 && x.dir === "SHORT");
  // very top: the highest high of the last 120 candles, taken and closed back inside
  const flat = Array.from({ length: 126 }, (_, i) => (i === 10 ? [100, 105, 99, 100] : [100, 101, 99, 100]));
  const topBars = mk([...flat, [100, 106, 99.5, 100.2], [100.2, 101, 99, 100]]);
  const top = analyzeLiquidity(topBars, { pools: ["swing", "extreme"], EXT_N: 120 }).sweeps.find((x) => x.idx === 126);
  ok("taking the highest high of the last 120 candles and closing back inside is a very-top sweep",
    !!top && top.type === "extreme" && top.dir === "SHORT" && top.levels.some((L) => L.type === "extreme" && L.price === 105), JSON.stringify(top));
  ok("two relative highs with the left one higher, both taken and closed back inside: a pair sweep",
    !!pr && pr.type === "pair" && pr.levels.some((L) => L.type === "pair" && L.price === 110) && pr.levels.some((L) => L.price === 109.6), JSON.stringify(pr));
}

// ── ICT live wording ─────────────────────────────────────────────────────
group("ict live");
{
  const { closedBars, sweepText, setupText, liquidityMap } = await import("./ict-live.mjs");
  const now = 1800000000;
  ok("only closed candles are judged (the forming one is dropped)",
    closedBars([{ t: now - 7200 }, { t: now - 3600 }, { t: now - 1800 }], 60, now).length === 2);
  const ev = {
    dir: "LONG", idx: 50, t: Date.UTC(2026, 8, 14, 13) / 1000, close: 2401.5, extreme: 2396.8, type: "pdl",
    levels: [{ type: "pdl", price: 2398.2 }], session: "nyam", killzone: true, ref: 2405.3,
    mss: { idx: 53, t: Date.UTC(2026, 8, 14, 16) / 1000, entry: 2403.1, stop: 2396.4, fvg: { bottom: 2401.9, top: 2404.3 }, target: 2412, targetType: "asia" },
  };
  const sw = sweepText({ name: "GOLD", tf: 60, ev });
  ok("sweep alert names the pool, the killzone and says it is not an entry",
    sw.includes("SELL-SIDE LIQUIDITY SWEPT") && sw.includes("previous day low") && sw.includes("09:00 NY") && sw.includes("New York killzone") && sw.includes("Not an entry"), sw);
  const su = setupText({ name: "GOLD", tf: 60, ev });
  ok("setup alert gives the 50% entry, the stop past the sweep, a 2R target and the liquidity target",
    su.includes("2403.10") && su.includes("2396.40") && su.includes("2416.50") && su.includes("Asia high") && su.includes("Not a proven edge"), su);
  const map = liquidityMap({ name: "GOLD", price: 2405, levels: [
    { side: "high", type: "swing", price: 2420 }, { side: "high", type: "asia", price: 2410 }, { side: "high", type: "pdh", price: 2400 },
    { side: "low", type: "pdl", price: 2398.2 }, { side: "low", type: "swing", price: 2390 },
  ] });
  ok("liquidity map lists the nearest pools first on each side and skips pools price already passed",
    map.indexOf("2410.00") < map.indexOf("2420.00") && !map.includes("2400.00") && map.indexOf("2398.20") < map.indexOf("2390.00"), map);
}

// ── inverted gap retest ──────────────────────────────────────────────────
group("inverted gap retest");
{
  const { settleRetest, RT } = await import("./retest.mjs");
  const T0 = 1700006400;
  const c = (i, open, high, low, close) => ({ t: T0 + i * 14400, open, high, low, close });
  // 0..9 flat, then an up leg leaving a bullish gap at i=12 (low 102 over high 101),
  // then B at i=14 taking both sides of A and closing down hard.
  const base = [
    ...Array.from({ length: 10 }, (_, i) => c(i, 100, 100.5, 99.5, 100)),
    c(10, 100, 101, 99.5, 101),
    c(11, 101, 104, 101, 104),
    c(12, 104, 106, 102, 105),          // gap: [101, 102]
    c(13, 105, 107, 104, 106),          // A
    c(14, 106, 108, 100.5, 101.5),      // B: sweeps both sides of A, closes down
    c(15, 101.4, 101.4, 99, 100),       // closes below 101 — the gap inverts here
    c(16, 100, 100.5, 99.5, 100),
    c(17, 100, 102.5, 100, 102),        // comes back to 102 — the entry
    ...Array.from({ length: 12 }, (_, i) => c(18 + i, 100, 100.5, 99.5, 100)),
  ];
  const bT = base[14].t, P = { instKey: "XAUUSD", dir: "SHORT", bT };
  const late = T0 + 40 * 14400;

  const R = settleRetest(P, base, late);
  ok("short: entry at the far edge of the inverted gap, stop at B's wick, 2R target",
    R.status === "ready" && R.setup.entry === 102 && R.setup.stop === 108 && R.setup.target === 102 - 2 * 6,
    JSON.stringify(R.setup));
  ok("booked from the candle AFTER the fill, so a same-candle target is never claimed",
    R.status === "ready" && R.setup.openedAt === base[17].t + RT.TF);
  ok("grades the manipulation candle and records the wait",
    R.status === "ready" && R.setup.grade === "strong candle" && R.setup.move === 3, JSON.stringify(R.setup));

  ok("still waiting while the retest window is open and price has not come back",
    settleRetest(P, base.slice(0, 17), base[16].t + 100).status === "wait");

  const stopped = base.map((b, i) => (i === 16 ? c(16, 100, 108.5, 99.5, 108) : b));
  ok("stop taken before the entry is not a trade",
    settleRetest(P, stopped, late).status === "drop" && settleRetest(P, stopped, late).why === "stop taken before the entry");

  const never = base.map((b, i) => (i === 17 ? c(17, 100, 100.6, 99.5, 100) : b));
  ok("no retest inside the window is not a trade", settleRetest(P, never, late).status === "drop");

  // the user's own constraint: the gap has to sit inside the manipulation candle
  const outside = base.map((b, i) => (i === 14 ? c(14, 106, 108, 100.5, 102.5) : b));
  ok("a gap below B's close is refused, the retest must happen inside the manipulation",
    settleRetest(P, outside, late).status === "drop");

  const noGap = base.map((b, i) => (i === 12 ? c(12, 104, 106, 100.8, 105) : i === 11 ? c(11, 101, 104, 100.4, 104) : b));
  ok("no fair value gap before B means no setup", settleRetest(P, noGap, late).status === "drop");

  // mirrored around 200: every high becomes a low, so a long must come out identical
  const flip = base.map((b) => ({ t: b.t, open: 200 - b.open, high: 200 - b.low, low: 200 - b.high, close: 200 - b.close }));
  const L = settleRetest({ instKey: "XAUUSD", dir: "LONG", bT }, flip, late);
  ok("long side mirrors exactly: entry 98, stop 92, target 110",
    L.status === "ready" && L.setup.entry === 98 && L.setup.stop === 92 && Math.abs(L.setup.target - 110) < 1e-9,
    JSON.stringify(L.setup));
  ok("a long's stop sits below its entry", L.status === "ready" && L.setup.stop < L.setup.entry);
}

// ── SOL zone: a clean sweep of ONE high is an SOL too ─────────────────────
group("sol zone setups");
{
  const { findSetups } = await import("./solzone.mjs");
  const T = 1800000000, S4 = 14400;
  const c = (i, o, h, l, cl) => ({ t: T + i * S4, open: o, high: h, low: l, close: cl });
  // 40 quiet candles, a swing high at 105 (index 41), a swing low at 98, then
  // the sweep 6 candles after the high formed: it rested, so it is clean
  const build = (restGap) => {
    const b = [...Array.from({ length: 40 }, (_, i) => c(i, 100, 101, 99, 100))];
    b.push(c(40, 100, 102, 99, 101), c(41, 101, 105, 100, 103), c(42, 103, 104, 100, 101), c(43, 101, 101.5, 98, 99));
    for (let k = 0; k < restGap - 3; k++) b.push(c(b.length, 99.5, 102.5, 99, 101.5));
    const sweep = b.length;
    b.push(c(sweep, 101.5, 106, 101, 104));            // wick through 105, body closes back below
    b.push(c(sweep + 1, 104, 104.5, 99.5, 100));
    b.push(c(sweep + 2, 100, 100.5, 97, 97.5));        // closes below 98: BOS
    b.push(c(sweep + 3, 97.5, 98, 96.5, 97));
    return { b, sweep };
  };
  const { b: bars, sweep } = build(6);
  const s = findSetups(bars, S4).find((x) => x.dir === "SHORT" && x.solIdx === sweep);
  ok("a clean sweep of a single high that rested counts as an SOL", s && s.solType === "single" && s.left === 105, JSON.stringify(s));
  ok("fib 1 is the sweep high and the BOS is the close through 98", s && s.fib1 === 106 && s.bosIdx === sweep + 2 && s.bosLevel === 98);
  const quick = build(4);
  ok("a high swept only 4 candles after it formed never rested, so it is not clean",
    !findSetups(quick.b, S4).some((x) => x.dir === "SHORT" && x.solIdx === quick.sweep && x.solType === "single"));
  const runs = bars.map((x, i) => (i === sweep ? c(sweep, 101.5, 106, 101, 105.5) : i === sweep + 1 ? c(sweep + 1, 105.5, 106, 105.2, 105.8) : x));
  ok("the failed order block is the last red candle the rally ran through on its way to the SOL",
    s && s.breaker && s.breaker.lo === 98 && s.breaker.hi === 101.5, JSON.stringify(s && s.breaker));
  const { breakerTap } = await import("./solzone.mjs");
  const tap = breakerTap(s, bars, S4);
  ok("price coming back up into it after the BOS is a tap: entry its low, stop above it, target fib 0",
    tap.status === "trigger" && tap.entry === 98 && tap.stop === 101.5 && tap.target === 97, JSON.stringify(tap));
  const { muteReason } = await import("./solzone.mjs");
  const T0 = 1700000000, H = 3600;
  ok("a failed order block tap is sent inside the fib zone and only booked outside it",
    muteReason({ kind: "breaker", fibAt: 0.7 }, undefined, T0) === null && muteReason({ kind: "breaker", fibAt: 0.3 }, undefined, T0) !== null);
  ok("a second trigger on the same move stays quiet for 4 hours, then alerts again",
    muteReason({ kind: "ab" }, T0 - 3 * H, T0) !== null && muteReason({ kind: "ab" }, T0 - 4 * H, T0) === null);
  ok("taking the high and staying above it is a run, not an SOL", !findSetups(runs, S4).some((x) => x.dir === "SHORT" && x.solIdx === sweep));
}


// ── SOL zone: the A/B rejection on the fib ladder ──────────────────────────
group("sol zone");
{
  const { ladder } = await import("./solzone.mjs");
  const T = 1800000000, H1 = 3600;
  const c = (i, o, h, l, cl) => ({ t: T + i * H1, open: o, high: h, low: l, close: cl });
  // sell: fib 1 = 110, the move runs to 100, so 0.5=105, 0.618=106.18, 0.786=107.86, 0.886=108.86
  const setup = { dir: "SHORT", fib1: 110, solT: T, bosT: T + 3 * H1 };
  const base = [
    c(0, 109, 109.5, 106, 106), c(1, 106, 106.5, 104, 104), c(2, 104, 104.2, 100, 100.3),
    c(3, 100.5, 103, 100.2, 102.5),
    c(4, 102.5, 105.5, 102.4, 105.2),      // body closes above 0.5: 0.5 is broken
    c(5, 105.2, 108.2, 105, 106.5),        // A: green, long upper wick into 0.786
    c(6, 106.5, 107.0, 105.5, 105.8),      // B: red, shorter wick, closes below 0.786
  ];
  const R = ladder(setup, base, H1);
  ok("A green into 0.786, B red closing below it: alert at 0.786", R.status === "trigger" && R.level === 0.786, JSON.stringify(R));
  ok("entry B's close, stop above the higher wick, target fib 0",
    R.status === "trigger" && R.entry === 105.8 && R.stop === 108.2 && R.target === 100);
  ok("A's own body closing past 0.618 does not count as breaking a level", R.status === "trigger");

  const dead = [...base.slice(0, 5), c(5, 105.2, 110.5, 105, 106.5)];
  ok("price through fib 1 kills the setup", ladder(setup, dead, H1).status === "dead");

  const noClose = [...base.slice(0, 6), c(6, 108.1, 108.15, 107.8, 107.9)];
  ok("B that does not close back below the level is not an alert", ladder(setup, noClose, H1).status === "waiting");

  const bigB = [...base.slice(0, 6), c(6, 106.5, 108.6, 105.5, 105.8)];   // B wick 2.1 > A wick 1.7
  ok("B with the longer wick also alerts (rule 2, the user's Gold trade)", ladder(setup, bigB, H1).status === "trigger");

  ok("after alerting 0.786, only a deeper level can alert again", ladder(setup, base, H1, 0.786).status === "waiting");
  ok("after alerting 0.618, the same 0.786 rejection still alerts", ladder(setup, base, H1, 0.618).level === 0.786);
  const early = { ...setup, bosT: T + 7 * H1 };
  ok("nothing fires before the BOS", ladder(early, base, H1).status === "waiting");

  const flip = base.map((b) => ({ t: b.t, open: 200 - b.open, high: 200 - b.low, low: 200 - b.high, close: 200 - b.close }));
  const L = ladder({ dir: "LONG", fib1: 90, solT: T, bosT: T + 3 * H1 }, flip, H1);
  ok("buy side mirrors exactly: alert at 0.786, stop below the wicks",
    L.status === "trigger" && L.level === 0.786 && Math.abs(L.stop - 91.8) < 1e-9 && Math.abs(L.entry - 94.2) < 1e-9, JSON.stringify(L));
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
