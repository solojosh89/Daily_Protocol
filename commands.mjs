// ─────────────────────────────────────────────────────────────────────────
// TELEGRAM COMMANDS + USER PRICE ALERTS
//
// Adds an inbound command channel to the (previously send-only) bot via
// getUpdates polling — no webhook, no extra deps.
//
// Two ways to set a price alert:
//   • one-shot:   /alert GOLD 3350
//   • guided 2-step:  /alert   → tap a pair button → reply with the price
// Either way you get pinged 3× when the level is hit.
//   /alerts        list active price alerts
//   /cancel <id>   cancel one   (/cancel alone clears a half-finished /alert)
//   /help          usage
//
// Alerts persist in price-alerts.json (survives restarts). That file is DATA,
// never overwritten by deploy/push-update.ps1 (which copies only *.mjs/*.sh).
// ─────────────────────────────────────────────────────────────────────────
import { readFileSync, writeFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { INSTRUMENTS, idTag, fmtTime, sessionOf } from "./deriv.mjs";
import { fetch15m, fetch4H, fetch1H, fetchGran } from "./source.mjs";
import { analyzeLiquidity } from "./ict.mjs";
import { closedBars, liquidityMap } from "./ict-live.mjs";
import { logEvent } from "./log.mjs";
import { fmt, dec } from "./detector.mjs";
import { detectOTE } from "./ote.mjs";
import { renderOTEChart, chartCandleCount, tgSendPhoto } from "./chart.mjs";
import { loadConfig, saveField } from "./config.mjs";
import { loadTrades, saveTrades, openTrade, closeTrade, reportText, instName } from "./trades.mjs";
import { loadPaper, slice, agg, THIN } from "./paper.mjs";
import { loadExec, saveExec, execStats } from "./exec.mjs";
import { getWeather, distText, buildRiskCard, DAILY_LOSS_PCT } from "./risk-card.mjs";
import { FH_STRONG } from "./firsthour.mjs";
import { positionSize } from "./risk.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const STORE = join(DIR, "price-alerts.json");
const PENDING_TTL = 15 * 60; // a half-finished /alert selection expires after 15 min

// extra spellings → instrument key (shorts/keys already match directly)
const ALIASES = {
  GOLD: "XAUUSD", XAU: "XAUUSD", XAUUSD: "XAUUSD",
  NAS: "NAS100", NASDAQ: "NAS100", US100: "NAS100", USTEC: "NAS100", NDX: "NAS100",
  EUR: "EURUSD", EURUSD: "EURUSD", GBPJPY: "GBPJPY", GJ: "GBPJPY",
};

function loadStore() {
  if (!existsSync(STORE)) return { offset: 0, seq: 1, alerts: [], pending: {}, searchPending: {} };
  try {
    const s = JSON.parse(readFileSync(STORE, "utf8"));
    return { offset: s.offset || 0, seq: s.seq || 1, alerts: s.alerts || [], pending: s.pending || {}, searchPending: s.searchPending || {} };
  } catch { return { offset: 0, seq: 1, alerts: [], pending: {}, searchPending: {} }; }
}
function saveStore(s) { writeFileSync(STORE, JSON.stringify(s, null, 2)); }

// The command poller holds its copy of the store across several network waits,
// while the price checker updates the same file in between. Saving that stale
// copy brought finished alerts back and reset ping counts. Merge instead:
//   new alerts this poll created      kept
//   alerts this poll cancelled         dropped
//   alerts the checker finished        stay gone
//   the same alert on both sides       the more advanced one wins
function saveStoreMerged(mem, seqAtLoad, idsAtLoad) {
  const disk = loadStore();
  const diskById = new Map(disk.alerts.map((a) => [a.id, a]));
  const memIds = new Set(mem.alerts.map((a) => a.id));
  const alerts = [];
  for (const a of mem.alerts) {
    const d = diskById.get(a.id);
    if (!d) { if (a.id >= seqAtLoad) alerts.push(a); continue; }     // gone from disk = finished, unless brand new
    alerts.push((d.remaining ?? 3) < (a.remaining ?? 3) || (d.triggered && !a.triggered) ? d : a);
  }
  for (const d of disk.alerts) if (!memIds.has(d.id) && !idsAtLoad.has(d.id)) alerts.push(d);   // appeared meanwhile
  saveStore({ ...mem, alerts, seq: Math.max(mem.seq, disk.seq) });
}

// /perf firsthour — the live scoreboard for "wait for C's first hour to move your way".
export function firstHourText(raw) {
  const all = raw.rows.filter((r) => r.source === "firsthour");
  const closed = all.filter((r) => r.status === "closed" && r.outcome !== "unknown");
  const openN = all.filter((r) => r.status === "open").length;
  const head =
    `🕐 <b>First-hour rule</b> · live paper test\n` +
    `<i>Every confirmed 4H sweep is booked when C's first hour closes, whichever way that hour went. ` +
    `Stop and target are each half a normal 4H candle away, so a coin toss wins 50%.</i>\n`;
  if (!all.length) return `${head}\nNothing booked yet. The first one lands about an hour after the next confirmed sweep closes.`;

  const since = new Date(Math.min(...all.map((r) => r.openedAt)) * 1000).toISOString().slice(0, 10);
  const sign = (x) => (x >= 0 ? "+" : "") + x.toFixed(2);
  const line = (label, rs) => {
    const a = agg(rs);
    if (!a.n) return `${label}: none settled yet`;
    // rough 95% band for a win rate near 50%; meaningless below 10 trades
    const band = a.n < 10 ? "too few to tell" : `give or take ${Math.round(100 / Math.sqrt(a.n))}`;
    return `${label}: <code>${a.n}</code> · <b>${a.winPct}%</b> won (${band}) · <b>${sign(a.expR)}R</b>/trade`;
  };
  const your = closed.filter((r) => r.grade === "your way");
  const against = closed.filter((r) => r.grade === "against");
  const strong = closed.filter((r) => r.move != null && r.move >= FH_STRONG);
  const pairs = [...new Set(your.map((r) => r.instKey))].sort()
    .map((k) => line(`   ${k}`, your.filter((r) => r.instKey === k)));

  let verdict;
  if (your.length < 100) {
    verdict = `⏳ Too early to judge: ${your.length} of about 100 "your way" trades settled. Before that, a 60% can still be luck.`;
  } else {
    const y = agg(your), a = agg(against);
    const give = 100 / Math.sqrt(y.n);
    verdict = y.winPct - give > 50 && y.winPct > (a.winPct || 0)
      ? `✅ "Your way" is beating a coin toss and beating "against". Keep collecting before sizing up.`
      : `❌ "Your way" is not clearly beating a coin toss${a.n ? ` or the "against" trades` : ""}. The rule is not proven live.`;
  }

  return `${head}\n` +
    `${line("✅ First hour went your way", your)}\n` +
    (pairs.length ? `${pairs.join("\n")}\n` : "") +
    `${line("💪 Moved your way strongly", strong)}\n` +
    `${line("↩️ First hour went against", against)}\n\n` +
    `${verdict}\n\n` +
    `<i>Since ${since} · ${openN} still running. Backtest: 60% over 300 days, but only 54% in the newer half. Same-candle stop and target counts as a loss.</i>`;
}

// /perf ict — live scoreboard for ICT full-model setups whose limit order filled.
export function ictPerfText(raw) {
  const all = raw.rows.filter((r) => r.source === "ict");
  const closed = all.filter((r) => r.status === "closed" && r.outcome !== "unknown");
  const openN = all.filter((r) => r.status === "open").length;
  const head =
    `🔁 <b>ICT setups</b> · live paper book\n` +
    `<i>Every full-model setup whose limit order filled, settled at the stop or at 2R. A random 2R trade wins about 33%.</i>\n`;
  if (!all.length) return `${head}\nNothing filled yet. A setup needs a sweep, a structure shift, then price back at the gap's 50%.`;
  const sign = (x) => (x >= 0 ? "+" : "") + x.toFixed(2);
  const POOLS = { pdh: "previous day high", pdl: "previous day low", asia: "Asia range", london: "London range", equal: "equal highs/lows", pair: "relative pairs", swing: "swing highs/lows" };
  const line = (label, rs) => {
    const a = agg(rs);
    if (!a.n) return `${label}: none settled yet`;
    const band = a.n < 10 ? "too few to tell" : `give or take ${Math.round(92 / Math.sqrt(a.n))}`; // ~95% band near a 33% win rate
    return `${label}: <code>${a.n}</code> · <b>${a.winPct}%</b> won (${band}) · <b>${sign(a.expR)}R</b>/trade`;
  };
  const tfs = [30, 60].map((tf) => line(`   ${tf >= 60 ? "1H" : "30m"}`, closed.filter((r) => r.tf === tf)));
  const pools = [...new Set(closed.map((r) => r.grade))].map((g) => line(`   ${POOLS[g] || g}`, closed.filter((r) => r.grade === g)));
  return `${head}\n${line("All ICT setups", closed)}\n${tfs.join("\n")}\n` +
    (pools.length ? `\n<b>By swept pool</b>\n${pools.join("\n")}\n` : "") +
    `\n<i>${openN} still running. Tested before going live: the same model won 34% against 32 to 34% for random entries on 16 markets, about breakeven after spread.</i>`;
}

// /perf retest — live scoreboard for the inverted gap retest, the user's own
// chart rule. A 2R target needs 33.3% just to break even, so that is the line
// everything here is measured against.
export function retestText(raw) {
  const all = raw.rows.filter((r) => r.source === "retest");
  const closed = all.filter((r) => r.status === "closed" && r.outcome !== "unknown");
  const openN = all.filter((r) => r.status === "open").length;
  const head =
    `🎯 <b>Inverted gap retest</b> · live paper test\n` +
    `<i>Not the manipulation candle's close. The pullback into the gap that close broke through, ` +
    `stop still at the wick, target 2R. Break even is a 33.3% win rate.</i>\n`;
  if (!all.length) return `${head}\nNothing booked yet. Only about one sweep in eight ever qualifies, so this is a slow test by design.`;

  const sign = (x) => (x >= 0 ? "+" : "") + x.toFixed(2);
  const since = new Date(Math.min(...all.map((r) => r.openedAt)) * 1000).toISOString().slice(0, 10);
  const line = (label, rs) => {
    const a = agg(rs);
    if (!a.n) return `${label}: none settled yet`;
    const band = a.n < 10 ? "too few to tell" : `give or take ${Math.round(92 / Math.sqrt(a.n))}`; // ~95% band near 33%
    return `${label}: <code>${a.n}</code> · <b>${a.winPct}%</b> won (${band}) · <b>${sign(a.expR)}R</b>/trade`;
  };
  const strong = closed.filter((r) => r.grade === "strong candle");
  const ordinary = closed.filter((r) => r.grade === "ordinary candle");
  const pairs = [...new Set(closed.map((r) => r.instKey))].sort()
    .map((k) => line(`   ${k}`, closed.filter((r) => r.instKey === k)));
  const waits = closed.filter((r) => Number.isFinite(r.move)).map((r) => r.move).sort((a, b) => a - b);

  let verdict;
  if (closed.length < 100) {
    verdict = `⏳ ${closed.length} of about 100 settled. Below that a good run still means nothing.`;
  } else {
    const a = agg(closed), give = 92 / Math.sqrt(a.n);
    verdict = a.winPct - give > 33.3
      ? `✅ Beating its own break even line with room to spare. Still paper, still no money on it.`
      : `❌ Not clearly beating 33.3%. The backtest said +0.038R at only 1.75 standard errors, and this is what testing that looks like.`;
  }

  return `${head}\n${line("All retest entries", closed)}\n` +
    (pairs.length ? `${pairs.join("\n")}\n` : "") +
    `\n${line("💪 Strong manipulation candle", strong)}\n` +
    `${line("• Ordinary candle", ordinary)}\n` +
    (waits.length ? `\nTypical wait from the sweep to the fill: <b>${waits[Math.floor(waits.length / 2)]}</b> candles\n` : "") +
    `\n${verdict}\n\n` +
    `<i>Since ${since} · ${openN} still running. Tested first on 32,450 setups: entering at the candle's close lost 0.073R a trade, this rule made 0.038R and beat that entry in 12 markets out of 12. It was NOT proven profitable, which is why it is being counted rather than traded.</i>`;
}

// Sunday summary: this week's first-hour trades and progress, on top of the
// running scoreboard. Returns null until the test has booked anything.
export function firstHourWeekly(raw, sinceTs) {
  const all = raw.rows.filter((r) => r.source === "firsthour");
  if (!all.length) return null;
  const week = all.filter((r) => r.openedAt >= sinceTs);
  const settled = week.filter((r) => r.status === "closed" && r.outcome !== "unknown");
  const tally = (g) => {
    const rs = settled.filter((r) => r.grade === g);
    return `${rs.filter((r) => r.outcome === "win").length} won of ${rs.length}`;
  };
  const yourTotal = all.filter((r) => r.grade === "your way" && r.status === "closed" && r.outcome !== "unknown").length;
  const filled = Math.min(10, Math.floor(yourTotal / 10));
  return `📅 <b>Weekly · first-hour rule</b>\n` +
    `This week: ${week.length} booked · your way ${tally("your way")} · against ${tally("against")}\n` +
    `Progress: ${"▓".repeat(filled)}${"░".repeat(10 - filled)} ${yourTotal}/100 "your way" trades\n` +
    `<i>One week is noise. Watch the progress bar, not this week's wins.</i>\n\n` +
    firstHourText(raw);
}

function resolveInst(tok) {
  if (!tok) return null;
  const norm = tok.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (ALIASES[norm]) tok = ALIASES[norm];
  const t = tok.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return INSTRUMENTS.find((i) =>
    i.key.toUpperCase() === t ||
    (i.short || "").toUpperCase().replace(/[^A-Z0-9]/g, "") === t ||
    (i.label || "").toUpperCase().replace(/[^A-Z0-9]/g, "") === t
  ) || null;
}

const pairMenu = () => INSTRUMENTS.map((i) => `${i.emoji || "▫️"} <code>${i.short}</code>`).join("  ");

// inline keyboard of all pairs, 3 per row → step 1 of the guided flow.
// `prefix` distinguishes which guided flow the tap belongs to (pair:/spair:)
// so /alert's and /search's callback handling never collide.
function pairKeyboard(prefix = "pair") {
  const rows = []; let row = [];
  for (const i of INSTRUMENTS) {
    row.push({ text: `${i.emoji || "▫️"} ${i.short}`, callback_data: `${prefix}:${i.key}` });
    if (row.length === 3) { rows.push(row); row = []; }
  }
  if (row.length) rows.push(row);
  return { inline_keyboard: rows };
}

async function currentPrice(inst) {
  const c = await fetch15m(inst, 2);
  if (!c || !c.length) throw new Error("no price");
  return c[c.length - 1].close;
}

// ── telegram send helpers (self-contained so monitor stays send-only) ────────
const TG = (t, m) => `https://api.telegram.org/bot${t}/${m}`;
async function tgSend(token, chatId, text, reply_markup) {
  try {
    await fetch(TG(token, "sendMessage"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, ...(reply_markup ? { reply_markup } : {}) }),
    });
  } catch (e) { console.log("  cmd send error:", e.message); }
}
async function tgAnswerCallback(token, id) {
  try { await fetch(TG(token, "answerCallbackQuery"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ callback_query_id: id }) }); } catch {}
}

