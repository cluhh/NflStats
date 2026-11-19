'use strict';

// ---------- Constants ----------

const API = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';
const CACHE_PREFIX = 'nflstats:v1:';
const FIRST_SEASON = 2002; // first season with the current 32-team, 8-division layout

const DIVISIONS = {
  'AFC East': ['BUF', 'MIA', 'NE', 'NYJ'],
  'AFC North': ['BAL', 'CIN', 'CLE', 'PIT'],
  'AFC South': ['HOU', 'IND', 'JAX', 'TEN'],
  'AFC West': ['DEN', 'KC', 'LAC', 'LV'],
  'NFC East': ['DAL', 'NYG', 'PHI', 'WSH'],
  'NFC North': ['CHI', 'DET', 'GB', 'MIN'],
  'NFC South': ['ATL', 'CAR', 'NO', 'TB'],
  'NFC West': ['ARI', 'LAR', 'SEA', 'SF'],
};

// Older seasons use previous abbreviations for relocated teams.
const ABBR_ALIASES = { OAK: 'LV', SD: 'LAC', STL: 'LAR', LA: 'LAR', WAS: 'WSH' };

const DIVISION_OF = {};
for (const [div, teams] of Object.entries(DIVISIONS)) {
  for (const t of teams) DIVISION_OF[t] = div;
}
const ALL_TEAMS = Object.keys(DIVISION_OF);

// Season type 2 = regular season, 3 = postseason. Postseason week 4 is the Pro Bowl, so it's skipped.
const WEEKS = [
  ...Array.from({ length: 18 }, (_, i) => ({ type: 2, week: i + 1, label: `Week ${i + 1}`, short: `${i + 1}` })),
  { type: 3, week: 1, label: 'Wild Card', short: 'WC' },
  { type: 3, week: 2, label: 'Divisional', short: 'DIV' },
  { type: 3, week: 3, label: 'Conference Championships', short: 'CONF' },
  { type: 3, week: 5, label: 'Super Bowl', short: 'SB' },
];
WEEKS.forEach((w, i) => { w.order = i; });

// Real NFL results land about 13.5 points either side of the expected margin (one standard
// deviation), which turns a projected margin into a win probability.
const MARGIN_SD = 13.5;
const STRENGTH_ITERATIONS = 50;
const STRENGTH_PRIOR_GAMES = 2;
// How many times the rest of the regular season is played out for the projected playoff picture.
const SIMULATIONS = 5000;

// ---------- State ----------

const state = {
  season: null,
  games: [],
  teams: {},
  view: 'rankings',
  rankBy: 'power',
  gamesWeek: null,
  weeklyMetric: 'power',
  pictureMode: 'today',
  model: null,
};

const VIEWS = ['rankings', 'weekly', 'games', 'standings', 'about'];

// ---------- Data loading ----------

function cacheGet(key) {
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function cacheSet(key, value) {
  try {
    localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(value));
  } catch {
    // Storage full or blocked; the app still works without the cache.
  }
}

function normAbbr(abbr) {
  return ABBR_ALIASES[abbr] || abbr;
}

function parseTeam(t) {
  return {
    abbr: normAbbr(t.abbreviation),
    name: t.displayName,
    short: t.shortDisplayName || t.name,
    color: t.color ? `#${t.color}` : null,
    logo: t.logo || `https://a.espncdn.com/i/teamlogos/nfl/500/${normAbbr(t.abbreviation).toLowerCase()}.png`,
  };
}

function parseEvent(e, wk) {
  const c = e.competitions && e.competitions[0];
  if (!c) return null;
  const side = (ha) => {
    const x = c.competitors.find((t) => t.homeAway === ha);
    if (!x) return null;
    return { team: parseTeam(x.team), score: Number(x.score || 0) };
  };
  const home = side('home');
  const away = side('away');
  if (!home || !away || !DIVISION_OF[home.team.abbr] || !DIVISION_OF[away.team.abbr]) return null;
  const status = c.status && c.status.type ? c.status.type : {};
  return {
    id: e.id,
    date: e.date,
    order: wk.order,
    weekLabel: wk.label,
    postseason: wk.type === 3,
    neutral: !!c.neutralSite,
    final: !!status.completed,
    state: status.state || 'pre',
    detail: status.shortDetail || status.detail || '',
    home,
    away,
  };
}

