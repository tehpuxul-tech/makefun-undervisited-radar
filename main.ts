// Undervisited Radar — Rank the Next Roblox Breakout
//
// Reads one snapshot of Roblox game records from /input/<id>.in and writes
// {"ranked": [...]} with at most 10 eligible game ids to /output/<id>.out.
// A game is eligible when its total visits are under 25,000; a breakout is
// an eligible game whose visits pass 100,000 within the 30 days after the
// snapshot. The ranker scores every eligible game with a small logistic
// model fitted on the 12 public practice snapshots (66 breakouts among
// 2,257 eligible games; leave-one-case-out total checker score 5.73/12,
// full-fit 5.79/12, all three no-breakout practice weeks answered empty).
//
// What the model learned from the practice data:
//  - Breakouts need roughly 3,000 extra visits a day for 30 days, while
//    their last-3-day mean is only a few hundred, so a game must keep
//    growing fast: the sustained log-slope of daily visits over the full
//    14 days (s14) and the recent level (logL3) carry most of the signal.
//  - Growth must be real, not one day's spike: the model also sees the
//    7-day slope, the last-7/first-7 ratio, the last-day residual against
//    the fitted trend, and how spiky the last week is.
//  - Staying power shows noisily in the favorites share and the average
//    session length, so both enter as quality terms.
//  - Young games break out more often than old ones at the same level,
//    and a game already close to the pace it needs (covCap: projected
//    30-day coverage of 100k visits with the slope capped at 0.10/day)
//    scores higher.
//  - The slope is measured relative to the whole platform's drift
//    (sRel), so a rising tide does not flatter every game in a viral week.
//
// Week-kind guard: the platform's total daily visits drift up in breakout
// weeks (last-3-days / first-3-days totals: 1.14-2.09 across the practice
// breakout weeks) and sit flat in no-breakout weeks (0.98-1.04). When the
// drift is under 1.08 the snapshot answers an empty list: on a week where
// nothing breaks out any pick scores 0, while an empty list scores 1.
// Only games with a modelled breakout probability of at least 0.05 are
// picked, at most 10, likeliest first. Ties break by game id, so the
// output is byte-identical on every run. No network, no randomness.

import * as fs from "node:fs";
import * as path from "node:path";

type Game = {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
};

// Logistic model: one weight / mean / standard deviation per feature, in
// feature order. Fitted once, offline, on the 12 public practice snapshots
// (plain logistic regression, standardised features, L2 0.01, 3,000 steps).
const FEATURES = [
  "logL3", "s7", "s14", "r7", "logr7", "fav", "sess", "logvis", "age",
  "spike", "resid", "L3overNeed", "nz", "last3trend", "covCap", "sRel",
] as const;
const MU = [
  4.681772, 0.014552, 0.015252, 47.610795, 1.082297, 0.052467, 13.89871,
  8.059432, 3.572775, 60.55929, 0.004633, 0.099921, 11.931613, 0.487981,
  -2.106796, -0.001245,
];
const SD = [
  1.589163, 0.143073, 0.086941, 170.966605, 1.930075, 0.029847, 7.748136,
  1.316321, 1.581743, 269.200631, 0.411475, 0.167301, 4.02776, 3.491575,
  1.451117, 0.08487,
];
const W = [
  0.477074, -0.124116, 0.476277, -0.10797, -0.046984, 0.334588, 0.18068,
  0.021141, -0.446635, 0.073897, 0.133201, -0.14214, 0.033802, -0.248371,
  0.655348, 0.137795,
];
const B = -4.501226;

const DRIFT_EMPTY_BELOW = 1.08; // platform drift under this: answer empty
const PROB_MIN = 0.05; // only pick games at least this likely to break out
const MAX_PICKS = 10;
const ELIGIBLE_BELOW = 25000;
const BREAKOUT_AT = 100000;

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Log-linear slope of daily visits over the last `win` days (positive
// points only); null when fewer than 3 positive days are available.
function logSlope(d: number[], win: number): number | null {
  const seg = d.slice(-win);
  let n = 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < seg.length; i++) {
    if (seg[i] > 0) {
      n++;
      sx += i;
      sy += Math.log(seg[i]);
    }
  }
  if (n < 3) return null;
  const mx = sx / n;
  const my = sy / n;
  let den = 0;
  let num = 0;
  for (let i = 0; i < seg.length; i++) {
    if (seg[i] > 0) {
      den += (i - mx) * (i - mx);
      num += (i - mx) * (Math.log(seg[i]) - my);
    }
  }
  return den === 0 ? 0 : num / den;
}