// Registers the "/" command menu via the Bot API (setMyCommands) — the
// permanent, code-side fix for "I don't see the full command list when I
// type /". Default scope covers private chats AND groups/supergroups, so one
// call on startup populates the menu everywhere, no BotFather step needed.
// Telegram caches this client-side; a chat may need to be reopened once.
export async function registerCommands(token) {
  const commands = [
    { command: "pairs", description: "Switch pairs on or off" },
    { command: "tf", description: "SOL zone timeframes" },
    { command: "quiet", description: "Switch alert types off" },
    { command: "alert", description: "Set a price alert (guided or /alert PAIR PRICE)" },
    { command: "alerts", description: "List your active price alerts" },
    { command: "cancel", description: "Cancel a price alert by ID" },
    { command: "ote", description: "Active A-grade OTE setups now" },
    { command: "status", description: "Every pair's forming 4H candle at a glance" },
    { command: "history", description: "Recent alerts" },
    { command: "search", description: "Trace what fired: pick a pair, search date/time/fib level" },
    { command: "weather", description: "Calm or stormy next 4 hours, stop width, your size" },
    { command: "card", description: "Risk card before a trade: stop width, your size, today's loss limit" },
    { command: "liquidity", description: "ICT liquidity map: pools above and below price, latest sweeps" },
    { command: "perf", description: "Setup scoreboard — which pair/timeframe/level actually pays" },
    { command: "orders", description: "Execution log — what was auto-traded, and what was skipped & why" },
    { command: "halt", description: "Stop all new orders (kill switch)" },
    { command: "resume", description: "Re-enable order placement after /halt" },
    { command: "price", description: "Current price for a pair" },
    { command: "note", description: "Journal your read on a pair" },
    { command: "risk", description: "Set account size + risk % for position sizing" },
    { command: "trade", description: "Log a trade" },
    { command: "trades", description: "List open trades" },
    { command: "report", description: "Your win rate and expectancy" },
    { command: "link", description: "Link this group/channel to a filtered alert stream" },
    { command: "unlink", description: "Remove this chat from its linked stream" },
    { command: "help", description: "Show all commands" },
  ];
  // Telegram resolves the menu by SCOPE PRIORITY — a more specific scope always
  // wins over a less specific one, even if the general one is set correctly:
  //   chat-specific  >  all_group_chats  >  default
  // A stale group-only or chat-specific list (e.g. an old manual BotFather
  // /setcommands limited to /alert) silently shadows the default-scope call
  // above in every group, even though private chats show the full list fine.
  // So: overwrite EVERY scope that could realistically be shadowing us —
  // default, all_group_chats, and each linked group's exact chat id.
  const scopes = [
    null, // default — covers private chats + any chat with no more specific override
    { type: "all_group_chats" },
  ];
  try {
    const t = loadConfig().telegram || {};
    for (const cid of new Set([t.realsChannelId, t.derivChannelId, t.oteChannelId, t.alertsChannelId].filter(Boolean))) {
      scopes.push({ type: "chat", chat_id: cid });
    }
  } catch {}
  for (const scope of scopes) {
    try {
      const r = await fetch(TG(token, "setMyCommands"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(scope ? { commands, scope } : { commands }),
      });
      const j = await r.json();
      if (!j.ok) console.log(`  setMyCommands (${scope ? scope.type : "default"}) failed:`, j.description);
    } catch (e) { console.log(`  setMyCommands (${scope ? scope.type : "default"}) error:`, e.message); }
  }
}

// Create an alert now that we have pair + price. Returns a confirmation string.
async function createAlert(store, inst, price) {
  let now;
  try { now = await currentPrice(inst); } catch { now = price; }
  const dir = price >= now ? "above" : "below";
  const id = store.seq++;
  store.alerts.push({ id, instKey: inst.key, price, dir, remaining: 3, triggered: false, createdAt: Math.floor(Date.now() / 1000) });
  const arrow = dir === "above" ? "rises to ⬆️" : "falls to ⬇️";
  return `✅ Alert <code>#${id}</code> set — I'll ping you <b>3×</b> when ${idTag(inst)} ${arrow} <code>${fmt(price, dec(now))}</code>.\n<i>Now: ${fmt(now, dec(now))}</i>`;
}

// Prompt for step 2 (price), after a pair is chosen. Sets the pending selection.
async function promptForPrice(token, store, chatId, inst) {
  store.pending[chatId] = { instKey: inst.key, at: Math.floor(Date.now() / 1000) };
  let nowLine = "";
  try { const now = await currentPrice(inst); nowLine = `\n<i>Now: ${fmt(now, dec(now))}</i>`; } catch {}
  await tgSend(token, chatId, `${idTag(inst)} selected — now reply with the <b>price</b> (e.g. <code>3350</code>).${nowLine}\n<i>or /cancel to abort</i>`);
}