async function fetchWeek(season, wk) {
  const key = `${season}:${wk.type}:${wk.week}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const url = `${API}?dates=${season}&seasontype=${wk.type}&week=${wk.week}`;
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`ESPN returned ${res.status} for ${wk.label}`);
  const json = await res.json();
  const games = (json.events || []).map((e) => parseEvent(e, wk)).filter(Boolean);

  // Only cache weeks that are completely finished; anything else may still change.
  const seasonOver = season < currentSeasonGuess();
  if (games.length && games.every((g) => g.final)) cacheSet(key, games);
  else if (!games.length && seasonOver) cacheSet(key, games);
  return games;
}

function currentSeasonGuess() {
  // NFL seasons start in September; January/February games belong to the previous season.
  const now = new Date();
  return now.getMonth() >= 2 ? now.getFullYear() : now.getFullYear() - 1;
}

async function loadSeason(season) {
  setStatus(`Loading ${season} season…`);
  let done = 0;
  const results = await Promise.all(WEEKS.map(async (wk) => {
    try {
      return await fetchWeek(season, wk);
    } finally {
      done += 1;
      setStatus(`Loading ${season} season… ${done}/${WEEKS.length} weeks`);
    }
  }));
  const games = results.flat().sort((a, b) => a.order - b.order || a.date.localeCompare(b.date));
  const teams = {};
  for (const g of games) {
    teams[g.home.team.abbr] = g.home.team;
    teams[g.away.team.abbr] = g.away.team;
  }
  return { games, teams };
}

// ---------- Ratings ----------

function resultFor(game, abbr) {
  const us = game.home.team.abbr === abbr ? game.home : game.away;
  const them = game.home.team.abbr === abbr ? game.away : game.home;
  const r = us.score > them.score ? 'W' : us.score < them.score ? 'L' : 'T';
  return { us, them, r, home: game.home.team.abbr === abbr };
}

// Offensive and defensive strength, where 1.00 is league average and higher is better.
//   offense = (points scored per game / league average) x opponents' average defensive strength
//   defense = (league average / points allowed per game) x opponents' average offensive strength
// Every team starts at 1.00 and the two are re-solved together for a fixed number of iterations.
// The prior games act like extra games against an average opponent at the league-average
// score, which keeps one- or two-game samples from producing extreme strengths.
function computePower(games) {
  const acc = {};
  for (const t of ALL_TEAMS) acc[t] = { pf: 0, pa: 0, n: 0, opps: [] };
  let totalPoints = 0;
  for (const g of games) {
    const h = g.home.team.abbr;
    const a = g.away.team.abbr;
    acc[h].pf += g.home.score; acc[h].pa += g.away.score; acc[h].n += 1; acc[h].opps.push(a);
    acc[a].pf += g.away.score; acc[a].pa += g.home.score; acc[a].n += 1; acc[a].opps.push(h);
    totalPoints += g.home.score + g.away.score;
  }
  const leagueAvg = games.length ? totalPoints / (2 * games.length) : 21;
  const k = STRENGTH_PRIOR_GAMES;

  let off = Object.fromEntries(ALL_TEAMS.map((t) => [t, 1]));
  let def = Object.fromEntries(ALL_TEAMS.map((t) => [t, 1]));
  for (let iter = 0; iter < STRENGTH_ITERATIONS; iter++) {
    const nextOff = {};
    const nextDef = {};
    for (const t of ALL_TEAMS) {
      const { pf, pa, n, opps } = acc[t];
      const scored = (pf + k * leagueAvg) / (n + k);
      const allowed = Math.max(1, (pa + k * leagueAvg) / (n + k));
      const oppDef = (opps.reduce((s, o) => s + def[o], 0) + k) / (n + k);
      const oppOff = (opps.reduce((s, o) => s + off[o], 0) + k) / (n + k);
      nextOff[t] = (scored / leagueAvg) * oppDef;
      nextDef[t] = (leagueAvg / allowed) * oppOff;
    }
    // Rescale so the average team is exactly 1.00 on offense and allows exactly the league
    // average on defense; without this the strengths drift up or down together.
    const offMean = ALL_TEAMS.reduce((s, t) => s + nextOff[t], 0) / ALL_TEAMS.length;
    const allowedMean = ALL_TEAMS.reduce((s, t) => s + 1 / nextDef[t], 0) / ALL_TEAMS.length;
    for (const t of ALL_TEAMS) {
      nextOff[t] /= offMean;
      nextDef[t] *= allowedMean;
    }
    off = nextOff;
    def = nextDef;
  }

  // Report defense as points allowed relative to average (lower is better), so offense and
  // defense both read as "points vs. average": 110% offense scores 10% more, 90% defense allows 10% less.
  const allowedPct = Object.fromEntries(ALL_TEAMS.map((t) => [t, 1 / def[t]]));

  // Overall strength: offense divided by defense, so 100% is average and higher is better.
  const rating = {};
  for (const t of ALL_TEAMS) rating[t] = off[t] / allowedPct[t];

  const sos = {};
  for (const t of ALL_TEAMS) {
    const { opps } = acc[t];
    sos[t] = opps.length ? opps.reduce((s, o) => s + rating[o], 0) / opps.length : 0;
  }
  return { rating, sos, off, def: allowedPct, leagueAvg };
}

function emptyRecord() {
  return { w: 0, l: 0, t: 0 };
}

function pct(rec) {
  const n = rec.w + rec.l + rec.t;
  return n ? (rec.w + rec.t / 2) / n : 0;
}

function fmtRecord(rec) {
  return rec.t ? `${rec.w}-${rec.l}-${rec.t}` : `${rec.w}-${rec.l}`;
}

function addResult(rec, r) {
  if (r === 'W') rec.w += 1;
  else if (r === 'L') rec.l += 1;
  else rec.t += 1;
}

// Regular-season records plus a few splits for the standings table.
function computeRecords(games) {
  const recs = {};
  for (const t of ALL_TEAMS) {
    recs[t] = {
      overall: emptyRecord(), div: emptyRecord(), conf: emptyRecord(),
      home: emptyRecord(), away: emptyRecord(),
      pf: 0, pa: 0, results: [],
    };
  }
  for (const g of games) {
    if (g.postseason) continue;
    for (const abbr of [g.home.team.abbr, g.away.team.abbr]) {
      const { us, them, r, home } = resultFor(g, abbr);
      const rec = recs[abbr];
      const opp = them.team.abbr;
      addResult(rec.overall, r);
      if (!g.neutral) addResult(home ? rec.home : rec.away, r);
      if (DIVISION_OF[opp] === DIVISION_OF[abbr]) addResult(rec.div, r);
      if (DIVISION_OF[opp].slice(0, 3) === DIVISION_OF[abbr].slice(0, 3)) addResult(rec.conf, r);
      rec.pf += us.score;
      rec.pa += them.score;
      rec.results.push(r);
    }
  }
  for (const t of ALL_TEAMS) {
    const res = recs[t].results;
    let n = 0;
    for (let i = res.length - 1; i >= 0 && res[i] === res[res.length - 1]; i--) n += 1;
    recs[t].streak = res.length ? `${res[res.length - 1]}${n}` : '–';
  }
  return recs;
}

function rankTeams(power, recs, by) {
  const key = {
    power: (t) => [power.rating[t]],
    offense: (t) => [power.off[t], power.rating[t]],
    defense: (t) => [-power.def[t], power.rating[t]],
    record: (t) => [pct(recs[t].overall), power.rating[t]],
  }[by];
  const sorted = [...ALL_TEAMS].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < ka.length; i++) if (kb[i] !== ka[i]) return kb[i] - ka[i];
    return a.localeCompare(b);
  });
  return Object.fromEntries(sorted.map((t, i) => [t, i + 1]));
}

function buildModel(allGames, rankBy) {
  const finals = allGames.filter((g) => g.final);
  const power = computePower(finals);
  const recs = computeRecords(finals);
  const ranks = rankTeams(power, recs, rankBy);

  // Rank movement compares against the rankings before the most recent week with results.
  const lastOrder = finals.length ? Math.max(...finals.map((g) => g.order)) : -1;
  const prevFinals = finals.filter((g) => g.order < lastOrder);
  let prevRanks = null;
  if (prevFinals.length) {
    prevRanks = rankTeams(computePower(prevFinals), computeRecords(prevFinals), rankBy);
  }
  const lastWeek = WEEKS.find((w) => w.order === lastOrder);

  // Last five results including playoffs, for the form column.
  const form = {};
  for (const t of ALL_TEAMS) form[t] = [];
  for (const g of finals) {
    for (const abbr of [g.home.team.abbr, g.away.team.abbr]) form[abbr].push(resultFor(g, abbr).r);
  }

  return { finals, power, recs, ranks, prevRanks, lastWeek, form };
}

// ---------- Rendering helpers ----------

const $ = (sel) => document.querySelector(sel);

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function signed(n, digits = 1) {
  const v = n.toFixed(digits);
  return n > 0 ? `+${v}` : v === (-0).toFixed(digits) ? (0).toFixed(digits) : v;
}

function pctStr(x) {
  return `${Math.round(x * 100)}%`;
}

function setStatus(msg, isError = false) {
  const el = $('#status');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.hidden = !msg;
}

function teamCell(abbr, sub) {
  const t = state.teams[abbr] || { abbr, name: abbr, logo: '' };
  return `
    <button class="team-link" data-team="${esc(abbr)}" type="button">
      <img class="logo" src="${esc(t.logo)}" alt="" loading="lazy">
      <span class="team-names">
        <span class="team-name">${esc(t.name)}</span>
        ${sub ? `<span class="team-sub">${esc(sub)}</span>` : ''}
      </span>
    </button>`;
}

function formChips(results) {
  return results.slice(-5).map((r) => `<span class="chip chip-${r}">${r}</span>`).join('');
}

// ---------- Views ----------

function renderRankings() {
  const m = state.model;
  const order = Object.entries(m.ranks).sort((a, b) => a[1] - b[1]).map(([t]) => t);
  const noGames = !m.finals.length;

  const rows = order.map((t) => {
    const rank = m.ranks[t];
    let move = '<span class="move flat">–</span>';
    if (m.prevRanks) {
      const d = m.prevRanks[t] - rank;
      if (d > 0) move = `<span class="move up" title="Up ${d} from last week">▲${d}</span>`;
      else if (d < 0) move = `<span class="move down" title="Down ${-d} from last week">▼${-d}</span>`;
    }
    const rating = m.power.rating[t];
    const rec = m.recs[t];
    const L = m.power.leagueAvg;
    const offCell = `<td class="num" style="${heatStyle(m.power.off[t], METRICS.offense)}" title="Expected ${(L * m.power.off[t]).toFixed(1)} pts/g vs. an average defense">${pctStr(m.power.off[t])}</td>`;
    const defCell = `<td class="num" style="${heatStyle(m.power.def[t], METRICS.defense)}" title="Expected ${(L * m.power.def[t]).toFixed(1)} pts/g allowed vs. an average offense">${pctStr(m.power.def[t])}</td>`;
    return `
      <tr>
        <td class="rank">${rank}</td>
        <td class="move-cell">${move}</td>
        <td class="team-col">${teamCell(t, DIVISION_OF[t])}</td>
        <td class="num">${fmtRecord(rec.overall)}</td>
        <td class="num rating-cell" style="${heatStyle(rating, METRICS.power)}">${pctStr(rating)}</td>
        ${offCell}
        ${defCell}
        <td class="num hide-md">${pctStr(m.power.sos[t])}</td>
        <td class="form hide-sm">${formChips(m.form[t])}</td>
      </tr>`;
  }).join('');

  const through = m.lastWeek ? `Through ${m.lastWeek.label}` : 'No games played yet';
  const moveNote = m.prevRanks ? ` · arrows show movement since the week before` : '';

  $('#view-rankings').innerHTML = `
    <div class="view-head">
      <div>
        <h2>${state.season} Power Rankings</h2>
        <p class="muted">${esc(through)}${moveNote}</p>
      </div>
      <div class="segmented" role="group" aria-label="Rank by">
        ${[['power', 'Power'], ['offense', 'Offense'], ['defense', 'Defense'], ['record', 'Record']].map(([k, label]) =>
          `<button type="button" data-rankby="${k}" class="${state.rankBy === k ? 'active' : ''}">${label}</button>`).join('')}
      </div>
    </div>
    ${noGames ? '<div class="card empty">No completed games for this season yet. Check back after kickoff.</div>' : `
    <div class="card table-wrap">
      <table class="rankings">
        <thead>
          <tr>
            <th class="rank">#</th>
            <th></th>
            <th class="team-col">Team</th>
            <th class="num">Record</th>
            <th class="num" title="Offense ÷ defense; 100% = average team">Power<span class="hide-sm"> rating</span></th>
            <th class="num" title="Points scored vs. average, schedule-adjusted (higher is better)">Off</th>
            <th class="num" title="Points allowed vs. average, schedule-adjusted (lower is better)">Def</th>
            <th class="num hide-md" title="Average power rating of opponents played; 100% = average">SOS</th>
            <th class="hide-sm">Last 5</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`}`;
}

function divisionSort(recs, power) {
  return (a, b) =>
    pct(recs[b].overall) - pct(recs[a].overall) ||
    pct(recs[b].div) - pct(recs[a].div) ||
    pct(recs[b].conf) - pct(recs[a].conf) ||
    (recs[b].pf - recs[b].pa) - (recs[a].pf - recs[a].pa) ||
    power.rating[b] - power.rating[a];
}

function seedingSort(recs, power) {
  return (a, b) =>
    pct(recs[b].overall) - pct(recs[a].overall) ||
    pct(recs[b].conf) - pct(recs[a].conf) ||
    (recs[b].pf - recs[b].pa) - (recs[a].pf - recs[a].pa) ||
    power.rating[b] - power.rating[a];
}

// Seven playoff seeds for a conference: four division winners, then three wild cards.
function playoffSeeds(recs, power, conf) {
  const byDiv = divisionSort(recs, power);
  const bySeed = seedingSort(recs, power);
  const divs = Object.keys(DIVISIONS).filter((d) => d.startsWith(conf));
  const leaders = divs.map((d) => [...DIVISIONS[d]].sort(byDiv)[0]).sort(bySeed);
  const rest = divs.flatMap((d) => DIVISIONS[d]).filter((t) => !leaders.includes(t)).sort(bySeed);
  return [...leaders, ...rest.slice(0, 3)];
}

// Plays out the rest of the regular season many times, each remaining game decided at
// random by its win probability, and counts how often each team makes the playoffs,
// wins its division, and lands on each seed.
function simulateSeason(m) {
  if (m.sim) return m.sim;
  const remaining = state.games.filter((g) => !g.final && !g.postseason).map((g) => {
    const h = g.home.team.abbr;
    const a = g.away.team.abbr;
    const pred = predictGame(m.power, g);
    return {
      h, a,
      pHome: winProbability(pred.home, pred.away),
      div: DIVISION_OF[h] === DIVISION_OF[a],
      conf: DIVISION_OF[h].slice(0, 3) === DIVISION_OF[a].slice(0, 3),
      ptsH: pred.home, ptsA: pred.away,
    };
  });

  const counts = {};
  for (const t of ALL_TEAMS) counts[t] = { playoffs: 0, division: 0, wins: 0, seeds: new Array(7).fill(0) };

  // Points for/against only break ties, so they get the projected points rather than random ones.
  const pf = {};
  const pa = {};
  for (const t of ALL_TEAMS) { pf[t] = m.recs[t].pf; pa[t] = m.recs[t].pa; }
  for (const g of remaining) {
    pf[g.h] += g.ptsH; pa[g.h] += g.ptsA;
    pf[g.a] += g.ptsA; pa[g.a] += g.ptsH;
  }

  const runs = remaining.length ? SIMULATIONS : 1;
  for (let i = 0; i < runs; i++) {
    const recs = {};
    for (const t of ALL_TEAMS) {
      const r = m.recs[t];
      recs[t] = { overall: { ...r.overall }, div: { ...r.div }, conf: { ...r.conf }, pf: pf[t], pa: pa[t] };
    }
    for (const g of remaining) {
      const [win, lose] = Math.random() < g.pHome ? [g.h, g.a] : [g.a, g.h];
      for (const [t, r] of [[win, 'W'], [lose, 'L']]) {
        addResult(recs[t].overall, r);
        if (g.div) addResult(recs[t].div, r);
        if (g.conf) addResult(recs[t].conf, r);
      }
    }
    for (const conf of ['AFC', 'NFC']) {
      playoffSeeds(recs, m.power, conf).forEach((t, s) => {
        counts[t].playoffs += 1;
        counts[t].seeds[s] += 1;
        if (s < 4) counts[t].division += 1;
      });
    }
    for (const t of ALL_TEAMS) counts[t].wins += recs[t].overall.w;
  }

  for (const t of ALL_TEAMS) {
    const c = counts[t];
    c.playoffs /= runs;
    c.division /= runs;
    c.wins /= runs;
    c.seeds = c.seeds.map((n) => n / runs);
    // Expected regular-season games still to play decides losses; ties stay as they are.
    const played = m.recs[t].overall;
    const left = remaining.filter((g) => g.h === t || g.a === t).length;
    c.losses = played.w + played.l + left - c.wins;
    c.avgSeed = c.seeds.reduce((s, p, k) => s + p * (k + 1), 0) / (c.playoffs || 1);
  }
  m.sim = { counts, remaining: remaining.length, runs };
  return m.sim;
}

// The most likely playoff field: each division's likeliest winner, ordered by average seed,
// then the three likeliest wild cards. Also returns the next teams in line.
function projectedSeeds(sim, conf) {
  const c = sim.counts;
  const divs = Object.keys(DIVISIONS).filter((d) => d.startsWith(conf));
  const leaders = divs
    .map((d) => [...DIVISIONS[d]].sort((a, b) => c[b].division - c[a].division || c[b].wins - c[a].wins)[0])
    .sort((a, b) => c[a].avgSeed - c[b].avgSeed);
  const rest = divs.flatMap((d) => DIVISIONS[d]).filter((t) => !leaders.includes(t))
    .sort((a, b) => c[b].playoffs - c[a].playoffs || c[b].wins - c[a].wins);
  return { seeds: [...leaders, ...rest.slice(0, 3)], bubble: rest.slice(3, 6) };
}

function oddsStr(p) {
  if (p >= 0.995 && p < 1) return '>99%';
  if (p > 0 && p < 0.005) return '<1%';
  return `${Math.round(p * 100)}%`;
}

function renderStandings() {
  const { recs, power } = state.model;
  const byDiv = divisionSort(recs, power);
  const sim = simulateSeason(state.model);
  const projected = state.pictureMode === 'projected' && sim.remaining > 0;

  const confs = ['AFC', 'NFC'].map((conf) => {
    const divs = Object.keys(DIVISIONS).filter((d) => d.startsWith(conf));
    const seeds = playoffSeeds(recs, power, conf);

    const tables = divs.map((d) => {
      const rows = [...DIVISIONS[d]].sort(byDiv).map((t) => {
        const r = recs[t];
        const diff = r.pf - r.pa;
        const seed = seeds.indexOf(t);
        return `
          <tr>
            <td class="team-col">${teamCell(t, seed >= 0 ? `Seed ${seed + 1}` : '')}</td>
            <td class="num">${r.overall.w}</td>
            <td class="num">${r.overall.l}</td>
            <td class="num">${r.overall.t}</td>
            <td class="num">${pct(r.overall).toFixed(3).replace(/^0/, '')}</td>
            <td class="num hide-sm">${fmtRecord(r.div)}</td>
            <td class="num hide-sm">${fmtRecord(r.conf)}</td>
            <td class="num hide-md">${fmtRecord(r.home)}</td>
            <td class="num hide-md">${fmtRecord(r.away)}</td>
            <td class="num hide-md">${r.pf}</td>
            <td class="num hide-md">${r.pa}</td>
            <td class="num ${diff > 0 ? 'pos-text' : diff < 0 ? 'neg-text' : ''}">${signed(diff, 0)}</td>
            <td class="num hide-sm">${r.streak}</td>
          </tr>`;
      }).join('');
      return `
        <div class="card table-wrap">
          <table class="standings">
            <thead>
              <tr>
                <th class="team-col">${esc(d)}</th>
                <th class="num">W</th><th class="num">L</th><th class="num">T</th><th class="num">Pct</th>
                <th class="num hide-sm">Div</th><th class="num hide-sm">Conf</th>
                <th class="num hide-md">Home</th><th class="num hide-md">Away</th>
                <th class="num hide-md">PF</th><th class="num hide-md">PA</th>
                <th class="num">Diff</th><th class="num hide-sm">Strk</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>`;
    }).join('');

    const seedTag = (i) => `<span class="seed-tag">${i < 4 ? 'Div' : 'WC'}</span>`;
    let picture;
    let note;
    if (projected) {
      const c = sim.counts;
      const proj = projectedSeeds(sim, conf);
      const projRec = (t) => `${c[t].wins.toFixed(1)}-${c[t].losses.toFixed(1)}${recs[t].overall.t ? `-${recs[t].overall.t}` : ''}`;
      const item = (t, label, tag) => `
        <li>
          <span class="seed">${label}</span>
          ${teamCell(t, `Proj. ${projRec(t)}`)}
          <span class="odds" title="${tag === 'Div' ? `Wins division ${oddsStr(c[t].division)} · ` : ''}Makes playoffs ${oddsStr(c[t].playoffs)}">${oddsStr(c[t].playoffs)}</span>
          ${tag ? `<span class="seed-tag">${tag}</span>` : ''}
        </li>`;
      picture = proj.seeds.map((t, i) => item(t, i + 1, i < 4 ? 'Div' : 'WC')).join('');
      if (proj.bubble.length) {
        picture += `<li class="bubble-head muted small">In the hunt</li>`
          + proj.bubble.map((t) => item(t, '', '')).join('');
      }
      note = `Most likely field from ${sim.runs.toLocaleString()} simulations of the remaining games.
        Percentages are each team's chance of making the playoffs.`;
    } else {
      picture = seeds.map((t, i) => `
        <li>
          <span class="seed">${i + 1}</span>
          ${teamCell(t, fmtRecord(recs[t].overall))}
          ${seedTag(i)}
        </li>`).join('');
      note = 'If the season ended today (simplified tiebreakers)';
    }
    const toggle = sim.remaining ? `
      <div class="segmented picture-toggle" role="group" aria-label="Playoff picture">
        ${[['today', 'Today'], ['projected', 'Projected']].map(([k, label]) =>
          `<button type="button" data-picture="${k}" class="${(projected ? 'projected' : 'today') === k ? 'active' : ''}">${label}</button>`).join('')}
      </div>` : '';

    return `
      <div class="conf">
        <h3>${conf}</h3>
        <div class="conf-grid">
          <div class="divs">${tables}</div>
          <aside class="card picture">
            <h4>Playoff picture</h4>
            ${toggle}
            <p class="muted small">${note}</p>
            <ol class="seeds">${picture}</ol>
          </aside>
        </div>
      </div>`;
  }).join('');

  $('#view-standings').innerHTML = `
    <div class="view-head">
      <div>
        <h2>${state.season} Standings</h2>
        <p class="muted">Regular season only</p>
      </div>
    </div>
    ${confs}`;
}