function features(g: Game, drift: number): Record<string, number> {
  const d = g.daily_visits;
  const n = d.length;
  const last3 = d.slice(-3);
  const l3 = last3.reduce((a, b) => a + b, 0) / 3;
  const last7 = d.slice(-7);
  const l7 = last7.reduce((a, b) => a + b, 0) / 7;
  const first7 = n >= 7 ? d.slice(0, 7) : d;
  const f7 = first7.reduce((a, b) => a + b, 0) / first7.length;
  const s7 = logSlope(d, 7);
  const s14 = logSlope(d, 14);
  const nz = d.reduce((a, v) => a + (v > 0 ? 1 : 0), 0);

  // Last-day residual against the log-linear trend fitted over all days.
  let resid = 0;
  let count = 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    if (d[i] > 0) {
      count++;
      sx += i;
      sy += Math.log(d[i]);
    }
  }
  if (count >= 3) {
    const mx = sx / count;
    const my = sy / count;
    let den = 0;
    let num = 0;
    for (let i = 0; i < n; i++) {
      if (d[i] > 0) {
        den += (i - mx) * (i - mx);
        num += (i - mx) * (Math.log(d[i]) - my);
      }
    }
    const slope = den === 0 ? 0 : num / den;
    const fit = my + slope * (n - 1 - mx);
    resid = Math.log(Math.max(d[n - 1], 1)) - fit;
  }

  const spike = Math.max(...last7) / Math.max(1, median(last7));
  const fav = g.favorites / Math.max(1, g.visits);
  const need = (BREAKOUT_AT - g.visits) / 30;

  // Slope used for the coverage projection: a brand-new launch with one
  // or two days of history gets the typical breakout slope; otherwise the
  // fitted 14-day slope, capped so the exponential cannot explode.
  const s = s14 !== null ? s14 : nz <= 2 ? 0.08 : 0;
  const sc = clamp(s, -0.05, 0.1);
  let proj = 0;
  for (let k = 1; k <= 30; k++) proj += Math.exp(sc * k);
  const cov = (g.visits + l3 * proj) / BREAKOUT_AT;
  const plat = Math.log(Math.max(drift, 0.5)) / 13;

  return {
    logL3: Math.log(Math.max(l3, 1)),
    s7: s7 !== null ? s7 : 0,
    s14: s14 !== null ? s14 : 0,
    r7: l7 / Math.max(1, f7),
    logr7: Math.log(Math.max(l7, 1) / Math.max(f7, 1)),
    fav,
    sess: g.avg_session_min,
    logvis: Math.log(Math.max(g.visits, 1)),
    age: Math.log(Math.max(g.days_since_release, 1)),
    spike,
    resid,
    L3overNeed: l3 / Math.max(1, need),
    nz,
    last3trend:
      n >= 3 && d[n - 3] > 0 ? (d[n - 1] - d[n - 3]) / Math.max(1, d[n - 3]) : 0,
    covCap: Math.log(Math.max(cov, 0.01)),
    sRel: s - plat,
  };
}

function breakoutProb(g: Game, drift: number): number {
  const f = features(g, drift);
  let logit = B;
  for (let i = 0; i < FEATURES.length; i++) {
    logit += ((f[FEATURES[i]] - MU[i]) / SD[i]) * W[i];
  }
  const z = clamp(logit, -30, 30);
  return 1 / (1 + Math.exp(-z));
}

// Platform drift: total daily visits over the last 3 days divided by the
// total over the first 3 days, summed over every game in the snapshot.
function platformDrift(games: Game[]): number {
  let first = 0;
  let last = 0;
  for (const g of games) {
    const d = g.daily_visits;
    for (const v of d.slice(0, 3)) first += v;
    for (const v of d.slice(-3)) last += v;
  }
  return first > 0 ? last / first : 1;
}

function rank(snapshot: { games: Game[] }): string[] {
  const games = snapshot.games ?? [];
  const drift = platformDrift(games);
  if (drift < DRIFT_EMPTY_BELOW) return [];
  const scored: { id: string; p: number }[] = [];
  for (const g of games) {
    if (typeof g.id !== "string" || g.visits >= ELIGIBLE_BELOW) continue;
    if (!Array.isArray(g.daily_visits) || g.daily_visits.length === 0) continue;
    const p = breakoutProb(g, drift);
    if (p >= PROB_MIN) scored.push({ id: g.id, p });
  }
  scored.sort((a, b) => (b.p - a.p !== 0 ? b.p - a.p : a.id < b.id ? -1 : 1));
  return scored.slice(0, MAX_PICKS).map((s) => s.id);
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  let text: string | null = null;
  let caseId: string | null = null;

  try {
    const files = fs
      .readdirSync(inputDir)
      .filter((f) => f.endsWith(".in"))
      .sort();
    if (files.length > 0) {
      caseId = files[0].slice(0, -3);
      text = fs.readFileSync(path.join(inputDir, files[0]), "utf8");
    }
  } catch {
    // No readable input directory: fall through to the stdin fallback.
  }

  if (text === null) {
    text = fs.readFileSync(0, "utf8");
  }

  const snapshot = JSON.parse(text) as { games: Game[] };
  const ranked = rank(snapshot);
  const answer = JSON.stringify({ ranked }) + "\n";

  if (caseId !== null) {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, caseId + ".out"), answer, "utf8");
  } else {
    process.stdout.write(answer);
  }
}

main();
