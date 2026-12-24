// How many SOL zone alerts a week, before and after the noise gate.
// Replays the live detector on the hourly library, 1H triggers, last 61 weeks.
//   node research/solzone-rate.mjs XAUUSD NAS100
import { readFileSync } from "fs";
import { findSetups, ladder, structureTrigger, breakerTap, muteReason, SZ } from "../solzone.mjs";
const DIR = process.env.H1_DIR || "C:/Users/hp/Documents/Smart ToDo List/h1-data";
const WEEKS = 61, H1 = 3600, H4 = 14400;
for (const key of process.argv.slice(2)) {
  const all = JSON.parse(readFileSync(`${DIR}/${key}-H1.json`, "utf8")).bars;
  const h1 = all.slice(-(WEEKS + 6) * 120).map(([t, open, high, low, close]) => ({ t, open, high, low, close }));
  const h4 = [];
  for (const b of h1) {
    const t = Math.floor((b.t - H1) / H4) * H4 + H1, c = h4.at(-1);
    if (c && c.t === t) { c.high = Math.max(c.high, b.high); c.low = Math.min(c.low, b.low); c.close = b.close; } else h4.push({ ...b, t });
  }
  const from = h1.at(-1).t - WEEKS * 7 * 86400, fired = [];
  for (const [bars, sec] of [[h4, H4], [h1, H1]]) for (const su of findSetups(bars, sec)) {
    const i = h1.findIndex((b) => b.t >= su.solT);
    const win = h1.slice(Math.max(0, i - 200), i + SZ.MAX_AGE * sec / H1);
    for (const [kind, fn] of [["ab", ladder], ["structure", structureTrigger], ["breaker", breakerTap]]) {
      if (kind === "structure" && sec === H1) continue;
      for (let level = 0; level < 0.886;) {
        const r = fn(su, win, H1, level);
        if (r.status !== "trigger" || !(r.level > level)) break;
        level = r.level;
        if (r.closedAt >= from) fired.push({ at: r.closedAt + (kind === "breaker" ? H1 : 0), dir: su.dir, r, sec });
      }
    }
  }
  fired.sort((a, b) => a.at - b.at);
  const gate = (list) => { const last = {}; let n = 0; for (const f of list) if (!muteReason(f.r, last[f.dir], f.at)) { n++; last[f.dir] = f.at; } return n; };
  console.log(JSON.stringify({ key, before: +(fired.length / WEEKS).toFixed(2), after: +(gate(fired) / WEEKS).toFixed(2), after4Honly: +(gate(fired.filter((f) => f.sec === H4)) / WEEKS).toFixed(2) }));
}