const METRICS = {
  power: { label: 'Power', get: (p, t) => p.rating[t], higherIsBetter: true, scale: 0.5 },
  offense: { label: 'Offense', get: (p, t) => p.off[t], higherIsBetter: true, scale: 0.35 },
  defense: { label: 'Defense', get: (p, t) => p.def[t], higherIsBetter: false, scale: 0.35 },
};

// Strengths as they stood after each week with results, using only games through that week.
function weeklySnapshots(m) {
  if (!m.weekly) {
    const orders = [...new Set(m.finals.map((g) => g.order))].sort((a, b) => a - b);
    m.weekly = orders.map((order) => {
      const played = new Set();
      for (const g of m.finals) {
        if (g.order === order) { played.add(g.home.team.abbr); played.add(g.away.team.abbr); }
      }
      return { week: WEEKS[order], played, power: computePower(m.finals.filter((g) => g.order <= order)) };
    });
  }
  return m.weekly;
}

// Green for better than average, red for worse, deeper the further from 100%.
function heatStyle(value, metric) {
  const good = metric.higherIsBetter ? value - 1 : 1 - value;
  const amount = Math.round(Math.min(1, Math.abs(good) / metric.scale) * 45);
  return `background: color-mix(in srgb, ${good >= 0 ? 'var(--pos)' : 'var(--neg)'} ${amount}%, transparent)`;
}