async function promptForSearch(token, store, chatId, inst) {
  store.searchPending[chatId] = { instKey: inst.key, at: Math.floor(Date.now() / 1000) };
  await tgSend(token, chatId,
    `${idTag(inst)} selected — now reply with what to search for:\n` +
    `• a <b>date</b>: <code>2026-07-08</code>\n` +
    `• a <b>time</b>: <code>14:00</code>\n` +
    `• a <b>fib level</b>: <code>61.8</code>, <code>0.618</code>, <code>78.6</code>, <code>88.6</code>, <code>50</code>\n` +
    `<i>or /cancel to abort</i>`);
}

// ── command routing (text messages beginning with "/") ───────────────────────
// Returns { text?, reply_markup? } to send, or null to ignore. May mutate store.
// ── /weather ─────────────────────────────────────────────────────────────
// The forecast engine is weather.mjs, the same file vol-forecast.mjs tested.
// getWeather (5-minute cache per pair) and distText live in risk-card.mjs,
// shared with the risk cards that lead every real-market setup alert.

async function weatherBlock({ inst, w, err }, acct, tz, tzL) {
  if (err || !w) return `${idTag(inst)} · weather unavailable right now`;
  if (!w.ok) {
    return w.closed
      ? `${idTag(inst)} · 💤 market closed since ${fmtTime(w.lastClose, tz, tzL)}`
      : `${idTag(inst)} · not enough history to forecast yet`;
  }
  const icon = w.label === "stormy" ? "⛈" : w.label === "calm" ? "☀️" : "🌤";
  const days = Math.round(w.histDays);
  const mood = w.label === "calm"
    ? `quieter than ${Math.round((1 - w.percentile) * 100)}% of the last ${days} days`
    : `livelier than ${Math.round(w.percentile * 100)}% of the last ${days} days`;
  let size = `<i>set <code>/risk 500 1</code> to see your position size here</i>`;
  if (acct.balance > 0) {
    try {
      const ps = await positionSize(inst, w.price, w.price - w.stopDist, acct.balance, acct.riskPct || 1);
      if (ps) size = `Your size at ${acct.riskPct || 1}% risk ($${ps.riskUsd.toFixed(2)}): ${ps.note}`;
    } catch {}
  }
  return (
    `${idTag(inst)}  ${icon} <b>${w.label.toUpperCase()}</b>\n` +
    `<i>${mood}</i>\n` +
    `Typical 1H candle, next 4 hrs: <b>${distText(inst, w.candleNow)}</b> (${w.vsNormal.toFixed(1)}x normal)\n` +
    `Stop that rode out 4 hrs of noise ${Math.round(w.survival * 10)} times in 10: <b>${distText(inst, w.stopDist)}</b>\n` +
    size
  );
}

// Exported so the exact message can be checked without Telegram.
export async function weatherMessage(arg, cfg = loadConfig()) {
  let targets;
  if (arg) {
    const inst = resolveInst(arg);
    if (!inst) return `Unknown pair "<code>${arg}</code>".\n${pairMenu()}`;
    if (inst.key.startsWith("V")) {
      return `${idTag(inst)} runs at a fixed volatility setting by design, so its weather never changes and there is nothing to forecast.\nWeather works on Gold, Nasdaq and GBP/JPY: <code>/weather</code>`;
    }
    targets = [inst];
  } else {
    const sel = cfg.instruments === "all" || !Array.isArray(cfg.instruments)
      ? INSTRUMENTS : INSTRUMENTS.filter((i) => cfg.instruments.includes(i.key));
    targets = sel.filter((i) => !i.key.startsWith("V"));
    if (!targets.length) targets = INSTRUMENTS.filter((i) => ["XAUUSD", "NAS100", "GBPJPY"].includes(i.key));
  }
  const results = await Promise.all(targets.map(async (inst) => {
    try { return { inst, w: await getWeather(inst) }; }
    catch (e) { return { inst, err: e.message }; }
  }));
  const tz = cfg.displayTzOffset ?? 0, tzL = cfg.displayTzLabel || "UTC";
  const acct = cfg.account || {};
  const blocks = [];
  for (const r of results) blocks.push(await weatherBlock(r, acct, tz, tzL));
  const first = results.find((r) => r.w && r.w.ok);
  const asOf = first ? fmtTime(first.w.asOf, tz, tzL).slice(11) : null;
  return (
    `🌦 <b>Market weather</b> · next 4 hours\n` +
    (asOf ? `<i>from the last closed 1H candle, ${asOf}</i>\n` : "") +
    `\n${blocks.join("\n\n")}\n\n` +
    `<i>Weather tells you HOW BIG the next hours will be, never WHICH WAY.\n` +
    `Tested on about 10 months of Gold, Nasdaq and GBP/JPY: 13 to 29% closer than assuming "normal", and stormy stretches moved about twice as much as calm ones.</i>`
  );
}

// ── tap-to-toggle settings: /pairs, /tf, /quiet ─────────────────────────
// Every tap writes config.json; the bot re-reads these each cycle, so nothing
// needs a restart.
const QUIET = [
  ["solZone", "🎯 SOL zone (your setup)"],
  ["progressAlerts", "⏳ Progress pings while a 4H candle forms"],
  ["timingClock", "⏱️ Timing clock reminders (not entries)"],
  ["formingAlert", "⏰ Early warning before the 4H close"],
  ["ictSweepAlerts", "💧 ICT 'pool swept' heads-ups (not entries)"],
  ["ictAlerts", "🔁 ICT full setups"],
  ["oteAlert", "📐 OTE zone alerts"],
  ["riskCards", "🛡️ Risk card before each alert"],
  ["narrativeEnabled", "📖 Long candle story inside alerts"],
  ["firstSweepAlert", "⚡ First-side sweep heads-ups"],
  ["statusUpdateEnabled", "📊 Mid-candle status updates"],
  ["sweep15Alert", "🕒 15m sweep alerts"],
];
const QUIET_MODE_OFF = ["progressAlerts", "timingClock", "ictSweepAlerts", "ictAlerts", "oteAlert", "firstSweepAlert", "statusUpdateEnabled", "sweep15Alert", "narrativeEnabled"];
const TF_NAME = { 240: "4H", 60: "1H", 30: "30m", 15: "15m" };

function pairsKeyboard(cfg) {
  const on = (k) => cfg.instruments === "all" || (Array.isArray(cfg.instruments) && cfg.instruments.includes(k));
  const rows = [];
  for (let i = 0; i < INSTRUMENTS.length; i += 3)
    rows.push(INSTRUMENTS.slice(i, i + 3).map((x) => ({ text: `${on(x.key) ? "✅" : "⬜"} ${x.short}`, callback_data: `tog:pair:${x.key}` })));
  rows.push([{ text: "All on", callback_data: "tog:pair:*all" }, { text: "Real markets only", callback_data: "tog:pair:*reals" }]);
  return { inline_keyboard: rows };
}
function tfKeyboard(cfg) {
  const setup = (cfg.solZoneSetupTfs || [240, 60]).map(Number), trig = (cfg.solZoneTriggerTfs || [60]).map(Number);
  return { inline_keyboard: [
    [240, 60].map((t) => ({ text: `${setup.includes(t) ? "✅" : "⬜"} Setup ${TF_NAME[t]}`, callback_data: `tog:tf:setup:${t}` })),
    [60, 30, 15].map((t) => ({ text: `${trig.includes(t) ? "✅" : "⬜"} Trigger ${TF_NAME[t]}`, callback_data: `tog:tf:trig:${t}` })),
  ] };
}
function quietKeyboard(cfg) {
  const rows = QUIET.map(([k, label]) => [{ text: `${cfg[k] === false ? "⬜" : "✅"} ${label}`, callback_data: `tog:q:${k}` }]);
  rows.push([{ text: "🔇 Quiet mode: keep only sweeps + SOL zone", callback_data: "tog:q:*quiet" }]);
  return { inline_keyboard: rows };
}
// apply one tap; returns the refreshed keyboard, or null if not a settings tap
function applyToggle(data) {
  const cfg = loadConfig();
  const [, kind, a, b] = data.split(":");
  if (kind === "pair") {
    const all = INSTRUMENTS.map((x) => x.key);
    let cur = cfg.instruments === "all" ? all.slice() : (cfg.instruments || []).slice();
    if (a === "*all") cur = all.slice();
    else if (a === "*reals") cur = all.filter((k) => !k.startsWith("V"));
    else cur = cur.includes(a) ? cur.filter((k) => k !== a) : [...cur, a];
    const val = all.every((k) => cur.includes(k)) ? "all" : cur;
    saveField("instruments", val);
    return pairsKeyboard({ ...cfg, instruments: val });
  }
  if (kind === "tf") {
    if (a === "setup") {
      let set = (cfg.solZoneSetupTfs || [240, 60]).map(Number);
      set = set.includes(+b) ? set.filter((t) => t !== +b) : [...set, +b];
      if (!set.length) set = [240];                      // always find setups somewhere
      saveField("solZoneSetupTfs", set);
      return tfKeyboard({ ...cfg, solZoneSetupTfs: set });
    }
    let trig = (cfg.solZoneTriggerTfs || [60]).map(Number);
    trig = trig.includes(+b) ? trig.filter((t) => t !== +b) : [...trig, +b];
    if (!trig.length) trig = [60];                       // never leave it with nothing to watch
    saveField("solZoneTriggerTfs", trig);
    return tfKeyboard({ ...cfg, solZoneTriggerTfs: trig });
  }
  if (kind === "q") {
    if (a === "*quiet") {
      const next = { ...cfg };
      for (const k of QUIET_MODE_OFF) { saveField(k, false); next[k] = false; }
      saveField("solZone", true); next.solZone = true;
      return quietKeyboard(next);
    }
    const val = cfg[a] === false;                        // flip
    saveField(a, val);
    return quietKeyboard({ ...cfg, [a]: val });
  }
  return null;
}