function renderWeekly() {
  const m = state.model;
  const metric = METRICS[state.weeklyMetric];
  const snaps = weeklySnapshots(m);
  const toggle = `
    <div class="segmented" role="group" aria-label="Metric">
      ${Object.entries(METRICS).map(([k, v]) =>
        `<button type="button" data-metric="${k}" class="${state.weeklyMetric === k ? 'active' : ''}">${v.label}</button>`).join('')}
    </div>`;

  if (!snaps.length) {
    $('#view-weekly').innerHTML = `
      <div class="view-head"><div><h2>${state.season} Weekly Strength</h2></div>${toggle}</div>
      <div class="card empty">No completed games for this season yet.</div>`;
    return;
  }

  const latest = snaps[snaps.length - 1].power;
  const prev = snaps.length > 1 ? snaps[snaps.length - 2].power : null;
  const sign = metric.higherIsBetter ? -1 : 1;
  const order = [...ALL_TEAMS].sort((a, b) => sign * (metric.get(latest, a) - metric.get(latest, b)));

  const rows = order.map((t, i) => {
    const cells = snaps.map((s) => {
      const v = metric.get(s.power, t);
      const bye = !s.played.has(t);
      return `<td class="num heat ${bye ? 'bye' : ''}" style="${heatStyle(v, metric)}"
        title="${esc(s.week.label)}${bye ? ' (bye)' : ''}: ${pctStr(v)}">${Math.round(v * 100)}</td>`;
    }).join('');
    let change = '<td class="num muted">–</td>';
    if (prev) {
      const d = Math.round((metric.get(latest, t) - metric.get(prev, t)) * 100);
      const better = metric.higherIsBetter ? d > 0 : d < 0;
      change = `<td class="num ${d === 0 ? 'muted' : better ? 'pos-text' : 'neg-text'}">${d > 0 ? '+' : ''}${d}</td>`;
    }
    return `
      <tr>
        <td class="rank">${i + 1}</td>
        <td class="team-col sticky">${teamCell(t)}</td>
        ${cells}
        ${change}
      </tr>`;
  }).join('');

  const better = metric.higherIsBetter ? 'higher' : 'lower';
  $('#view-weekly').innerHTML = `
    <div class="view-head">
      <div>
        <h2>${state.season} Weekly Strength</h2>
        <p class="muted">${metric.label} after each week, as a % of league average (${better} is better). Faded cells are bye weeks.</p>
      </div>
      ${toggle}
    </div>
    <div class="card table-wrap">
      <table class="weekly">
        <thead>
          <tr>
            <th class="rank">#</th>
            <th class="team-col sticky">Team</th>
            ${snaps.map((s) => `<th class="num" title="${esc(s.week.label)}">${esc(s.week.short)}</th>`).join('')}
            <th class="num" title="Change since the week before, in percentage points">Chg</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

// Expected points use the same model as the strengths: league average x own offense x
// opponent's defense (points-allowed factor). No home-field adjustment.
function predictGame(p, g) {
  const h = g.home.team.abbr;
  const a = g.away.team.abbr;
  return {
    home: p.leagueAvg * p.off[h] * p.def[a],
    away: p.leagueAvg * p.off[a] * p.def[h],
  };
}

// Standard normal CDF (Abramowitz & Stegun 7.1.26 approximation of erf, error < 1.5e-7).
function normalCdf(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))))
    * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

// Chance the team projected to score `ours` beats the one projected to score `theirs`.
function winProbability(ours, theirs) {
  return normalCdf((ours - theirs) / MARGIN_SD);
}

// Strengths as they stood before a given week, so a game is only ever predicted from
// results that were known before it was played. Week 1 starts everyone at average.
function powerBefore(m, order) {
  let power = null;
  for (const s of weeklySnapshots(m)) if (s.week.order < order) power = s.power;
  return power || (m.neutralPower ||= computePower([]));
}

// The projected winner of a finished game, graded against the real result.
// Returns null when the projection was a pick'em or the game ended in a tie.
function gradePick(m, g) {
  const pred = predictGame(powerBefore(m, g.order), g);
  const projMargin = pred.home - pred.away;
  const realMargin = g.home.score - g.away.score;
  if (Math.abs(projMargin) < 0.5 || realMargin === 0) return null;
  return Math.sign(projMargin) === Math.sign(realMargin);
}

// Default to the week in progress or coming up next; after the season, the last week played.
function defaultGamesWeek() {
  const pending = state.games.filter((g) => !g.final);
  if (pending.length) return Math.min(...pending.map((g) => g.order));
  return state.games.length ? Math.max(...state.games.map((g) => g.order)) : 0;
}

function pickRecord(m, games) {
  let right = 0;
  let wrong = 0;
  for (const g of games) {
    if (!g.final) continue;
    const graded = gradePick(m, g);
    if (graded === true) right += 1;
    if (graded === false) wrong += 1;
  }
  return { right, wrong };
}

function renderGames() {
  const m = state.model;
  if (state.gamesWeek === null) state.gamesWeek = defaultGamesWeek();
  const available = new Set(state.games.map((g) => g.order));
  const wk = WEEKS[state.gamesWeek];
  const games = state.games.filter((g) => g.order === state.gamesWeek);

  const chips = WEEKS.filter((w) => w.type === 2 || available.has(w.order)).map((w) => `
    <button type="button" data-week="${w.order}" class="${w.order === state.gamesWeek ? 'active' : ''}"
      ${available.has(w.order) ? '' : 'disabled'} title="${esc(w.label)}">${esc(w.short)}</button>`).join('');

  const fmtDate = (iso) => new Date(iso).toLocaleString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });

  const cards = games.map((g) => {
    const power = powerBefore(m, g.order);
    const pred = predictGame(power, g);
    const started = g.state !== 'pre';
    const projected = { [g.home.team.abbr]: pred.home, [g.away.team.abbr]: pred.away };

    const line = (side, other) => {
      const abbr = side.team.abbr;
      if (started) {
        const win = g.final && side.score > other.score;
        const lose = g.final && side.score < other.score;
        return `
          <div class="score-line ${win ? 'win' : ''} ${lose ? 'lose' : ''}">
            ${teamCell(abbr, fmtRecord(m.recs[abbr].overall))}
            <span class="score">${side.score}</span>
          </div>`;
      }
      const lose = projected[abbr] < projected[other.team.abbr];
      return `
        <div class="score-line ${lose ? 'lose' : ''}">
          ${teamCell(abbr, `${fmtRecord(m.recs[abbr].overall)} · Off ${pctStr(m.power.off[abbr])} · Def ${pctStr(m.power.def[abbr])}`)}
          <span class="score proj" title="Projected">${Math.round(projected[abbr])}</span>
        </div>`;
    };

    const margin = Math.abs(pred.home - pred.away);
    const fav = pred.home >= pred.away ? g.home.team : g.away.team;
    const favP = winProbability(Math.max(pred.home, pred.away), Math.min(pred.home, pred.away));
    const pick = margin < 0.5 ? 'Pick’em' : `${esc(fav.short)} by ${margin.toFixed(1)} (${Math.round(favP * 100)}%)`;

    let status = `<span class="proj-tag">Projected</span> ${esc(fmtDate(g.date))}`;
    let foot = `Projected: <strong>${pick}</strong> · total ${Math.round(pred.home + pred.away)}`;
    if (g.final) {
      status = esc(g.detail || 'Final');
      const graded = gradePick(m, g);
      const verdict = graded === true ? ' · <span class="pos-text">✓ Correct</span>'
        : graded === false ? ' · <span class="neg-text">✗ Missed</span>' : '';
      foot = `Predicted: ${pick} · ${Math.round(pred.away)}–${Math.round(pred.home)}${verdict}`;
    } else if (g.state === 'in') {
      status = `<span class="live">● ${esc(g.detail)}</span>`;
      foot = `Predicted: ${pick} · ${Math.round(pred.away)}–${Math.round(pred.home)}`;
    }

    return `
      <div class="card game ${started ? '' : 'upcoming'}">
        <div class="game-status">${status}${g.neutral ? ' · Neutral site' : ''}</div>
        ${line(g.away, g.home)}
        ${line(g.home, g.away)}
        <div class="pred-foot">${foot}</div>
      </div>`;
  }).join('');

  const week = pickRecord(m, games);
  const season = pickRecord(m, state.games);
  const notes = ['Away team listed first'];
  if (games.some((g) => !g.final)) {
    const basis = m.lastWeek ? `strengths through ${m.lastWeek.label}` : 'league-average strengths';
    notes.push(`upcoming games projected from ${basis}, no home-field edge`);
  }
  if (week.right + week.wrong) notes.push(`picks this week ${week.right}-${week.wrong}`);
  if (season.right + season.wrong) notes.push(`season ${season.right}-${season.wrong}`);

  $('#view-games').innerHTML = `
    <div class="view-head">
      <div>
        <h2>${state.season} ${esc(wk.label)}</h2>
        <p class="muted">${esc(notes.join(' · '))}</p>
      </div>
    </div>
    <div class="week-chips">${chips}</div>
    ${games.length ? `<div class="games-grid">${cards}</div>` : '<div class="card empty">No games scheduled.</div>'}`;
}

function renderTeamDialog(abbr) {
  const m = state.model;
  const t = state.teams[abbr];
  const games = state.games.filter((g) => g.home.team.abbr === abbr || g.away.team.abbr === abbr);
  // Expected wins: current record plus each remaining game's win probability.
  const current = m.recs[abbr].overall;
  let expWins = current.w;
  let expLosses = current.l;
  let projectedGames = 0;
  const rows = games.map((g) => {
    const { them, us, r, home } = resultFor(g, abbr);
    // Prediction from this team's side, using strengths known before that week.
    const pred = predictGame(powerBefore(m, g.order), g);
    const ourPts = home ? pred.home : pred.away;
    const theirPts = home ? pred.away : pred.home;
    const pr = Math.abs(ourPts - theirPts) < 0.5 ? null : ourPts > theirPts ? 'W' : 'L';
    const winP = winProbability(ourPts, theirPts);
    const projScore = `${Math.round(ourPts)}–${Math.round(theirPts)}`;
    let predCell = pr ? `<span class="chip chip-${pr}">${pr}</span> ${projScore}` : `<span class="muted">Even</span> ${projScore}`;
    predCell += ` <span class="muted small hide-sm" title="Win probability">${Math.round(winP * 100)}%</span>`;
    if (g.final) {
      const verdict = !pr || r === 'T' ? ''
        : pr === r ? ' <span class="pos-text" title="Correct pick">✓</span>'
        : ' <span class="neg-text" title="Missed pick">✗</span>';
      predCell = `<span class="past-pred">${predCell}</span>${verdict}`;
    } else if (!g.postseason) {
      projectedGames += 1;
      expWins += winP;
      expLosses += 1 - winP;
    }
    const opp = them.team.abbr;
    const oppPower = m.power.rating[opp];
    const where = g.neutral ? 'vs' : home ? 'vs' : '@';
    let result = '<span class="muted">—</span>';
    if (g.final) {
      result = `<span class="chip chip-${r}">${r}</span> ${us.score}–${them.score}`;
    } else if (g.state === 'in') {
      result = `<span class="live">● ${us.score}–${them.score}</span>`;
    }
    return `
      <tr>
        <td>${esc(g.postseason ? g.weekLabel : g.weekLabel.replace('Week ', ''))}</td>
        <td class="opp"><span class="muted">${where}</span> <img class="logo sm" src="${esc(state.teams[opp].logo)}" alt="">
          <span class="hide-sm">${esc(state.teams[opp].short)}</span><span class="show-sm">${esc(opp)}</span></td>
        <td class="num ${oppPower >= 1 ? 'pos-text' : 'neg-text'}">${pctStr(oppPower)}</td>
        <td>${result}</td>
        <td class="pred-cell">${predCell}</td>
      </tr>`;
  }).join('');

  const rec = m.recs[abbr];
  $('#team-detail').innerHTML = `
    <div class="dialog-head" style="--team:${esc(t.color || 'var(--accent)')}">
      <img class="logo lg" src="${esc(t.logo)}" alt="">
      <div>
        <h2>${esc(t.name)}</h2>
        <p class="muted">${esc(DIVISION_OF[abbr])}${projectedGames
          ? ` · Projected finish <strong class="proj-finish" title="Expected wins and losses, from each remaining game's win probability">${expWins.toFixed(1)}-${expLosses.toFixed(1)}${current.t ? `-${current.t}` : ''}</strong>` : ''}</p>
      </div>
      <button class="close" type="button" aria-label="Close">✕</button>
    </div>
    <div class="stat-row">
      <div class="stat"><span class="stat-label">Rank</span><span class="stat-val">#${m.ranks[abbr]}</span></div>
      <div class="stat"><span class="stat-label">Record</span><span class="stat-val">${fmtRecord(rec.overall)}</span></div>
      <div class="stat"><span class="stat-label">Power</span><span class="stat-val">${pctStr(m.power.rating[abbr])}</span></div>
      <div class="stat"><span class="stat-label">Offense</span><span class="stat-val">${pctStr(m.power.off[abbr])}</span></div>
      <div class="stat"><span class="stat-label">Defense</span><span class="stat-val">${pctStr(m.power.def[abbr])}</span></div>    </div>
    <div class="table-wrap">
      <table class="gamelog">
        <thead><tr><th>Wk</th><th>Opponent</th><th class="num" title="Opponent's current power rating">Power</th><th>Result</th><th title="Predicted result and score, from strengths known before that week">Predicted</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  const dlg = $('#team-dialog');
  if (!dlg.open) dlg.showModal();
}