// /perf solzone — the live scoreboard for the user's own setup, by level.
export function solZoneText(raw) {
  const all = raw.rows.filter((r) => r.source === "solzone");
  const closed = all.filter((r) => r.status === "closed" && r.outcome !== "unknown");
  const openN = all.filter((r) => r.status === "open").length;
  const head = `🎯 <b>SOL zone</b> · live paper test of your setup\n<i>SOL, one BOS, then the A/B rejection at a fib level. Stop above the wicks, target fib 0.</i>\n`;
  if (!all.length) return `${head}\nNothing booked yet. The first alert books itself here automatically.`;
  const sign = (x) => (x >= 0 ? "+" : "") + x.toFixed(2);
  const line = (label, rs) => {
    const a = agg(rs);
    if (!a.n) return `${label}: none settled yet`;
    return `${label}: <code>${a.n}</code> · <b>${a.winPct}%</b> won${a.n < 10 ? " (too few to tell)" : ""} · <b>${sign(a.expR)}R</b>/trade`;
  };
  // grade is "A/B 0.786" or "structure 0.786" (older rows: just "0.786")
  const lvlOf = (r) => String(r.grade || "").split(" ").pop();
  const kindOf = (r) => { const g = String(r.grade || ""); return g.startsWith("structure") ? "structure" : g.startsWith("breaker") ? "breaker" : "A/B"; };
  const levels = ["0.5", "0.618", "0.786", "0.886"].map((g) => line(`   at ${g}`, closed.filter((r) => lvlOf(r) === g)));
  const kinds = [["A/B", "A/B candles"], ["structure", "small-timeframe structure"], ["breaker", "failed order block tap"]].map(([k, label]) => line(`   ${label}`, closed.filter((r) => kindOf(r) === k)));
  const tfs = [...new Set(closed.map((r) => r.tf))].sort((a, b) => b - a).map((t) => line(`   ${TF_NAME[t] || t + "m"} trigger`, closed.filter((r) => r.tf === t)));
  const pairs = [...new Set(closed.map((r) => r.instKey))].sort().map((k) => line(`   ${k}`, closed.filter((r) => r.instKey === k)));
  return `${head}\n${line("All alerts", closed)}\n\n<b>By trigger</b>\n${kinds.join("\n")}\n\n<b>By level</b>\n${levels.join("\n")}\n` +
    (tfs.length ? `\n<b>By trigger timeframe</b>\n${tfs.join("\n")}\n` : "") +
    (pairs.length ? `\n<b>By pair</b>\n${pairs.join("\n")}\n` : "") +
    `\n<i>${openN} still running. Judge it after about 100 settled, not before.</i>`;
}

async function handleCommand(token, text, store, chatId) {
  const parts = text.trim().split(/\s+/);
  const cmd = (parts[0] || "").toLowerCase().replace(/@.*$/, "");

  // settings change the whole bot, so only the owner's chat may open them
  const owner = String(loadConfig().telegram?.chatId || "");
  if (["/pairs", "/tf", "/quiet"].includes(cmd) && owner && String(chatId) !== owner)
    return { text: "⛔ Settings can only be changed from the owner's chat." };
  if (cmd === "/pairs") return { text: "📋 <b>Pairs</b> · tap to switch a pair on or off. Applies to every alert.", reply_markup: pairsKeyboard(loadConfig()) };
  if (cmd === "/tf") return { text: "⏱ <b>SOL zone timeframes</b>\nSetup = where SOL + BOS is found. Trigger = where the A/B rejection is watched. Fewer triggers = fewer alerts.", reply_markup: tfKeyboard(loadConfig()) };
  if (cmd === "/quiet") return { text: "🔕 <b>Alert switches</b> · tap to turn each kind on or off. Quiet mode keeps the main sweep alerts and your SOL zone.", reply_markup: quietKeyboard(loadConfig()) };

  if (cmd === "/start" || cmd === "/help") {
    return { text:
      `👋 <b>Sweep-monitor commands</b>\n\n` +
      `<b>Settings</b>\n<b>/pairs</b> — switch pairs on or off · <b>/tf</b> — SOL zone timeframes · <b>/quiet</b> — switch alert types off\n\n` +
      `<b>/alert</b> — guided: pick a pair, then send the price\n` +
      `<b>/alert PAIR PRICE</b> — one-shot, e.g. <code>/alert GOLD 3350</code>\n` +
      `I'll ping you <b>3×</b> when the level is hit.\n` +
      `<b>/alerts</b> — list price alerts · <b>/cancel ID</b> — remove one\n\n` +
      `<b>/ote</b> — active A-grade OTE setups now (with chart)\n` +
      `<b>/status</b> — every pair's forming 4H candle at a glance\n` +
      `<b>/history</b> — recent alerts (<code>/history 20</code>, <code>/history ote</code>, <code>/history notes</code>)\n` +
      `<b>/search</b> — guided: pick a pair, then search a date, time, or fib level (61.8/78.6/88.6) to trace what fired · <code>/search GOLD 2026-07-08</code>\n` +
      `<b>/weather</b>: calm, normal or stormy for the next 4 hours on Gold, Nasdaq and GBP/JPY, with a stop width that survives normal noise and your size · <code>/weather GOLD</code>\n` +
      `<b>/price PAIR</b> — current price\n` +
      `<b>/note PAIR text</b> — journal your read (took it / skipped &amp; why); measurable later\n` +
      `<b>/card PAIR</b>: risk card before any trade: weather stop, your size, today's loss limit · <code>/card GOLD</code>\n` +
      `<b>/liquidity PAIR</b>: ICT liquidity map, buy-side and sell-side pools and the latest 30m/1H sweeps · <code>/liquidity GOLD</code>\n` +
      `<b>/risk 500 1 3</b>: account, risk % per trade, daily loss limit %. Risk cards on every real-market alert use these\n` +
      `<b>/trade PAIR long ENTRY STOP TARGET</b> — log a trade · <b>/close ID win|loss|PRICE</b>\n` +
      `<b>/trades</b> — open trades · <b>/report</b> — your real win rate &amp; expectancy in R\n` +
      `<b>/orders</b> — execution log (auto-traded vs skipped &amp; why) · <b>/halt</b> / <b>/resume</b> — kill switch
` +
      `<b>/perf</b> — the SETUP scoreboard: every alert auto-recorded &amp; settled at stop/target. Slice it: <code>/perf level</code>, <code>/perf tf</code>, <code>/perf V50</code>, <code>/perf manip</code>\n` +
      `<b>/perf firsthour</b> — live test of "wait for C's first hour to move your way"\n` +
      `<b>/perf retest</b> — live test of the inverted gap retest entry\n` +
      `<b>/perf solzone</b> — how your SOL zone alerts are doing, by trigger, level and pair\n\n` +
      `<b>Channels:</b> add this bot as admin to a group/channel, then post one of these there:\n` +
      `<code>/link reals</code> — Gold/Nasdaq/GBPJPY alerts only\n` +
      `<code>/link deriv</code> — Deriv synthetics (SOL-fib) alerts only\n` +
      `<code>/link ote</code> — A-grade OTE setups only\n` +
      `<code>/link alerts</code> — mirror of everything\n` +
      `<code>/unlink</code> — remove this chat from whatever it's linked to\n\n` +
      `Pairs:\n${pairMenu()}` };
  }

  if (cmd === "/trade" || cmd === "/t") {
    // /trade PAIR long|short ENTRY STOP [TARGET]
    if (parts.length < 5) {
      const tr = loadTrades();
      const openList = tr.open.length
        ? `\n\n<b>Open:</b>\n` + tr.open.map((t) => `<code>#${t.id}</code> ${instName(t.instKey)} ${t.dir} @${t.entry} sl ${t.stop}${t.target != null ? ` tp ${t.target}` : ""}`).join("\n")
        : "";
      return { text: `Log a trade: <code>/trade PAIR long|short ENTRY STOP [TARGET]</code>\n  e.g. <code>/trade GOLD long 3312 3299 3341</code>\nClose it with <code>/close ID win|loss|be|PRICE</code>.${openList}` };
    }
    const inst = resolveInst(parts[1]);
    if (!inst) return { text: `Unknown pair "<code>${parts[1]}</code>".\n${pairMenu()}` };
    const dir = parts[2].toLowerCase();
    const nums = parts.slice(3).map((x) => parseFloat(x.replace(/,/g, "")));
    if (nums.slice(0, 2).some((x) => !isFinite(x))) return { text: `Entry and stop must be numbers: <code>/trade GOLD long 3312 3299 3341</code>` };
    const store = loadTrades();
    try {
      const t = openTrade(store, { instKey: inst.key, dir, entry: nums[0], stop: nums[1], target: isFinite(nums[2]) ? nums[2] : null });
      saveTrades(store);
      logEvent({ event: "trade_open", inst: inst.key, tradeId: t.id, dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, plannedRR: t.rr != null ? +t.rr.toFixed(2) : null });
      return { text: `✅ Trade <code>#${t.id}</code> logged — ${idTag(inst)} <b>${t.dir}</b>\nEntry ${t.entry} · stop ${t.stop}${t.target != null ? ` · target ${t.target} (${t.rr.toFixed(1)}R)` : ""}\nClose with <code>/close ${t.id} win|loss|be|PRICE</code>.` };
    } catch (e) { return { text: `⚠️ ${e.message}` }; }
  }

  if (cmd === "/close" || cmd === "/c") {
    if (parts.length < 3) return { text: `Usage: <code>/close ID win|loss|be|PRICE</code> (ID from /trades).` };
    const id = parseInt(parts[1], 10);
    if (!id) return { text: `Need a trade ID: <code>/close 3 win</code> (see /trades).` };
    const store = loadTrades();
    try {
      const t = closeTrade(store, id, parts[2]);
      saveTrades(store);
      logEvent({ event: "trade_close", inst: t.instKey, tradeId: t.id, dir: t.dir, exit: t.exit, R: t.R });
      const emoji = t.R > 0 ? "🟢" : t.R < 0 ? "🔴" : "⚪";
      return { text: `${emoji} Closed <code>#${t.id}</code> ${instName(t.instKey)} at ${t.exit} → <b>${t.R >= 0 ? "+" : ""}${t.R}R</b>.\nSee your numbers with <code>/report</code>.` };
    } catch (e) { return { text: `⚠️ ${e.message}` }; }
  }

  if (cmd === "/trades") {
    const tr = loadTrades();
    if (!tr.open.length) return { text: `No open trades. Log one with <code>/trade GOLD long 3312 3299 3341</code>.` };
    return { text: `<b>Open trades</b>\n` + tr.open.map((t) => `<code>#${t.id}</code> ${instName(t.instKey)} ${t.dir} @${t.entry} · sl ${t.stop}${t.target != null ? ` · tp ${t.target} (${t.rr.toFixed(1)}R)` : ""}`).join("\n") + `\n\nClose with <code>/close ID win|loss|be|PRICE</code>.` };
  }

  if (cmd === "/report") {
    const store = loadTrades();
    const cfg = loadConfig();
    const arg = (parts[1] || "").toLowerCase();
    let sinceTs = 0, label = "All-time";
    if (arg === "week" || arg === "") { sinceTs = Math.floor(Date.now() / 1000) - 7 * 86400; label = "Last 7 days"; }
    else if (arg === "all") { sinceTs = 0; label = "All-time"; }
    else if (/^\d+$/.test(arg)) { sinceTs = Math.floor(Date.now() / 1000) - parseInt(arg, 10) * 86400; label = `Last ${arg} days`; }
    return { text: reportText(store, { label, sinceTs, account: cfg.account }) };
  }

  if (cmd === "/liquidity" || cmd === "/liq") {
    const inst = parts[1] ? resolveInst(parts[1]) : null;
    if (!inst) return { text: `Which pair? <code>/liquidity GOLD</code>, <code>/liquidity NAS100</code> or <code>/liquidity GBPJPY</code>` };
    if (inst.key.startsWith("V")) {
      return { text: `${idTag(inst)} is random by design: no real stop orders rest at its highs and lows, so there is no liquidity to map.` };
    }
    try {
      const now = Math.floor(Date.now() / 1000);
      const [h1, m30] = await Promise.all([fetchGran(inst, 500, 3600), fetchGran(inst, 500, 1800)]);
      const b1 = closedBars(h1, 60, now), b30 = closedBars(m30, 30, now);
      const A1 = analyzeLiquidity(b1), A30 = analyzeLiquidity(b30);
      const price = (m30[m30.length - 1] || h1[h1.length - 1]).close;
      return { text: liquidityMap({
        name: idTag(inst), price, levels: A1.levels, dist: (x) => distText(inst, x),
        last: [[60, A1.sweeps[A1.sweeps.length - 1], b1.length - 1], [30, A30.sweeps[A30.sweeps.length - 1], b30.length - 1]],
      }) };
    } catch (e) { return { text: `Liquidity map failed: ${e.message}` }; }
  }

  if (cmd === "/card") {
    const inst = parts[1] ? resolveInst(parts[1]) : null;
    if (!inst) return { text: `Which pair? <code>/card GOLD</code>, <code>/card NAS100</code> or <code>/card GBPJPY</code>` };
    if (inst.key.startsWith("V")) {
      return { text: `${idTag(inst)} is random by design, so its setups are muted and there is no weather to size from. Risk cards cover Gold, Nasdaq and GBP/JPY.` };
    }
    try { return { text: await buildRiskCard(inst) }; }
    catch (e) { return { text: `Risk card failed: ${e.message}` }; }
  }

  if (cmd === "/risk" || cmd === "/r") {
    const cfg = loadConfig();
    const cur = { balance: 0, riskPct: 1, dailyLossPct: DAILY_LOSS_PCT, ...(cfg.account || {}) };
    if (parts.length < 2) {
      return { text:
        `💰 <b>Risk settings</b>\n` +
        `Account: <code>$${cur.balance}</code> · risk per trade: <code>${cur.riskPct}%</code> ($${(cur.balance * cur.riskPct / 100).toFixed(2)})\n` +
        `Daily loss limit: <code>${cur.dailyLossPct}%</code> ($${(cur.balance * cur.dailyLossPct / 100).toFixed(2)})\n\n` +
        `Set with <code>/risk 500</code> (balance), <code>/risk 500 1</code> (+ risk %) or <code>/risk 500 1 3</code> (+ daily limit %).\n` +
        `Every risk card then shows your exact size and how much of today's limit is left.` };
    }
    const balance = parseFloat(parts[1].replace(/[$,]/g, ""));
    if (!isFinite(balance) || balance < 0) return { text: `"<code>${parts[1]}</code>" isn't a valid balance. e.g. <code>/risk 500</code>` };
    let riskPct = cur.riskPct || 1;
    if (parts[2] != null) {
      riskPct = parseFloat(parts[2].replace(/%/g, ""));
      if (!isFinite(riskPct) || riskPct <= 0) return { text: `"<code>${parts[2]}</code>" isn't a valid risk %. e.g. <code>/risk 500 1</code>` };
      if (riskPct > 3) return { text: `⚠️ ${riskPct}% per trade is how accounts die: at the validated 55% win rate a 5-loss streak is NORMAL (~every 40 trades) — that would be −${(riskPct * 5).toFixed(0)}%. I won't set above 3%. Use <code>/risk ${balance} 3</code> at most (1–2% recommended).` };
    }
    let dailyLossPct = cur.dailyLossPct;
    if (parts[3] != null) {
      dailyLossPct = parseFloat(parts[3].replace(/%/g, ""));
      if (!isFinite(dailyLossPct) || dailyLossPct <= 0) return { text: `"<code>${parts[3]}</code>" isn't a valid daily limit %. e.g. <code>/risk ${balance} ${riskPct} 3</code>` };
      if (dailyLossPct < riskPct) return { text: `A daily limit of ${dailyLossPct}% is smaller than one losing trade at ${riskPct}%. Set it to at least <code>${riskPct}</code>.` };
      if (dailyLossPct > 10) return { text: `⚠️ Losing more than 10% in one day is how accounts spiral. I won't set above 10%. Try <code>/risk ${balance} ${riskPct} 3</code>.` };
    }
    saveField("account", { balance, riskPct, dailyLossPct });
    const r$ = (balance * riskPct / 100).toFixed(2);
    const d$ = (balance * dailyLossPct / 100).toFixed(2);
    return { text:
      `✅ Account <code>$${balance}</code> · risk <code>${riskPct}%</code> = <b>$${r$} per trade</b>.\n` +
      `Daily loss limit <code>${dailyLossPct}%</code> = <b>$${d$}</b>, about ${Math.floor(dailyLossPct / riskPct + 1e-9)} full losses, then stop for the day.\n` +
      `A 5-loss streak costs ${(riskPct * 5).toFixed(1)}%, survivable by design.\n` +
      `Risk cards now show your exact size and today's limit.` };
  }

  if (cmd === "/note" || cmd === "/n") {
    // /note GOLD took it, structure clean   → journaled next to the setups in
    // events.jsonl so the user's discretionary read becomes measurable later.
    if (parts.length < 2) {
      return { text: `Usage: <code>/note PAIR your read...</code>\n  e.g. <code>/note GOLD took it, clean structure left</code>\n  or <code>/note GOLD skipped, no HTF level</code>\nYour note is journaled next to the alerts — months from now we can measure whether your filter beats the raw setups.` };
    }
    const inst = resolveInst(parts[1]);
    const noteText = parts.slice(inst ? 2 : 1).join(" ").trim();
    if (!noteText) return { text: `Add the note text: <code>/note ${inst ? inst.short : "GOLD"} took it, clean SOL + HTF level</code>` };
    const now = Math.floor(Date.now() / 1000);
    // attach the current 4H candle so the note lines up with that candle's alerts
    let h4Open = null;
    try {
      const cfg = loadConfig();
      if (inst) {
        const c = await fetch4H(inst, 2, cfg.bucketOffsetHours);
        const cur = c[c.length - 1];
        if (cur && cur.t + 14400 > now) h4Open = fmtTime(cur.t, cfg.displayTzOffset, cfg.displayTzLabel);
      }
    } catch {}
    logEvent({ event: "user_note", inst: inst ? inst.key : null, session: sessionOf(now), h4Open, note: noteText });
    return { text: `📝 Noted${inst ? ` for ${idTag(inst)}` : ""}${h4Open ? ` (H4 ${h4Open})` : ""}:\n<i>${noteText}</i>\nJournaled — <code>/history notes</code> to review.` };
  }

  if (cmd === "/price" || cmd === "/p") {
    const inst = resolveInst(parts[1]);
    if (!inst) return { text: parts[1] ? `Unknown pair "<code>${parts[1]}</code>".\n${pairMenu()}` : `Usage: <code>/price GOLD</code>\n${pairMenu()}` };
    try {
      const now = await currentPrice(inst);
      return { text: `${idTag(inst)} — <code>${fmt(now, dec(now))}</code>` };
    } catch { return { text: `Couldn't fetch ${inst.short} right now — try again in a moment.` }; }
  }

  if (cmd === "/status" || cmd === "/s") {
    const cfg = loadConfig();
    const G4 = 14400, now = Math.floor(Date.now() / 1000);
    const sel = cfg.instruments === "all" ? INSTRUMENTS : INSTRUMENTS.filter((i) => cfg.instruments.includes(i.key));
    const lines = [];
    for (const inst of sel) {
      try {
        const c = await fetch4H(inst, 3, cfg.bucketOffsetHours);
        const cur = c[c.length - 1], prev = c[c.length - 2];
        if (!cur || !prev || cur.t + G4 <= now) { lines.push(`${inst.emoji || "▫️"} <b>${inst.short}</b> · no forming candle (closed/weekend)`); continue; }
        const sH = cur.high > prev.high, sL = cur.low < prev.low;
        const swept = sH && sL ? "⬆️H+⬇️L BOTH swept" : sH ? "⬆️ HIGH swept" : sL ? "⬇️ LOW swept" : "— none swept";
        const el = Math.round(100 * (now - cur.t) / G4);
        const col = cur.close >= cur.open ? "🟢" : "🔴";
        lines.push(`${inst.emoji || "▫️"} <b>${inst.short}</b> · ${swept} · ${el}% · ${col} <code>${fmt(cur.close)}</code>`);
      } catch { lines.push(`${inst.emoji || "▫️"} <b>${inst.short}</b> · fetch failed`); }
    }
    return { text: `📊 <b>Forming 4H candle — all pairs</b>\n<i>swept sides vs prior candle · % elapsed · current</i>\n\n${lines.join("\n")}` };
  }

  if (cmd === "/history" || cmd === "/h") {
    const evPath = join(DIR, "events.jsonl");
    if (!existsSync(evPath)) return { text: "No history yet on this server — events accumulate from deployment onward." };
    const arg = (parts[1] || "").toLowerCase();
    const onlyOte = arg === "ote";
    const onlyNotes = arg === "notes" || arg === "note";
    let n = onlyOte || onlyNotes ? 10 : parseInt(arg, 10) || 10;
    n = Math.min(Math.max(n, 1), 20);
    const rows = readFileSync(evPath, "utf8").trim().split("\n").slice(-400)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && e.event && e.event !== "candleB_narrative")
      .filter((e) => (onlyOte ? e.event === "ote_setup" : onlyNotes ? e.event === "user_note" : true))
      .slice(-n).reverse();
    if (!rows.length) return { text: onlyOte ? "No OTE setups recorded yet — they're rare by design." : onlyNotes ? "No notes yet. Journal one with <code>/note GOLD your read...</code>" : "No events recorded yet." };
    return { text: `🗂 <b>Last ${rows.length}${onlyOte ? " OTE" : ""} events</b> (newest first)\n\n${rows.map(describeEvent).join("\n")}` };
  }

  if (cmd === "/ote" || cmd === "/o") {
    const cfg = loadConfig();
    const reals = INSTRUMENTS.filter((i) => !i.key.startsWith("V") &&
      (cfg.instruments === "all" || cfg.instruments.includes(i.key)));
    const actives = [];
    for (const inst of reals) {
      try {
        const c4 = await fetch4H(inst, cfg.oteLookback, cfg.bucketOffsetHours);
        const o = detectOTE(c4, { dispMult: cfg.oteDispMult });
        if (o) actives.push({ inst, o });
      } catch {}
    }
    if (!actives.length) return { text: "No active OTE setups right now (real pairs, strong displacement only). They're rare by design — ~3/week across all pairs." };
    // text summary first, then a chart per setup
    const lines = actives.map(({ inst, o }) => {
      const d = Math.max(dec(o.stop), dec(o.target));
      const zLo = fmt(Math.min(o.entryNear, o.entryFar), d), zHi = fmt(Math.max(o.entryNear, o.entryFar), d);
      return `${idTag(inst)} 🎯 <b>${o.dir}</b> <b>${o.deep ? "A+" : "A"}</b> · zone <code>${zLo}–${zHi}</code>${o.fvg ? " · FVG✓" : ""} · stop <code>${fmt(o.stop, d)}</code> · tgt <code>${fmt(o.target, d)}</code> · disp ${o.dispX.toFixed(1)}×`;
    });
    await tgSend(token, chatId, `🎯 <b>Active OTE setups</b> — ${actives.length}\n\n${lines.join("\n")}\n\n<i>charts following…</i>`);
    for (const { inst, o } of actives) {
      try {
        const c1 = await fetch1H(inst, chartCandleCount(o));
        const url = await renderOTEChart(inst, o, c1);
        if (url) await tgSendPhoto(token, chatId, url, `${idTag(inst)} — OTE ${o.dir} · 1H view`);
      } catch {}
    }
    return null; // replies already sent
  }

  if (cmd === "/alerts" || cmd === "/list") {
    if (!store.alerts.length) return { text: "No active price alerts. Set one with <code>/alert</code>." };
    return { text: `<b>Active price alerts</b>\n` + store.alerts.map((a) => {
      const inst = INSTRUMENTS.find((i) => i.key === a.instKey);
      const arrow = a.dir === "above" ? "⬆️ ≥" : "⬇️ ≤";
      return `<code>#${a.id}</code> ${inst ? idTag(inst) : a.instKey} ${arrow} <code>${fmt(a.price)}</code>${a.triggered ? " (firing…)" : ""}`;
    }).join("\n") + `\n\nCancel with <code>/cancel ID</code>.` };
  }

  if (cmd === "/cancel" || cmd === "/delete") {
    // /cancel with no id → abort a half-finished /alert or /search selection
    if (parts.length < 2) {
      if (store.pending[chatId]) { delete store.pending[chatId]; return { text: "Cancelled — no alert set." }; }
      if (store.searchPending[chatId]) { delete store.searchPending[chatId]; return { text: "Search cancelled." }; }
      return { text: "Usage: <code>/cancel ID</code> (get the ID from /alerts)." };
    }
    const id = parseInt(parts[1], 10);
    if (!id) return { text: "Usage: <code>/cancel ID</code> (get the ID from /alerts)." };
    const before = store.alerts.length;
    store.alerts = store.alerts.filter((a) => a.id !== id);
    return { text: store.alerts.length < before ? `✅ Cancelled alert #${id}.` : `No alert #${id} found.` };
  }

  if (cmd === "/alert") {
    // /alert            → step 1: show the pair keyboard
    if (parts.length < 2) return { text: "Pick a pair:", reply_markup: pairKeyboard() };
    const inst = resolveInst(parts[1]);
    if (!inst) return { text: `Unknown pair "<code>${parts[1]}</code>". Pick one:`, reply_markup: pairKeyboard() };
    // /alert PAIR       → jump to step 2: ask for the price
    if (parts.length < 3) { await promptForPrice(token, store, chatId, inst); return null; }
    // /alert PAIR PRICE → one-shot create
    const price = parseFloat(parts[2].replace(/,/g, ""));
    if (!isFinite(price) || price <= 0) return { text: `"<code>${parts[2]}</code>" isn't a valid price.` };
    delete store.pending[chatId];
    return { text: await createAlert(store, inst, price) };
  }

  if (cmd === "/halt" || cmd === "/resume") {
    const ex = loadExec();
    ex.halted = cmd === "/halt";
    saveExec(ex);
    return { text: ex.halted
      ? `🛑 <b>Execution HALTED.</b> No new orders (shadow or live) until <code>/resume</code>. Alerts keep coming and the paper book keeps measuring — only order placement stops.`
      : `▶️ <b>Execution resumed.</b> New setups will be evaluated again.` };
  }

  if (cmd === "/orders" || cmd === "/exec") {
    const ex = loadExec(), book = loadPaper();
    const st = execStats(ex, book);
    if (!ex.rows.length) {
      return { text: `📗 <b>Execution log</b> — empty so far.\n<i>Every setup will be auto-evaluated and logged here (taken or skipped, with the reason).</i>` };
    }
    const mode = ex.rows[ex.rows.length - 1].mode === "live" ? "🔴 LIVE" : "🧪 SHADOW";
    const sign = (x) => (x >= 0 ? "+" : "") + x.toFixed(2);
    const recent = ex.rows.slice(-8).reverse().map((r) => {
      const p = book.rows.find((x) => x.key === r.paperKey);
      const out = r.status !== "taken" ? "⏭" : !p || p.status === "open" ? "⏳" : p.outcome === "win" ? "✅" : p.outcome === "expired" ? "⌛" : "❌";
      const rTxt = p && p.status === "closed" ? ` ${sign(p.R)}R` : "";
      return `${out} ${instName(r.instKey)} ${r.dir} ${r.level ?? ""}${rTxt}${r.status !== "taken" ? ` <i>— ${r.reason}</i>` : ""}`;
    }).join("\n");
    const why = st.reasons.length ? `\n\n<b>Why setups were skipped</b>\n${st.reasons.slice(0, 5).map(([r, n]) => `<code>${n}×</code> ${r}`).join("\n")}` : "";
    return { text:
      `📗 <b>Execution log</b> · ${mode}${ex.halted ? " · 🛑 HALTED" : ""}\n` +
      `<b>${st.taken}</b> taken (${st.settled} settled, ${st.open} running) · <b>${st.skipped}</b> skipped\n` +
      (st.settled ? `<b>${st.winPct}%</b> win · <b>${sign(st.expR)}R</b>/order · <b>${sign(st.totalR)}R</b> total${st.usd ? ` · ${sign(st.usd).replace("+", "+$").replace("-", "-$")}` : ""}\n` : "") +
      `\n<b>Recent</b>\n${recent}${why}\n\n` +
      `<i>${mode === "🧪 SHADOW" ? "Shadow mode — decisions and sizing are real, nothing is sent to a broker." : "LIVE — real orders."} /halt to stop · /perf for the setup edge.</i>` };
  }

  if (cmd === "/perf" || cmd === "/setups") {
    // /perf                → headline + best/worst buckets
    // /perf V50            → everything for one instrument, sliced tf × level
    // /perf level | tf | inst | aged | manip | grade   → slice by that attribute
    const raw = loadPaper();
    if (["firsthour", "fh"].includes((parts[1] || "").toLowerCase())) return { text: firstHourText(raw) };
    if (["retest", "ifvg", "rt"].includes((parts[1] || "").toLowerCase())) return { text: retestText(raw) };
    if (["solzone", "sz", "zone"].includes((parts[1] || "").toLowerCase())) return { text: solZoneText(raw) };
    if ((parts[1] || "").toLowerCase() === "ict") return { text: ictPerfText(raw) };
    // The first-hour rule and the ICT model are their own experiments. Keep them
    // out of the alert scoreboard so those numbers stay comparable.
    const book = { ...raw, rows: raw.rows.filter((r) => r.source !== "firsthour" && r.source !== "ict" && r.source !== "retest" && r.source !== "solzone") };
    const closed = book.rows.filter((r) => r.status === "closed");
    const openN = book.rows.filter((r) => r.status === "open").length;
    if (!closed.length) {
      return { text: `📕 <b>Paper book</b>\nNothing settled yet${openN ? ` · ${openN} setup${openN > 1 ? "s" : ""} still running` : ""}.\n<i>Every alerted setup is auto-recorded and settled against its own stop/target. Give it a few days, then /perf tells you which pair·timeframe·level actually pays.</i>` };
    }
    const arg = (parts[1] || "").toLowerCase();
    // Each line must be readable on its own. Win rate alone is misleading
    // across fib levels (deeper entry = bigger R:R = lower breakeven), so
    // every row shows the win rate it NEEDED next to the one it got.
    const line = (b) => {
      const thin = b.n < THIN ? " ⚠️" : "";
      const sign = (x) => (x >= 0 ? "+" : "") + x.toFixed(2);
      const verdict = b.expR > 0 ? "✅" : "❌";
      const need = b.bePct != null ? ` (needed ${b.bePct}%)` : "";
      return `${verdict} <code>${String(b.n).padStart(3)}</code> ${b.label} — <b>${b.winPct}%</b>${need} · <b>${sign(b.expR)}R</b>/setup${thin}`;
    };
    const head = agg(closed);
    const sign = (x) => (x >= 0 ? "+" : "") + x.toFixed(2);
    const ambNote = head.ambiguous ? `\n<i>${head.ambiguous} of ${head.n} were same-candle stop+target (counted as losses — OHLC can't prove which came first).</i>` : "";
    const headline =
      `📕 <b>Paper book</b> — ${head.n} settled${openN ? ` · ${openN} running` : ""}\n` +
      `<b>${head.winPct}%</b> win${head.bePct != null ? ` (needed <b>${head.bePct}%</b>, winners paid ${head.avgWinR}R on average)` : ""} · <b>${sign(head.expR)}R</b> per setup · <b>${sign(head.totalR)}R</b> total${ambNote}\n` +
      `<i>Mechanical: auto-recorded on alert, settled at stop/target. No discretion, no hindsight.</i>\n` +
      `<i>Read it as: win% vs the % that level NEEDED. Deeper fibs risk less for more (0.618≈1.6R, 0.886≈7.8R), so a 20% win at 0.886 beats a 45% win at 0.618.</i>\n`;

    const known = { level: ["level"], tf: ["tf"], inst: ["instKey"], instrument: ["instKey"], aged: ["aged"], manip: ["manip"], grade: ["grade"], source: ["source"], session: ["session"] };
    if (known[arg]) {
      const rows = slice(book, known[arg]).filter((b) => b.label !== "null");
      return { text: `${headline}\n<b>By ${arg}</b> (best first)\n${rows.map(line).join("\n")}\n\n<i>⚠️ = under ${THIN} setups, too thin to trust.</i>` };
    }
    const inst = resolveInst(arg);
    if (inst) {
      const rows = slice(book, ["tf", "level"], (r) => r.instKey === inst.key);
      if (!rows.length) return { text: `${headline}\nNo settled setups yet for ${idTag(inst)}.` };
      const mine = agg(closed.filter((r) => r.instKey === inst.key));
      return { text:
        `📕 <b>${idTag(inst)}</b> — ${mine.n} settled · <b>${mine.winPct}%</b> · <b>${sign(mine.expR)}R</b>/setup\n\n` +
        `<b>By timeframe × level</b> (best first)\n${rows.map(line).join("\n")}\n\n<i>⚠️ = under ${THIN} setups, too thin to trust.</i>` };
    }
    // default: the headline plus the strongest and weakest full buckets
    const buckets = slice(book, ["instKey", "tf", "level"]).filter((b) => b.n >= THIN);
    const byLevel = slice(book, ["level"]);
    let body = `\n<b>By level</b>\n${byLevel.map(line).join("\n")}`;
    if (buckets.length) {
      body += `\n\n<b>Best pair·tf·level</b> (${THIN}+ samples)\n${buckets.slice(0, 5).map(line).join("\n")}`;
      if (buckets.length > 5) body += `\n\n<b>Worst</b>\n${buckets.slice(-3).map(line).join("\n")}`;
    } else {
      body += `\n\n<i>No pair·timeframe·level bucket has ${THIN}+ settled setups yet — keep collecting before trusting any single cell.</i>`;
    }
    return { text: `${headline}${body}\n\n<i>Slice it: /perf level · /perf tf · /perf inst · /perf aged · /perf manip · /perf grade · /perf V50 · /perf firsthour · /perf ict · /perf retest</i>` };
  }

  if (cmd === "/weather" || cmd === "/w") {
    try { return { text: await weatherMessage(parts[1], loadConfig()) }; }
    catch (e) { return { text: `Weather check failed: ${e.message}` }; }
  }

  if (cmd === "/search" || cmd === "/find") {
    // /search           → step 1: show the pair keyboard
    if (parts.length < 2) return { text: "Search which pair?", reply_markup: pairKeyboard("spair") };
    const inst = resolveInst(parts[1]);
    if (!inst) return { text: `Unknown pair "<code>${parts[1]}</code>". Pick one:`, reply_markup: pairKeyboard("spair") };
    // /search PAIR      → jump to step 2: ask what to look for
    if (parts.length < 3) { await promptForSearch(token, store, chatId, inst); return null; }
    // /search PAIR QUERY → one-shot
    delete store.searchPending[chatId];
    return { text: runSearch(inst, parts.slice(2).join(" ")) };
  }

  return null;
}