function render() {
  if (!state.model) return;
  for (const v of VIEWS) {
    $(`#view-${v}`).hidden = v !== state.view;
  }
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));
  if (state.view === 'rankings') renderRankings();
  if (state.view === 'weekly') renderWeekly();
  if (state.view === 'games') renderGames();
  if (state.view === 'standings') renderStandings();
}

// ---------- Wiring ----------

async function selectSeason(season) {
  state.season = season;
  state.gamesWeek = null;
  try {
    const { games, teams } = await loadSeason(season);
    if (state.season !== season) return; // a newer selection superseded this one
    state.games = games;
    state.teams = teams;
    state.model = buildModel(games, state.rankBy);
    const stamp = new Date().toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    setStatus(games.length ? `Updated ${stamp}` : `No ${season} schedule found yet.`);
    render();
  } catch (err) {
    console.error(err);
    setStatus(`Couldn't load game data: ${err.message}. Check your connection and press Refresh.`, true);
  }
}

function init() {
  const select = $('#season');
  const current = currentSeasonGuess();
  for (let y = current; y >= FIRST_SEASON; y--) {
    select.insertAdjacentHTML('beforeend', `<option value="${y}">${y}</option>`);
  }
  select.addEventListener('change', () => selectSeason(Number(select.value)));
  $('#refresh').addEventListener('click', () => selectSeason(state.season));

  document.querySelector('.tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (!b) return;
    state.view = b.dataset.view;
    if (state.view === 'about') {
      for (const v of VIEWS) $(`#view-${v}`).hidden = v !== 'about';
      document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
    } else {
      render();
    }
  });

  document.querySelector('main').addEventListener('click', (e) => {
    const rb = e.target.closest('[data-rankby]');
    if (rb) {
      state.rankBy = rb.dataset.rankby;
      state.model = buildModel(state.games, state.rankBy);
      render();
      return;
    }
    const wk = e.target.closest('[data-week]');
    if (wk && !wk.disabled) {
      state.gamesWeek = Number(wk.dataset.week);
      render();
      return;
    }
    const pic = e.target.closest('[data-picture]');
    if (pic) {
      state.pictureMode = pic.dataset.picture;
      render();
      return;
    }
    const metric = e.target.closest('[data-metric]');
    if (metric) {
      state.weeklyMetric = metric.dataset.metric;
      render();
      return;
    }
    const team = e.target.closest('[data-team]');
    if (team) renderTeamDialog(team.dataset.team);
  });

  const dlg = $('#team-dialog');
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg || e.target.closest('.close')) { dlg.close(); return; }
    const team = e.target.closest('[data-team]');
    if (team) renderTeamDialog(team.dataset.team);
  });

  selectSeason(current);
}

init();