// ── /search — trace what actually fired for a pair around a date/time or at
// a given fib level. Reads events.jsonl (the same log /history uses) so this
// is a real answer from what was logged, not a guess — "did I miss it" and
// "what did you think at 14:00" become answerable from data.
const FIB_TOKENS = [
  { re: /(^|[^0-9])0?\.?618\b|61\.?8/, level: 0.618 },
  { re: /(^|[^0-9])0?\.?786\b|78\.?6/, level: 0.786 },
  { re: /(^|[^0-9])0?\.?886\b|88\.?6/, level: 0.886 },
  { re: /(^|[^0-9])0?\.?5\b|^50%?$/, level: 0.5 },
];
function parseFibQuery(q) {
  for (const { re, level } of FIB_TOKENS) if (re.test(q)) return level;
  return null;
}

function describeEvent(e) {
  const inst = INSTRUMENTS.find((i) => i.key === e.inst);
  const tag = inst ? idTag(inst) : (e.inst || "📒");
  const when = e.h4Open || e.sweepT || e.solT || "";
  switch (e.event) {
    case "ote_setup": return `${tag} 🎯 <b>OTE ${e.dir}</b>${e.deep != null ? ` <b>${e.deep ? "A+" : "A"}</b>` : ""} entry <code>${fmt(e.entryNear)}</code> stop <code>${fmt(e.stop)}</code> tgt <code>${fmt(e.target)}</code> · ${when}`;
    case "solfib": {
      const phaseTxt = e.phase === "armed" ? "🧲 armed (0.5)" : e.phase === "tap618" ? "🎯 0.618 tap" : e.phase === "tap886" ? "🎯🎯 0.886 DEEP tap" : e.phase === "manip" ? "⚡ CONFLUENCE (tap + 1H manipulation)" : e.phase;
      return `${tag} ${phaseTxt} ${e.dir}${e.aged ? " <i>(aged)</i>" : ""} sol <code>${fmt(e.sol)}</code> tgt <code>${fmt(e.target)}</code> · ${when}`;
    }
    case "user_note": return `${tag} 📝 <i>${e.note}</i> · ${when}`;
    case "sweep15_check": return `${tag} ${e.side === "high" ? "⬆️" : "⬇️"} 15m check: ${e.cleanSOL === true ? "✅ clean SOL" : e.cleanSOL === false ? "❌ no SOL" : "⏳ forming"} · ${when}`;
    case "confirmed": return `${tag} ✅ ${e.bias || ""} ${e.strength || ""} double-sweep · ${when}`;
    case "second_sweep": return `${tag} ⏳ ${e.bias || ""} forming double-sweep · ${when}`;
    case "fizzled": return `${tag} ⚠️ fizzled · ${when}`;
    case "first_sweep": return `${tag} ${e.side === "high" ? "⬆️" : "⬇️"} first ${e.side} sweep · ${when}`;
    case "progress": return `${tag} 🎯 ${e.milestone}% progress · ${when}`;
    case "status": return `${tag} 🔵 status snapshot · ${when}`;
    default: return `${tag} ${e.event} · ${when}`;
  }
}

export function runSearch(inst, queryRaw) {
  const evPath = join(DIR, "events.jsonl");
  if (!existsSync(evPath)) return "No history yet on this server — events accumulate from deployment onward.";
  const all = readFileSync(evPath, "utf8").trim().split("\n")
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e && e.event && e.event !== "candleB_narrative" && e.inst === inst.key);
  if (!all.length) return `No logged events yet for ${idTag(inst)}.`;

  const q = queryRaw.trim().toLowerCase();
  const fibLevel = parseFibQuery(q);
  let matches;
  if (fibLevel != null) {
    matches = all.filter((e) =>
      (e.event === "solfib" && ((fibLevel === 0.618 && e.phase === "tap618") || (fibLevel === 0.886 && e.phase === "tap886") || (fibLevel === 0.5 && e.phase === "armed"))) ||
      (e.event === "ote_setup" && (fibLevel === 0.618 || fibLevel === 0.786)));
  } else {
    // date/time search — match against every timestamp-ish field, formatted
    // the same way alerts already show it ("YYYY-MM-DD HH:MM"), so typing
    // what you saw on an alert finds it.
    matches = all.filter((e) => [e.h4Open, e.sweepT, e.solT, e.ts].filter(Boolean).some((s) => String(s).toLowerCase().includes(q)));
  }

  if (!matches.length) {
    if (fibLevel != null) return `No ${queryRaw} reactions found for ${idTag(inst)} yet in the logged history.`;
    // nearest events fallback — answers "what actually happened around then"
    // even when nothing matched exactly.
    const nearest = [...all].sort((a, b) => new Date(a.ts) - new Date(b.ts)).slice(-5);
    return `Nothing matched "<code>${queryRaw}</code>" for ${idTag(inst)}. Most recent logged events instead:\n\n${nearest.map(describeEvent).join("\n")}`;
  }
  matches.sort((a, b) => new Date(a.ts) - new Date(b.ts));
  const shown = matches.slice(-15);
  return `🔎 <b>${shown.length} match${shown.length > 1 ? "es" : ""}</b> for ${idTag(inst)} · "<code>${queryRaw}</code>"\n\n${shown.map(describeEvent).join("\n")}`;
}

// Poll Telegram for new commands / button taps / pending-price replies and act.
// Busy-guarded: slow commands (/ote, /status fetch many pairs) must not overlap
// with the next 5s tick, or the same message would be handled twice (the update
// offset is only saved at the end of a pass).
let polling = false;
export async function pollCommands(token) {
  if (polling) return;
  polling = true;
  try { await pollCommandsInner(token); } finally { polling = false; }
}

// Shared "/link <kind>" handler for both Channels (channel_post) and Groups
// (message). Groups may deliver the command as "/link@botname reals" when
// multiple bots share the group — strip the @mention before matching.
// Returns true if the text was a /link command (handled, whether or not it
// matched a known kind), false otherwise — callers use this to decide
// whether to fall through to normal command handling.
async function tryLink(token, rawText, cid) {
  const t = (rawText || "").trim().toLowerCase().replace(/^\/(link|unlink)@\S+/, "/$1");
  if (!cid) return false;
  if (t.startsWith("/unlink")) {
    const fields = ["oteChannelId", "realsChannelId", "derivChannelId", "alertsChannelId"];
    const cfg = loadConfig().telegram || {};
    const removed = fields.filter((f) => cfg[f] === cid);
    for (const f of removed) saveField(`telegram.${f}`, "");
    await tgSend(token, cid, removed.length
      ? `🔓 <b>Unlinked.</b> This chat no longer receives: ${removed.map((f) => f.replace("ChannelId", "")).join(", ")}.`
      : `This chat wasn't linked to any stream.`);
    return true;
  }
  if (!t.startsWith("/link")) return false;
  // Require an EXPLICIT keyword — a bare "/link" or a typo used to silently
  // default to "alerts" (mirror everything), which is almost never what was
  // meant and is easy to trigger by accident. Now it just explains the options.
  const kind = t.includes("ote") ? "ote" : t.includes("reals") ? "reals" : t.includes("deriv") ? "deriv" : t.includes("alerts") ? "alerts" : null;
  if (!kind) {
    await tgSend(token, cid,
      `Link this chat to a stream — pick one:\n` +
      `<code>/link reals</code> — Gold/Nasdaq/GBPJPY only\n` +
      `<code>/link deriv</code> — Deriv synthetics only\n` +
      `<code>/link ote</code> — A-grade OTE setups only\n` +
      `<code>/link alerts</code> — mirror of EVERYTHING (rarely what you want if you also linked reals/deriv elsewhere)`);
    return true;
  }
  const field = { ote: "oteChannelId", reals: "realsChannelId", deriv: "derivChannelId", alerts: "alertsChannelId" }[kind];
  saveField(`telegram.${field}`, cid);
  const msg = {
    ote: `🎯 <b>Linked.</b> This chat now receives <b>A-grade OTE setups only</b> (chart + levels). Nothing else will ever post here.`,
    reals: `🥇 <b>Linked.</b> This chat now receives every <b>Gold / Nasdaq / GBPJPY</b> alert (4H sweeps, OTE setups, first-sweep &amp; status digests).`,
    deriv: `🧲 <b>Linked.</b> This chat now receives every <b>Deriv synthetics</b> alert (the SOL-fib engine: armed / 0.618 / 0.886 taps).`,
    alerts: `🔗 <b>Linked.</b> This chat now mirrors <b>every alert</b> the bot sends — a clean archive, no command chatter.`,
  }[kind];
  await tgSend(token, cid, msg);
  return true;
}

async function pollCommandsInner(token) {
  const store = loadStore();
  const seqAtLoad = store.seq, idsAtLoad = new Set(store.alerts.map((a) => a.id));
  let updates;
  try {
    const r = await fetch(`${TG(token, "getUpdates")}?timeout=0&offset=${store.offset + 1}&allowed_updates=%5B%22message%22%2C%22callback_query%22%2C%22channel_post%22%5D`);
    const j = await r.json();
    if (!j.ok) return;
    updates = j.result;
  } catch { return; }
  if (!updates || !updates.length) return;

  let changed = false;
  for (const u of updates) {
    if (u.update_id > store.offset) { store.offset = u.update_id; changed = true; }

    // (0) channel post → only /link is honored here. Posting "/link ote" in a
    // channel (bot must be admin) makes it the dedicated OTE channel; "/link
    // alerts" the mirror-of-everything channel; "/link reals" every Gold/
    // Nasdaq/GBPJPY alert; "/link deriv" every synthetics (SOL-fib) alert.
    // Self-serve wiring — no config editing needed.
    if (u.channel_post) {
      const cp = u.channel_post;
      const cid = cp.chat?.id ? String(cp.chat.id) : null;
      if (cid && await tryLink(token, cp.text, cid)) changed = true;
      continue;
    }

    // (0b) GROUP message → same /link handling as channels. Telegram delivers
    // group text as `message`, not `channel_post` — without this, "/link reals"
    // posted in a Group (as opposed to a Channel) silently falls through to the
    // unknown-command handler below and gets no reply at all.
    if (u.message && (u.message.chat?.type === "group" || u.message.chat?.type === "supergroup")) {
      const cid = String(u.message.chat.id);
      if (await tryLink(token, u.message.text, cid)) { changed = true; continue; }
    }

    // (1) button tap on the pair keyboard → step 1 complete, prompt for
    // price ("pair:") or a search query ("spair:")
    if (u.callback_query) {
      const cq = u.callback_query;
      const chatId = cq.message?.chat?.id;
      const data = cq.data || "";
      await tgAnswerCallback(token, cq.id);
      if (chatId && data.startsWith("tog:")) {
        const owner = String(loadConfig().telegram?.chatId || "");
        if (owner && String(chatId) !== owner) { changed = true; continue; }   // not the owner: ignore the tap
        try {
          const kb = applyToggle(data);
          if (kb) await fetch(TG(token, "editMessageReplyMarkup"), { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, message_id: cq.message.message_id, reply_markup: kb }) });
        } catch (e) { console.log("  settings tap error:", e.message); }
        changed = true;
        continue;
      }
      if (chatId && data.startsWith("spair:")) {
        const inst = INSTRUMENTS.find((i) => i.key === data.slice(6));
        if (inst) { await promptForSearch(token, store, String(chatId), inst); changed = true; }
      } else if (chatId && data.startsWith("pair:")) {
        const inst = INSTRUMENTS.find((i) => i.key === data.slice(5));
        if (inst) { await promptForPrice(token, store, String(chatId), inst); changed = true; }
      }
      continue;
    }

    // (2) text message
    const msg = u.message;
    const text = msg?.text;
    const chatId = msg?.chat?.id;
    if (!text || !chatId) continue;
    const cid = String(chatId);

    if (text[0] === "/") {
      try {
        const out = await handleCommand(token, text, store, cid);
        if (out) await tgSend(token, cid, out.text, out.reply_markup);
        changed = true;
      } catch (e) { await tgSend(token, cid, `⚠️ ${e.message}`); }
      continue;
    }

    // (3) plain message while a pair is pending → treat it as the price (step 2)
    const pend = store.pending[cid];
    if (pend) {
      if (Math.floor(Date.now() / 1000) - (pend.at || 0) > PENDING_TTL) { delete store.pending[cid]; changed = true; continue; }
      const price = parseFloat(text.replace(/,/g, ""));
      const inst = INSTRUMENTS.find((i) => i.key === pend.instKey);
      if (!inst) { delete store.pending[cid]; changed = true; continue; }
      if (!isFinite(price) || price <= 0) { await tgSend(token, cid, `"<code>${text}</code>" isn't a valid price. Send a number like <code>3350</code>, or /cancel.`); continue; }
      delete store.pending[cid];
      try { await tgSend(token, cid, await createAlert(store, inst, price)); } catch (e) { await tgSend(token, cid, `⚠️ ${e.message}`); }
      changed = true;
      continue;
    }

    // (3b) plain message while a /search pair is pending → treat it as the query
    const spend = store.searchPending[cid];
    if (spend) {
      if (Math.floor(Date.now() / 1000) - (spend.at || 0) > PENDING_TTL) { delete store.searchPending[cid]; changed = true; continue; }
      const inst = INSTRUMENTS.find((i) => i.key === spend.instKey);
      delete store.searchPending[cid];
      if (inst) { try { await tgSend(token, cid, runSearch(inst, text)); } catch (e) { await tgSend(token, cid, `⚠️ ${e.message}`); } }
      changed = true;
    }
  }
  if (changed) saveStoreMerged(store, seqAtLoad, idsAtLoad);
}

// Check one instrument's latest candle against active price alerts. Fires the
// first ping the instant the level is touched, then repeats on subsequent calls
// until 3 pings are sent (so a fast wick can't be missed), then removes it.
// Returns an array of message strings to broadcast now.
export function checkPriceAlerts(inst, candle) {
  const store = loadStore();
  const mine = store.alerts.filter((a) => a.instKey === inst.key);
  if (!mine.length) return [];
  const out = [];
  let changed = false;
  for (const a of mine) {
    if (!a.triggered) {
      // The candle passed in is the FORMING 4H candle. Its high and low include
      // price action from before the alert existed, so using them made a fresh
      // alert fire instantly whenever the candle had already traded the level
      // earlier, and then it was gone by the time price really got there.
      // Remember the candle as it looked when the alert was first checked, and
      // only count a NEW high or low made after that.
      if (a.baseT == null) { a.baseT = candle.t; a.baseHigh = candle.high; a.baseLow = candle.low; changed = true; }
      const fresh = candle.t !== a.baseT;
      const hi = fresh || candle.high > a.baseHigh ? candle.high : candle.close;
      const lo = fresh || candle.low < a.baseLow ? candle.low : candle.close;
      const hit = a.dir === "above" ? hi >= a.price : lo <= a.price;
      if (!hit) continue;
      a.triggered = true; a.triggeredAt = Math.floor(Date.now() / 1000);
      changed = true;
    }
    if (a.triggered && a.remaining > 0) {
      const n = 4 - a.remaining; // 1st, 2nd, 3rd
      const arrow = a.dir === "above" ? "⬆️" : "⬇️";
      out.push(
        `🔔 <b>PRICE ALERT ${n}/3</b> — ${idTag(inst)} ${arrow} <b>${fmt(a.price)}</b>\n` +
        `Now: <code>${fmt(candle.close)}</code> · target ${a.dir} <code>${fmt(a.price)}</code>\n` +
        `<i>alert #${a.id}${n === 3 ? " · done, removing" : ""}</i>`
      );
      a.remaining--; changed = true;
    }
  }
  store.alerts = store.alerts.filter((a) => !(a.triggered && a.remaining <= 0));
  if (changed) saveStore(store);
  return out;
}
