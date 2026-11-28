// scripts/sync.js
//
// Pulls data from the public FPL API for one classic mini-league and writes it
// into Firestore so the website can read it without hitting the FPL API directly
// (the FPL API has no CORS support for browsers, and no auth is needed to read it).
//
// Uses Node 20+ native fetch (no node-fetch dependency required).
// Run manually:   FPL_LEAGUE_ID=878289 FIREBASE_SERVICE_ACCOUNT='<json>' node scripts/sync.js
// Run in CI:      triggered by .github/workflows/sync.yml

import admin from "firebase-admin";

const LEAGUE_ID = process.env.FPL_LEAGUE_ID;
if (!LEAGUE_ID) throw new Error("Missing FPL_LEAGUE_ID env var");

const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!serviceAccountJson) throw new Error("Missing FIREBASE_SERVICE_ACCOUNT env var");

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";

// Upgraded free OpenRouter chain — ordered for clean prose/JSON output first,
// capped with OpenRouter's official auto-router so catalog rotations never
// silently break AI features.
const OPENROUTER_MODEL_CHAIN = [
  "google/gemma-4-31b-it:free",
  "baidu/ernie-5.5-flash-preview:free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "google/gemma-4-26b-a4b-it:free",
  "openrouter/free",
];

// Defense-in-depth filter against reasoning-tuned models leaking chain-of-thought.
const REASONING_LEAK_PATTERN =
  /thinking process|chain.of.thought|^here.s (a|my) (thinking|reasoning)|\*\*analyze the request\*\*|\*\*identify key elements\*\*/i;

const AI_COOLDOWN_MS = 60 * 60 * 1000; // 60 min backoff after full chain failure

admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(serviceAccountJson)),
});
const db = admin.firestore();

const FPL_BASE = "https://fantasy.premierleague.com/api";
const POSITION_MAP = { 1: "GKP", 2: "DEF", 3: "MID", 4: "FWD" };
const NPT_ZONE = "Asia/Kathmandu";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function todayNPTServer() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: NPT_ZONE }).format(new Date());
}

function toNPTDateStr(isoStr) {
  if (!isoStr) return null;
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone: NPT_ZONE }).format(d);
}

// Resilient JSON fetcher with 15s timeout + exponential backoff retries on 429/5xx/network errors.
async function getJson(url, retries = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "office-fpl-league-sync/2.0",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) return await res.json();
      lastErr = new Error(`HTTP ${res.status} for ${url}`);
      if (res.status !== 429 && res.status < 500) throw lastErr;
    } catch (err) {
      lastErr = err;
    }
    if (attempt < retries) await sleep(600 * attempt);
  }
  throw lastErr;
}

// Cached AI cooldown state so failed runs don't hammer OpenRouter's 50 req/day free limit.
let aiStateCache = null;
async function getAiState() {
  if (aiStateCache !== null) return aiStateCache;
  const snap = await db.doc("adminConfig/aiState").get();
  aiStateCache = snap.exists ? snap.data() : {};
  return aiStateCache;
}
async function setAiCooldown(featureKey, untilMs) {
  const state = await getAiState();
  state[featureKey] = untilMs
    ? { cooldownUntil: untilMs, lastFailedAt: new Date().toISOString() }
    : { cooldownUntil: 0, lastSucceededAt: new Date().toISOString() };
  await db.doc("adminConfig/aiState").set({ [featureKey]: state[featureKey] }, { merge: true });
}

async function callOpenRouter(prompt, maxTokens = 600, featureKey = "default", forceRegen = false) {
  if (!OPENROUTER_API_KEY) {
    console.log(`⚠️  OPENROUTER_API_KEY not set — skipping AI generation (${featureKey})`);
    return null;
  }
  const state = await getAiState();
  const cooldownUntil = state[featureKey]?.cooldownUntil || 0;
  if (!forceRegen && Date.now() < cooldownUntil) {
    const minsLeft = Math.ceil((cooldownUntil - Date.now()) / 60000);
    console.log(`⏳ OpenRouter (${featureKey}) in cooldown (${minsLeft}m left) — skipping`);
    return null;
  }

  for (const model of OPENROUTER_MODEL_CHAIN) {
    try {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${OPENROUTER_API_KEY}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://office-fpl-league.web.app",
          "X-Title": "K&A Paid FPL",
        },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: "user",
              content: `${prompt}\n\nIMPORTANT: Respond with ONLY the final requested output. Do not show your reasoning, thinking process, analysis, or planning steps.`,
            },
          ],
          max_tokens: maxTokens,
          reasoning: { exclude: true },
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) {
        console.log(`⚠️  OpenRouter (${model}) failed (${res.status}) — trying next model`);
        continue;
      }
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content?.trim();
      if (text && REASONING_LEAK_PATTERN.test(text)) {
        console.log(`⚠️  OpenRouter (${model}) leaked reasoning trace — rejecting`);
        continue;
      }
      if (text) {
        await setAiCooldown(featureKey, 0);
        return text;
      }
      console.log(`⚠️  OpenRouter (${model}) returned empty content — trying next model`);
    } catch (err) {
      console.log(`⚠️  OpenRouter (${model}) errored: ${err.message} — trying next model`);
    }
  }
  console.log(`⚠️  All OpenRouter models failed for ${featureKey} — backing off 60m`);
  await setAiCooldown(featureKey, Date.now() + AI_COOLDOWN_MS);
  return null;
}

function parseJsonFromAi(text) {
  if (!text) return null;
  const cleaned = text.replace(/```json|```/gi, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const startObj = cleaned.indexOf("{");
    const endObj = cleaned.lastIndexOf("}");
    if (startObj !== -1 && endObj > startObj) {
      try {
        return JSON.parse(cleaned.slice(startObj, endObj + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

// Collapse chained transfers within the same GW:
// A -> B followed by B -> C becomes A -> C; A -> B then B -> A cancels out.
function collapseChainTransfers(rawTransfers) {
  if (!rawTransfers || rawTransfers.length === 0) return [];
  const ordered = [...rawTransfers].sort((a, b) => new Date(a.time || 0) - new Date(b.time || 0));
  const pairs = [];
  for (const t of ordered) {
    const prevIdx = pairs.findIndex((p) => p.element_in === t.element_out);
    if (prevIdx !== -1) {
      const prev = pairs[prevIdx];
      if (prev.element_out === t.element_in) {
        pairs.splice(prevIdx, 1); // bought and sold back the exact same player
      } else {
        pairs[prevIdx] = {
          element_out: prev.element_out,
          element_out_cost: prev.element_out_cost,
          element_in: t.element_in,
          element_in_cost: t.element_in_cost,
          time: t.time,
        };
      }
    } else {
      pairs.push({
        element_out: t.element_out,
        element_out_cost: t.element_out_cost,
        element_in: t.element_in,
        element_in_cost: t.element_in_cost,
        time: t.time,
      });
    }
  }
  return pairs;
}

// Exact formation-legal optimal XI points gain from a 15-man squad.
// Skips Bench Boost weeks (all 15 already count).
function computeOptimalBenchGain(starting, bench, playersMap, pointsFn, chip) {
  if (chip === "bboost") return 0;
  const all = [...(starting || []), ...(bench || [])].map((p) => {
    const elId = typeof p === "object" ? p.element : p;
    const pts = typeof pointsFn === "function" ? pointsFn(p) : (p.pts ?? 0);
    const pos = playersMap.get(elId)?.element_type || 3;
    return { elId, pos, pts };
  });
  if (all.length < 11) return 0;

  const actualRawXI = (starting || []).reduce(
    (sum, p) => sum + (typeof pointsFn === "function" ? pointsFn(p) : (p.pts ?? 0)),
    0
  );

  const gkps = all.filter((p) => p.pos === 1);
  const outfield = all.filter((p) => p.pos !== 1);
  if (gkps.length === 0 || outfield.length < 10) return 0;

  const bestGkpPts = Math.max(...gkps.map((p) => p.pts));
  const totalOutPts = outfield.reduce((s, p) => s + p.pts, 0);
  const totalPos = { 2: 0, 3: 0, 4: 0 };
  outfield.forEach((p) => {
    if (totalPos[p.pos] !== undefined) totalPos[p.pos]++;
  });

  // Choose 10 of N outfield players (drop N-10 players, usually 3 -> C(13,3)=286 checks).
  const dropCount = outfield.length - 10;
  let bestOutPts = -Infinity;

  function pickDrops(startIdx, dropsLeft, droppedPts, dropPos) {
    if (dropsLeft === 0) {
      const def = totalPos[2] - dropPos[2];
      const mid = totalPos[3] - dropPos[3];
      const fwd = totalPos[4] - dropPos[4];
      if (def >= 3 && def <= 5 && mid >= 2 && mid <= 5 && fwd >= 1 && fwd <= 3) {
        const score = totalOutPts - droppedPts;
        if (score > bestOutPts) bestOutPts = score;
      }
      return;
    }
    for (let i = startIdx; i <= outfield.length - dropsLeft; i++) {
      const p = outfield[i];
      dropPos[p.pos]++;
      pickDrops(i + 1, dropsLeft - 1, droppedPts + p.pts, dropPos);
      dropPos[p.pos]--;
    }
  }

  if (dropCount === 0) {
    bestOutPts = totalOutPts;
  } else {
    pickDrops(0, dropCount, 0, { 2: 0, 3: 0, 4: 0 });
  }

  if (bestOutPts === -Infinity) return 0;
  return Math.max(0, bestGkpPts + bestOutPts - actualRawXI);
}

// Simulate live auto-subs & vice-captain takeover while a GW is still live (!isFinal).
function buildSquadSnapshot(picks, livePointsByElement, liveStatsByElement, playersMap, teamsById, clubFinishedInGw, isFinal) {
  const activeChip = picks.active_chip || null;
  const rawPicks = picks.picks || [];

  const toItem = (p) => {
    const el = p.element;
    const pl = playersMap.get(el);
    const teamCode = pl ? teamsById.get(pl.team) || "UNK" : "UNK";
    const mins = liveStatsByElement[el]?.minutes ?? 0;
    const pts = livePointsByElement[el] ?? 0;
    return {
      element: el,
      posType: pl?.element_type || 3,
      teamCode,
      position: p.position,
      pts,
      mins,
      multiplier: p.multiplier ?? 1,
      isCaptainPick: !!p.is_captain,
      isVicePick: !!p.is_vice_captain,
      isCaptain: (p.multiplier ?? 1) >= 2,
      autoSubIn: false,
      autoSubOut: false,
      vcActivated: false,
    };
  };

  let starting = rawPicks.filter((p) => p.position <= 11).map(toItem);
  let bench = rawPicks
    .filter((p) => p.position > 11)
    .sort((a, b) => a.position - b.position)
    .map(toItem);

  if (!isFinal) {
    // 1. Live Vice-Captain takeover if captain got 0 mins and captain's club finished all GW fixtures.
    const cap = starting.find((p) => p.isCaptainPick);
    const vc = starting.find((p) => p.isVicePick) || bench.find((p) => p.isVicePick);
    if (cap && vc && cap.multiplier >= 2 && cap.mins === 0 && clubFinishedInGw.get(cap.teamCode)) {
      if (vc.mins > 0 || !clubFinishedInGw.get(vc.teamCode)) {
        const mult = cap.multiplier;
        cap.multiplier = 1;
        cap.isCaptain = false;
        vc.multiplier = mult;
        vc.isCaptain = true;
        vc.vcActivated = true;
      }
    }

    // 2. Live formation-legal auto-subs (skipped on Bench Boost where all 15 score).
    if (activeChip !== "bboost") {
      const canPlayOrPending = (p) => p.mins > 0 || !clubFinishedInGw.get(p.teamCode);
      const countForm = (list) => {
        const c = { 1: 0, 2: 0, 3: 0, 4: 0 };
        list.forEach((p) => {
          c[p.posType] = (c[p.posType] || 0) + 1;
        });
        return c;
      };

      const deadStarters = starting.filter((p) => p.mins === 0 && clubFinishedInGw.get(p.teamCode));
      const availableBench = bench.filter((p) => p.mins > 0);

      for (const dead of deadStarters) {
        for (let bIdx = 0; bIdx < availableBench.length; bIdx++) {
          const sub = availableBench[bIdx];
          if (sub.autoSubIn) continue;
          if (dead.posType === 1 && sub.posType !== 1) continue;
          if (dead.posType !== 1 && sub.posType === 1) continue;

          const trial = starting.map((p) => (p.element === dead.element ? sub : p));
          const f = countForm(trial);
          if (f[1] === 1 && f[2] >= 3 && f[3] >= 2 && f[4] >= 1) {
            dead.autoSubOut = true;
            sub.autoSubIn = true;
            // Swap positions in the displayed arrays so live Pitch View reflects the active XI
            const sIdx = starting.findIndex((p) => p.element === dead.element);
            const origBIdx = bench.findIndex((p) => p.element === sub.element);
            starting[sIdx] = sub;
            bench[origBIdx] = dead;
            break;
          }
        }
      }
    }
  }

  const liveGrossPoints =
    activeChip === "bboost"
      ? [...starting, ...bench].reduce((s, p) => s + p.pts * Math.max(p.multiplier, 1), 0)
      : starting.reduce((s, p) => s + p.pts * Math.max(p.multiplier, 1), 0);

  const liveBenchPoints = activeChip === "bboost" ? 0 : bench.reduce((s, p) => s + p.pts, 0);
  const effectiveCaptain =
    starting.find((p) => p.isCaptain)?.element ||
    starting.find((p) => p.isCaptainPick)?.element ||
    null;

  const strip = (p) => {
    const out = {
      element: p.element,
      pts: p.pts,
      multiplier: p.multiplier,
      isCaptain: p.isCaptain,
    };
    if (p.autoSubIn) out.autoSubIn = true;
    if (p.autoSubOut) out.autoSubOut = true;
    if (p.vcActivated) out.vcActivated = true;
    return out;
  };

  return {
    starting: starting.map(strip),
    bench: bench.map(strip),
    chip: activeChip,
    captain: effectiveCaptain,
    viceCaptain: rawPicks.find((p) => p.is_vice_captain)?.element || null,
    liveGrossPoints,
    liveBenchPoints,
  };
}

function normalizeDreamTeam(dt, playersMap) {
  const list = dt?.team || dt?.top_players || [];
  return list
    .map((p) => {
      const id = p.element ?? p.id;
      const pl = playersMap.get(id);
      return {
        id,
        points: p.points ?? p.pts ?? 0,
        position: pl?.element_type ?? 3, // true 1=GKP, 2=DEF, 3=MID, 4=FWD
      };
    })
    .filter((p) => p.id != null);
}

async function main() {
  console.log(`Syncing league ${LEAGUE_ID}...`);

  // 1. Bootstrap + event-status + full-season fixtures in parallel
  const [bootstrap, eventStatus, allSeasonFixtures] = await Promise.all([
    getJson(`${FPL_BASE}/bootstrap-static/`),
    getJson(`${FPL_BASE}/event-status/`).catch((err) => {
      console.log(`⚠️  event-status fetch failed: ${err.message}`);
      return null;
    }),
    getJson(`${FPL_BASE}/fixtures/`).catch((err) => {
      console.log(`⚠️  full fixtures fetch failed: ${err.message}`);
      return [];
    }),
  ]);

  const players = new Map(bootstrap.elements.map((p) => [p.id, p]));
  const teamsById = new Map(bootstrap.teams.map((t) => [t.id, t.short_name]));
  const events = bootstrap.events || [];

  // Team strength + names metadata
  const teamStrength = {};
  bootstrap.teams.forEach((t) => {
    teamStrength[t.short_name] = {
      name: t.name,
      shortName: t.short_name,
      attackHome: t.strength_attack_home,
      attackAway: t.strength_attack_away,
      defenceHome: t.strength_defence_home,
      defenceAway: t.strength_defence_away,
      overallHome: t.strength_overall_home,
      overallAway: t.strength_overall_away,
    };
  });
  await db
    .doc("teamsMeta/strength")
    .set({ teams: teamStrength, updatedAt: admin.firestore.FieldValue.serverTimestamp() });

  // Team of the Season so far (1-4-4-2)
  const seasonPos = { 1: [], 2: [], 3: [], 4: [] };
  bootstrap.elements.forEach((p) => {
    if (p.total_points > 0) {
      seasonPos[p.element_type]?.push({
        id: p.id,
        position: p.element_type,
        pts: p.total_points,
        n: p.web_name,
        team: teamsById.get(p.team) || "?",
      });
    }
  });
  const seasonXI = [
    ...seasonPos[1].sort((a, b) => b.pts - a.pts).slice(0, 1),
    ...seasonPos[2].sort((a, b) => b.pts - a.pts).slice(0, 4),
    ...seasonPos[3].sort((a, b) => b.pts - a.pts).slice(0, 4),
    ...seasonPos[4].sort((a, b) => b.pts - a.pts).slice(0, 2),
  ];
  await db.doc("dreamTeam/season").set({
    players: seasonXI,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  const currentEvent = events.find((e) => e.is_current);
  const lastFinished = [...events].reverse().find((e) => e.finished);
  const targetEvent = currentEvent || lastFinished;
  const gw = targetEvent ? targetEvent.id : null;
  const isFinal = targetEvent ? !!(targetEvent.finished && targetEvent.data_checked) : false;

  // Official FPL Dream Team (Team of the Week) + backfill past finished GWs
  if (gw) {
    try {
      const dt = await getJson(`${FPL_BASE}/dream-team/${gw}/`);
      const normalized = normalizeDreamTeam(dt, players);
      if (normalized.length) {
        await db.doc(`dreamTeam/gw${gw}`).set({
          gw,
          players: normalized,
          syncedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        console.log(`Dream Team GW${gw}: ${normalized.length} players synced`);
      }
    } catch (e) {
      console.log(`Dream Team GW${gw} fetch failed: ${e.message}`);
    }
  }
  for (const e of events) {
    if (!e.finished || e.id === gw) continue;
    const existing = await db.doc(`dreamTeam/gw${e.id}`).get();
    // Re-sync if missing OR if old schema stored squad slot > 4 as position
    const needsUpgrade =
      !existing.exists ||
      (existing.data()?.players || []).some((p) => !p.id || (p.position || 0) > 4);
    if (!needsUpgrade) continue;
    try {
      const dt = await getJson(`${FPL_BASE}/dream-team/${e.id}/`);
      const normalized = normalizeDreamTeam(dt, players);
      if (normalized.length) {
        await db.doc(`dreamTeam/gw${e.id}`).set({
          gw: e.id,
          players: normalized,
          syncedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        console.log(`Dream Team GW${e.id} backfilled (${normalized.length} players)`);
      }
    } catch (err) {
      console.log(`Dream Team GW${e.id} backfill failed: ${err.message}`);
    }
  }

  // 1b. Compact player directory
  const playersMeta = {};
  for (const p of bootstrap.elements) {
    playersMeta[p.id] = {
      n: p.web_name,
      pos: POSITION_MAP[p.element_type] || "MID",
      team: teamsById.get(p.team) || "UNK",
      price: p.now_cost,
    };
  }
  await db.doc("playersMeta/current").set({
    players: playersMeta,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // 1c. Live per-player stats + official FPL `explain` breakdown (covers 2026/27 DC pts & DGWs)
  const livePointsByElement = {};
  const liveStatsByElement = {};
  const liveExplainByElement = {};
  if (gw) {
    const live = await getJson(`${FPL_BASE}/event/${gw}/live/`);
    for (const el of live.elements || []) {
      livePointsByElement[el.id] = el.stats.total_points;
      liveStatsByElement[el.id] = {
        pts: el.stats.total_points,
        minutes: el.stats.minutes,
        goals: el.stats.goals_scored,
        assists: el.stats.assists,
        cleanSheet: el.stats.clean_sheets,
        goalsConceded: el.stats.goals_conceded,
        ownGoals: el.stats.own_goals,
        penSaved: el.stats.penalties_saved,
        penMissed: el.stats.penalties_missed,
        yellowCards: el.stats.yellow_cards,
        redCards: el.stats.red_cards,
        saves: el.stats.saves,
        bonus: el.stats.bonus,
        defensiveContribution: el.stats.defensive_contribution ?? 0,
      };
      if (Array.isArray(el.explain) && el.explain.length > 0) {
        liveExplainByElement[el.id] = el.explain.map((ex) => ({
          fixture: ex.fixture,
          stats: (ex.stats || []).map((st) => ({
            id: st.identifier,
            v: st.value,
            pts: st.points,
          })),
        }));
      }
    }
    await db.doc(`gwPlayerPoints/gw${gw}`).set({
      gw,
      points: livePointsByElement,
      stats: liveStatsByElement,
      explain: liveExplainByElement,
      syncedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  // 1d. Next deadline
  const nextEvent = events.find((e) => e.is_next) || events.find((e) => !e.finished);
  const nextDeadline = nextEvent ? nextEvent.deadline_time : null;

  // 1e. Sync fixtures for gw, nextEvent, and gw-1 (preferring already-fetched allSeasonFixtures)
  const fixturesByGwCache = {};
  async function syncFixturesForGw(targetGw) {
    if (!targetGw) return [];
    let raw = allSeasonFixtures.filter((f) => f.event === targetGw);
    if (raw.length === 0) {
      raw = await getJson(`${FPL_BASE}/fixtures/?event=${targetGw}`).catch((err) => {
        console.log(`⚠️  Fixtures fetch failed for GW${targetGw}: ${err.message}`);
        return null;
      });
      if (raw === null) return [];
    }
    const compact = raw.map((f) => ({
      id: f.id,
      home: teamsById.get(f.team_h) || "UNK",
      away: teamsById.get(f.team_a) || "UNK",
      kickoff: f.kickoff_time || null,
      finished: !!f.finished_provisional,
      official: !!f.finished,
      homeScore: f.team_h_score,
      awayScore: f.team_a_score,
      stats: (f.stats || []).reduce((acc, s) => {
        acc[s.identifier] = { home: s.h, away: s.a };
        return acc;
      }, {}),
    }));
    fixturesByGwCache[targetGw] = compact;
    await db.doc(`gameweekFixtures/gw${targetGw}`).set({
      gw: targetGw,
      fixtures: compact,
      syncedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    const finishedCount = compact.filter((f) => f.finished).length;
    console.log(`Fixtures GW${targetGw}: ${compact.length} matches, ${finishedCount} finished`);
    return compact;
  }

  const currentGwFixtures = await syncFixturesForGw(gw);
  const nextGwFixtures =
    nextEvent && nextEvent.id !== gw ? await syncFixturesForGw(nextEvent.id) : [];
  if (gw && gw > 1) await syncFixturesForGw(gw - 1);

  // Track whether all scheduled (non-postponed) matches in current GW have finished,
  // and per-club finished status for live auto-sub simulation.
  const scheduledCurrentFixtures = currentGwFixtures.filter((f) => f.kickoff !== null);
  const allMatchesFinished =
    scheduledCurrentFixtures.length > 0 && scheduledCurrentFixtures.every((f) => f.finished);

  const clubFinishedInGw = new Map();
  bootstrap.teams.forEach((t) => {
    const code = t.short_name;
    const clubGames = scheduledCurrentFixtures.filter((f) => f.home === code || f.away === code);
    // Blank GW or all club's scheduled matches finished_provisional -> true
    clubFinishedInGw.set(code, clubGames.length === 0 || clubGames.every((f) => f.finished));
  });

  // Build real-world club context (last 5 PL results, H/A goals, clean sheets, injuries, hot players)
  const clubContext = buildClubContext(allSeasonFixtures, bootstrap, teamsById);

  // 2. Classic league standings (paginated so >50 managers works seamlessly)
  let leagueName = "Office FPL";
  const managers = [];
  for (let page = 1; page <= 20; page++) {
    const standings = await getJson(
      `${FPL_BASE}/leagues-classic/${LEAGUE_ID}/standings/?page_standings=${page}`
    );
    if (page === 1) leagueName = standings.league.name;
    managers.push(...(standings.standings.results || []));
    if (!standings.standings.has_next) break;
  }
  console.log(`League: ${leagueName}, ${managers.length} managers`);

  // 3. Per-manager fetch in polite batches of 5 with per-entry try/catch
  let partialSync = false;
  const managerRawRecords = [];
  const gwSquadsRollup = {};
  const gwTransfersRollup = {};
  const nextGwTransfersRollup = {};
  const managerHistoryMap = {};
  const gwSquadFullByEntry = {};
  const ownershipCount = {};

  const BATCH_SIZE = 5;
  for (let i = 0; i < managers.length; i += BATCH_SIZE) {
    const batch = managers.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (m) => {
        const entryId = m.entry;
        try {
          const [history, picks, transfersRaw] = await Promise.all([
            getJson(`${FPL_BASE}/entry/${entryId}/history/`),
            gw
              ? getJson(`${FPL_BASE}/entry/${entryId}/event/${gw}/picks/`).catch(() => null)
              : Promise.resolve(null),
            gw || nextEvent
              ? getJson(`${FPL_BASE}/entry/${entryId}/transfers/`).catch(() => [])
              : Promise.resolve([]),
          ]);
          return { m, history, picks, transfersRaw, ok: true };
        } catch (err) {
          console.log(`⚠️  Entry ${entryId} (${m.entry_name}) fetch failed: ${err.message}`);
          partialSync = true;
          return { m, ok: false };
        }
      })
    );
    managerRawRecords.push(...batchResults.filter((x) => x.ok));
    if (i + BATCH_SIZE < managers.length) await sleep(200);
  }

  // First pass: build histories & squads for every successfully fetched manager
  const pendingManagerWrites = [];
  for (const rec of managerRawRecords) {
    const { m, history, picks, transfersRaw } = rec;
    const entryId = m.entry;

    const rawThisGwTransfers = (transfersRaw || []).filter((t) => t.event === gw);
    const collapsedThisGw = collapseChainTransfers(rawThisGwTransfers);
    const rawNextGwTransfers = nextEvent
      ? (transfersRaw || []).filter((t) => t.event === nextEvent.id)
      : [];
    const collapsedNextGw = collapseChainTransfers(rawNextGwTransfers);

    const activeChipThisGw = picks?.active_chip || null;

    if (collapsedNextGw.length > 0) {
      nextGwTransfersRollup[entryId] = {
        teamName: m.entry_name,
        transfersIn: collapsedNextGw.map((t) => t.element_in),
        transfersOut: collapsedNextGw.map((t) => t.element_out),
      };
    }

    const confirmedHistory = (history.current || [])
      .filter((h) => h.event !== gw)
      .map((h) => ({
        gw: h.event,
        points: h.points,
        netPoints: h.points - (h.event_transfers_cost || 0),
        totalPoints: h.total_points,
        rank: h.rank,
        overallRank: h.overall_rank,
        benchPoints: h.points_on_bench,
        transfers: h.event_transfers,
        transferCost: h.event_transfers_cost || 0,
        value: h.value,
        bank: h.bank,
      }));

    // Build live or official squad snapshot
    let squadSnap = null;
    if (gw && picks?.picks) {
      squadSnap = buildSquadSnapshot(
        picks,
        livePointsByElement,
        liveStatsByElement,
        players,
        teamsById,
        clubFinishedInGw,
        isFinal
      );
    }

    const prevGwTotal =
      gw && gw > 1
        ? confirmedHistory.filter((h) => h.gw < gw).sort((a, b) => b.gw - a.gw)[0]?.totalPoints || 0
        : 0;

    let currentGwEntry = null;
    if (gw) {
      const officialHistGw = (history.current || []).find((h) => h.event === gw);
      const eh = picks?.entry_history || officialHistGw || null;
      const transferCost = eh?.event_transfers_cost ?? 0;
      const transfers = eh?.event_transfers ?? collapsedThisGw.length;

      if (isFinal && eh) {
        const gross = eh.points;
        const net = gross - transferCost;
        currentGwEntry = {
          gw,
          points: gross,
          netPoints: net,
          totalPoints: eh.total_points ?? m.total,
          rank: eh.rank ?? null,
          overallRank: eh.overall_rank ?? null,
          benchPoints: eh.points_on_bench ?? 0,
          transfers,
          transferCost,
          value: eh.value ?? null,
          bank: eh.bank ?? null,
        };
      } else if (squadSnap) {
        const gross = squadSnap.liveGrossPoints;
        const net = gross - transferCost;
        const liveTotal = prevGwTotal + net;
        currentGwEntry = {
          gw,
          points: gross,
          netPoints: net,
          totalPoints: liveTotal,
          rank: eh?.rank ?? null,
          overallRank: eh?.overall_rank ?? null,
          benchPoints: squadSnap.liveBenchPoints,
          transfers,
          transferCost,
          value: eh?.value ?? null,
          bank: eh?.bank ?? null,
        };
      } else if (eh) {
        const gross = eh.points;
        const net = gross - transferCost;
        currentGwEntry = {
          gw,
          points: gross,
          netPoints: net,
          totalPoints: eh.total_points ?? prevGwTotal + net,
          rank: eh.rank ?? null,
          overallRank: eh.overall_rank ?? null,
          benchPoints: eh.points_on_bench ?? 0,
          transfers,
          transferCost,
          value: eh.value ?? null,
          bank: eh.bank ?? null,
        };
      }
    }

    const fullHistory = (
      currentGwEntry ? [...confirmedHistory, currentGwEntry] : confirmedHistory
    ).sort((a, b) => a.gw - b.gw);

    // Collect full-season chip list directly from FPL history.chips (catches GW1 chips!)
    const rawChips = (history.chips || []).map((c) => ({ chip: c.name, gw: c.event }));
    if (gw && activeChipThisGw && !rawChips.some((c) => c.gw === gw)) {
      rawChips.push({ chip: activeChipThisGw, gw });
    }

    managerHistoryMap[entryId] = {
      entryId,
      entry_name: m.entry_name,
      player_name: m.player_name,
      currentRank: m.rank,
      fullHistory,
      rawChips,
    };

    const transfersIn = collapsedThisGw.map((t) => ({
      element: t.element_in,
      cost: t.element_in_cost,
    }));
    const transfersOut = collapsedThisGw.map((t) => ({
      element: t.element_out,
      cost: t.element_out_cost,
    }));

    if (gw && squadSnap) {
      gwSquadsRollup[entryId] = {
        teamName: m.entry_name,
        captain: squadSnap.captain,
        chip: squadSnap.chip,
        starting: squadSnap.starting.map((p) => p.element),
        bench: squadSnap.bench.map((p) => p.element),
      };
      gwSquadFullByEntry[entryId] = {
        teamName: m.entry_name,
        starting: squadSnap.starting,
        bench: squadSnap.bench,
        captain: squadSnap.captain,
        chip: squadSnap.chip,
        transfersIn,
        transfersOut,
      };
      if (collapsedThisGw.length > 0 || activeChipThisGw === "wildcard" || activeChipThisGw === "freehit") {
        gwTransfersRollup[entryId] = {
          teamName: m.entry_name,
          chip: activeChipThisGw,
          transfersIn: transfersIn.map((t) => t.element),
          transfersOut: transfersOut.map((t) => t.element),
        };
      }
    }

    pendingManagerWrites.push({
      m,
      entryId,
      squadSnap,
      transfersIn,
      transfersOut,
    });
  }

  // 3b. Compute TRUE mini-league rank (`leagueRank`) & league average net score per GW (0 extra calls)
  const gwLeagueAvgNet = {};
  if (gw) {
    for (let g = 1; g <= gw; g++) {
      const participants = Object.values(managerHistoryMap)
        .map((mgr) => ({ mgr, h: mgr.fullHistory.find((x) => x.gw === g) }))
        .filter((x) => x.h);
      if (participants.length === 0) continue;

      participants.sort((a, b) => {
        if (b.h.totalPoints !== a.h.totalPoints) return b.h.totalPoints - a.h.totalPoints;
        if (g === gw && a.mgr.currentRank !== b.mgr.currentRank) {
          return a.mgr.currentRank - b.mgr.currentRank;
        }
        return (b.h.netPoints ?? b.h.points) - (a.h.netPoints ?? a.h.points);
      });

      participants.forEach((x, idx) => {
        x.h.leagueRank = idx + 1;
      });
      gwLeagueAvgNet[g] =
        participants.reduce((s, x) => s + (x.h.netPoints ?? x.h.points), 0) / participants.length;
    }
  }

  // Write enriched managers docs + gwSquads docs
  const gwResults = [];
  for (const item of pendingManagerWrites) {
    const { m, entryId, squadSnap, transfersIn, transfersOut } = item;
    const mgrData = managerHistoryMap[entryId];
    const fullHistory = mgrData.fullHistory;
    const thisGw = fullHistory.find((h) => h.gw === gw) || null;

    // Enrich chipsPlayed with half (1 or 2), score, league avg, vsAvg, paidOff
    const chipsPlayed = mgrData.rawChips
      .map((c) => {
        const h = fullHistory.find((x) => x.gw === c.gw);
        const avg = gwLeagueAvgNet[c.gw] ?? 0;
        const net = h ? (h.netPoints ?? h.points) : null;
        const vsAvg = net !== null ? Math.round((net - avg) * 10) / 10 : null;
        return {
          chip: c.chip,
          gw: c.gw,
          half: c.gw <= 19 ? 1 : 2,
          points: h?.points ?? null,
          netPoints: net,
          leagueAvg: Math.round(avg * 10) / 10,
          vsAvg,
          paidOff: vsAvg !== null ? vsAvg > 0 : null,
        };
      })
      .sort((a, b) => a.gw - b.gw);

    const liveRank = thisGw?.leagueRank ?? m.rank;
    await db.doc(`managers/${entryId}`).set(
      {
        entryId,
        managerName: m.player_name,
        teamName: m.entry_name,
        currentRank: isFinal ? m.rank : liveRank,
        officialRank: m.rank,
        totalPoints: thisGw ? thisGw.totalPoints : m.total,
        lastGwPoints: thisGw?.points ?? null,
        lastGwNetPoints: thisGw?.netPoints ?? null,
        chipsPlayed,
        history: fullHistory,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    if (gw && squadSnap) {
      await db.doc(`managers/${entryId}/gwSquads/gw${gw}`).set(
        {
          gw,
          captain: squadSnap.captain,
          viceCaptain: squadSnap.viceCaptain,
          chip: squadSnap.chip,
          starting: squadSnap.starting,
          bench: squadSnap.bench,
          transfersIn,
          transfersOut,
          isFinal,
        },
        { merge: true }
      );
    }

    if (thisGw) {
      const capId = squadSnap?.captain || null;
      gwResults.push({
        entryId,
        managerName: m.player_name,
        teamName: m.entry_name,
        gwPoints: thisGw.points,
        gwNetPoints: thisGw.netPoints,
        benchPoints: thisGw.benchPoints ?? 0,
        transfers: thisGw.transfers ?? 0,
        transferCost: thisGw.transferCost ?? 0,
        captainName: capId ? players.get(capId)?.web_name || null : null,
        chip: squadSnap?.chip || null,
      });
    }
  }

  // 3b-2. Self-heal past unfinalized squad snapshots (max 1 past GW per tick, using merge:true!)
  let newlyFinalizedPastGw = null;
  const unfinalizedCandidates = events
    .filter((e) => e.id !== gw && e.finished && e.data_checked)
    .sort((a, b) => a.id - b.id);

  for (const e of unfinalizedCandidates) {
    const finalMarkerRef = db.doc(`gwSquadsFinal/gw${e.id}`);
    const finalMarker = await finalMarkerRef.get();
    if (finalMarker.exists) continue;
    console.log(`GW${e.id} is final — finalizing stored squad snapshots...`);
    let finalLive = null;
    try {
      const liveFinal = await getJson(`${FPL_BASE}/event/${e.id}/live/`);
      finalLive = {};
      (liveFinal.elements || []).forEach((el) => {
        finalLive[el.id] = el.stats.total_points;
      });
    } catch (err) {
      console.log(`GW${e.id} finalize live fetch failed: ${err.message}`);
      break;
    }
    let okCount = 0;
    for (const fm of managers) {
      const fEntryId = fm.entry;
      try {
        const fPicks = await getJson(`${FPL_BASE}/entry/${fEntryId}/event/${e.id}/picks/`);
        if (!fPicks?.picks) continue;
        const withFinalPoints = (p) => ({
          element: p.element,
          pts: finalLive[p.element] ?? 0,
          multiplier: p.multiplier ?? 1,
          isCaptain: (p.multiplier ?? 1) >= 2,
        });
        await db.doc(`managers/${fEntryId}/gwSquads/gw${e.id}`).set(
          {
            gw: e.id,
            captain:
              fPicks.picks.find((p) => (p.multiplier ?? 1) >= 2)?.element ||
              fPicks.picks.find((p) => p.is_captain)?.element ||
              null,
            viceCaptain: fPicks.picks.find((p) => p.is_vice_captain)?.element || null,
            chip: fPicks.active_chip || null,
            starting: fPicks.picks.filter((p) => p.position <= 11).map(withFinalPoints),
            bench: fPicks.picks.filter((p) => p.position > 11).map(withFinalPoints),
            isFinal: true,
          },
          { merge: true }
        );
        okCount++;
      } catch (err) {
        console.log(`GW${e.id} finalize entry ${fEntryId} failed: ${err.message}`);
      }
    }
    if (okCount === managers.length) {
      await finalMarkerRef.set({
        gw: e.id,
        finalizedAt: admin.firestore.FieldValue.serverTimestamp(),
        managerCount: okCount,
      });
      newlyFinalizedPastGw = e.id;
      console.log(`GW${e.id} squad snapshots finalized for all ${okCount} managers.`);
    }
    break;
  }

  // 3c. Write league-wide rollups + Ghost Teams (kept quietly to feed Bingo & Giant Slayer)
  if (gw && Object.keys(gwSquadsRollup).length > 0) {
    await db.doc(`gameweekSquads/gw${gw}`).set({
      gw,
      entries: gwSquadsRollup,
      syncedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    const captainCount = {};
    Object.values(gwSquadsRollup).forEach((entry) => {
      entry.starting.forEach((id) => {
        ownershipCount[id] = (ownershipCount[id] || 0) + 1;
      });
      if (entry.captain) captainCount[entry.captain] = (captainCount[entry.captain] || 0) + 1;
    });

    const byPosition = { 1: [], 2: [], 3: [], 4: [] };
    Object.keys(ownershipCount).forEach((idStr) => {
      const id = parseInt(idStr, 10);
      const p = players.get(id);
      if (p) byPosition[p.element_type].push({ id, count: ownershipCount[id] });
    });
    const pickXI = (sortDir) => {
      const sorted = (arr) => [...arr].sort((a, b) => sortDir * (b.count - a.count));
      return [
        ...sorted(byPosition[1]).slice(0, 1),
        ...sorted(byPosition[2]).slice(0, 4),
        ...sorted(byPosition[3]).slice(0, 4),
        ...sorted(byPosition[4]).slice(0, 2),
      ].map((x) => x.id);
    };
    const templateXI = pickXI(1);
    const differentialXI = pickXI(-1);
    const scoreXI = (xi, captainId) =>
      xi.reduce((sum, id) => sum + (livePointsByElement[id] || 0) * (id === captainId ? 2 : 1), 0);

    const mostOwned = Object.entries(ownershipCount).sort((a, b) => b[1] - a[1])[0];
    const mostCaptained = Object.entries(captainCount).sort((a, b) => b[1] - a[1])[0];
    const leastOwned = Object.entries(ownershipCount).sort((a, b) => a[1] - b[1])[0];
    const algorithmCaptain = mostOwned ? parseInt(mostOwned[0], 10) : null;
    const robotCaptain = mostCaptained ? parseInt(mostCaptained[0], 10) : algorithmCaptain;
    const madmanCaptain = leastOwned ? parseInt(leastOwned[0], 10) : null;

    await db.doc(`ghostTeams/gw${gw}`).set({
      gw,
      algorithm: {
        starting: templateXI,
        captain: algorithmCaptain,
        points: scoreXI(templateXI, algorithmCaptain),
      },
      robot: {
        starting: templateXI,
        captain: robotCaptain,
        points: scoreXI(templateXI, robotCaptain),
      },
      madman: {
        starting: differentialXI,
        captain: madmanCaptain,
        points: scoreXI(differentialXI, madmanCaptain),
      },
      syncedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  if (gw && Object.keys(gwTransfersRollup).length > 0) {
    await db.doc(`gameweekTransfers/gw${gw}`).set({
      gw,
      entries: gwTransfersRollup,
      syncedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
  if (nextEvent && Object.keys(nextGwTransfersRollup).length > 0) {
    await db.doc(`gameweekTransfers/gw${nextEvent.id}`).set({
      gw: nextEvent.id,
      entries: nextGwTransfersRollup,
      syncedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  // Read manual AI regeneration trigger early so Fixture Weather can use it even pre-GW1
  const manualTriggerRef = db.doc("adminConfig/manualContentTrigger");
  const manualTriggerSnap = await manualTriggerRef.get();
  const manualTrigger = manualTriggerSnap.exists ? manualTriggerSnap.data() : {};
  const forceAutopsy = !!manualTrigger.regenerateAutopsy;
  const forceFplCourt = !!manualTrigger.regenerateFplCourt;
  const forcePressConf = !!manualTrigger.regeneratePressConference;
  const forceMicroBanter = !!manualTrigger.regenerateMicroBanter;
  const forceFixtureWeather = !!manualTrigger.regenerateFixtureWeather;

  // Generate AI Fixture Weather for upcoming GW (and current GW if matches remain)
  let fixtureWeatherDone = false;
  const weatherTargetGw =
    nextEvent && (!gw || allMatchesFinished) ? nextEvent.id : gw || nextEvent?.id || null;
  if (weatherTargetGw) {
    const targetFixtures =
      weatherTargetGw === gw
        ? currentGwFixtures
        : weatherTargetGw === nextEvent?.id
        ? nextGwFixtures
        : fixturesByGwCache[weatherTargetGw] || [];
    fixtureWeatherDone = await generateFixtureInsightsIfNeeded(
      weatherTargetGw,
      targetFixtures,
      clubContext,
      teamStrength,
      forceFixtureWeather
    );
  }
  // Also pre-generate for nextEvent if current GW is still running
  if (nextEvent && nextEvent.id !== weatherTargetGw && nextGwFixtures.length > 0) {
    await generateFixtureInsightsIfNeeded(
      nextEvent.id,
      nextGwFixtures,
      clubContext,
      teamStrength,
      forceFixtureWeather
    );
  }

  if (!gw || gwResults.length === 0) {
    await commitLeagueMeta({
      leagueName,
      gw,
      isFinal,
      allMatchesFinished,
      partialSync,
      nextDeadline,
      nextGw: nextEvent ? nextEvent.id : null,
      managerCount: managers.length,
    });
    console.log(`Synced ${managers.length} managers. No active gameweek yet.`);
    return;
  }

  // 4. Gameweek stats — Net GW points is the primary league rule (with ties preserved!)
  const byNet = [...gwResults].sort((a, b) => b.gwNetPoints - a.gwNetPoints);
  const topNetScore = byNet[0].gwNetPoints;
  const gwWinnersNet = byNet.filter((r) => r.gwNetPoints === topNetScore);
  const gwWinner = gwWinnersNet[0];
  const gwLoser = byNet[byNet.length - 1];

  const byGross = [...gwResults].sort((a, b) => b.gwPoints - a.gwPoints);
  const topGrossScore = byGross[0].gwPoints;
  const gwWinnersGross = byGross.filter((r) => r.gwPoints === topGrossScore);

  const biggestBench = [...gwResults].sort((a, b) => b.benchPoints - a.benchPoints)[0];
  const mostHits = [...gwResults].sort((a, b) => b.transferCost - a.transferCost)[0];

  const captainCounts = {};
  for (const r of gwResults) {
    if (!r.captainName) continue;
    captainCounts[r.captainName] = (captainCounts[r.captainName] || 0) + 1;
  }
  const mostCaptained = Object.entries(captainCounts).sort((a, b) => b[1] - a[1])[0];

  const avgNetPoints = gwResults.reduce((sum, r) => sum + r.gwNetPoints, 0) / gwResults.length;
  const avgGrossPoints = gwResults.reduce((sum, r) => sum + r.gwPoints, 0) / gwResults.length;

  await db.doc(`gameweeks/gw${gw}`).set({
    gw,
    isFinal,
    allMatchesFinished,
    winner: gwWinner
      ? {
          entryId: gwWinner.entryId,
          managerName: gwWinner.managerName,
          teamName: gwWinner.teamName,
          points: gwWinner.gwNetPoints,
          grossPoints: gwWinner.gwPoints,
        }
      : null,
    winners: gwWinnersNet.map((w) => ({
      entryId: w.entryId,
      managerName: w.managerName,
      teamName: w.teamName,
      points: w.gwNetPoints,
      grossPoints: w.gwPoints,
    })),
    loser: gwLoser
      ? {
          entryId: gwLoser.entryId,
          managerName: gwLoser.managerName,
          teamName: gwLoser.teamName,
          points: gwLoser.gwNetPoints,
          grossPoints: gwLoser.gwPoints,
        }
      : null,
    biggestBench: biggestBench
      ? {
          entryId: biggestBench.entryId,
          managerName: biggestBench.managerName,
          teamName: biggestBench.teamName,
          benchPoints: biggestBench.benchPoints,
        }
      : null,
    mostHits:
      mostHits && mostHits.transferCost > 0
        ? {
            entryId: mostHits.entryId,
            managerName: mostHits.managerName,
            teamName: mostHits.teamName,
            transferCost: mostHits.transferCost,
          }
        : null,
    mostCaptained: mostCaptained ? { player: mostCaptained[0], count: mostCaptained[1] } : null,
    averagePoints: Math.round(avgNetPoints * 10) / 10,
    grossAveragePoints: Math.round(avgGrossPoints * 10) / 10,
    syncedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Real-money prize log — strictly gated on official isFinal AND complete sync!
  if (gwWinnersNet.length > 0 && isFinal && !partialSync) {
    await db.doc(`mwWinners/gw${gw}`).set({
      gw,
      points: topNetScore,
      entryId: gwWinner.entryId,
      managerName: gwWinner.managerName,
      teamName: gwWinner.teamName,
      winners: gwWinnersNet.map((w) => ({
        entryId: w.entryId,
        managerName: w.managerName,
        teamName: w.teamName,
        netPoints: w.gwNetPoints,
        grossPoints: w.gwPoints,
      })),
      grossWinners: gwWinnersGross.map((w) => ({
        entryId: w.entryId,
        managerName: w.managerName,
        teamName: w.teamName,
        netPoints: w.gwNetPoints,
        grossPoints: w.gwPoints,
      })),
      confirmedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  // 5. GW Bingo (43-square rotating pool)
  await computeGwBingo(
    gw,
    gwResults,
    gwSquadsRollup,
    gwSquadFullByEntry,
    managerHistoryMap,
    livePointsByElement,
    liveStatsByElement,
    ownershipCount,
    players,
    avgNetPoints
  );

  // 6. Decision accumulators (all guarded by isFinal + !partialSync + processedGws)
  const canLockAcc = isFinal && !partialSync;
  await computeLostPoints(gwResults, gwSquadsRollup, livePointsByElement, players, gw, canLockAcc);
  await computeActualVsPerfect(gwResults, gwSquadFullByEntry, livePointsByElement, players, gw, canLockAcc);
  await computeTransferROI(gwSquadFullByEntry, livePointsByElement, gw, canLockAcc, players);
  await computeChipPerformance(gwSquadFullByEntry, gwResults, avgNetPoints, gw, canLockAcc);
  await computeOwnershipHistory(gwSquadFullByEntry, ownershipCount, managers.length, gw);
  await computeLuckIndex(gwSquadFullByEntry, gwResults, players, gw, canLockAcc);

  const deepStats = await loadDeepStats(Object.keys(managerHistoryMap));
  const dnaMap = await computeManagerDNA(managerHistoryMap, gw, deepStats);
  const fplIQMap = await computeFplIQ(managerHistoryMap, gw, deepStats);
  const gotAwayMap = await computeGotAway(
    managerHistoryMap,
    gwTransfersRollup,
    gwSquadFullByEntry,
    livePointsByElement,
    playersMeta,
    gw,
    canLockAcc
  );
  await computeDeathPlayer(gwSquadsRollup, managerHistoryMap, livePointsByElement, gw);
  const achievementsMap = await computeAchievements(
    gwResults,
    gwSquadsRollup,
    livePointsByElement,
    managerHistoryMap,
    gw,
    canLockAcc
  );
  await computeRecordBook(gwResults, gw, canLockAcc);
  const evolutionMap = await computeManagerEvolutionSnapshot(managerHistoryMap, dnaMap, gw, canLockAcc);
  await computeTransferHallOfShame(gwTransfersRollup, livePointsByElement, gw, canLockAcc);

  // 7. Build single `leagueAnalytics/rollups` doc (powers Insights, My Season, What-If & Captaincy in 1 read!)
  await updateLeagueAnalyticsRollup({
    gw,
    isFinal: canLockAcc,
    newlyFinalizedPastGw,
    managerHistoryMap,
    gwSquadFullByEntry,
    players,
    dnaMap,
    fplIQMap,
    deepStats,
    achievementsMap,
    gotAwayMap,
    evolutionMap,
  });

  // 8. AI Content Generation (Autopsy, FPL Court, Press Conference, Micro Banter)
  const gwSafelyDone = checkGwSafelyDoneForAI(currentGwFixtures, eventStatus);
  let autopsyDone = false;
  let fplCourtDone = false;
  let pressConfDone = false;
  let microBanterDone = false;

  if (isFinal || gwSafelyDone || forceAutopsy) {
    autopsyDone = await generateAutopsyIfNeeded(
      gw,
      {
        gwWinnersNet,
        gwLoser,
        biggestBench,
        mostHits,
        mostCaptained,
        avgNetPoints,
      },
      forceAutopsy
    );
  } else {
    console.log(`Autopsy GW${gw}: waiting for matches + bonus to settle`);
  }

  fplCourtDone = await generateFplCourtIfNeeded(
    gw,
    currentGwFixtures,
    gwResults,
    gwSquadsRollup,
    livePointsByElement,
    avgNetPoints,
    playersMeta,
    forceFplCourt
  );
  pressConfDone = await generatePressConferenceIfNeeded(
    gw,
    currentGwFixtures,
    gwResults,
    avgNetPoints,
    forcePressConf
  );
  microBanterDone = await generateMicroBanterIfNeeded(
    gw,
    currentGwFixtures,
    gwResults,
    gwSquadsRollup,
    livePointsByElement,
    forceMicroBanter
  );

  const consumed = {};
  if (forceAutopsy && autopsyDone) consumed.regenerateAutopsy = false;
  if (forceFplCourt && fplCourtDone) consumed.regenerateFplCourt = false;
  if (forcePressConf && pressConfDone) consumed.regeneratePressConference = false;
  if (forceMicroBanter && microBanterDone) consumed.regenerateMicroBanter = false;
  if (forceFixtureWeather && fixtureWeatherDone) consumed.regenerateFixtureWeather = false;
  if (Object.keys(consumed).length > 0) {
    await manualTriggerRef.set(
      { ...consumed, lastConsumedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
    console.log(`Manual triggers consumed: ${Object.keys(consumed).join(", ")}`);
  }

  // 9. ATOMIC COMMIT — write leagueMeta/info LAST so clients only refresh once every collection is ready
  await commitLeagueMeta({
    leagueName,
    gw,
    isFinal,
    allMatchesFinished,
    partialSync,
    nextDeadline,
    nextGw: nextEvent ? nextEvent.id : null,
    managerCount: managers.length,
  });

  console.log(
    `Synced GW${gw} (${isFinal ? "FINAL" : allMatchesFinished ? "FINALIZING" : "LIVE"}). Top net: ${gwWinner?.teamName} (${gwWinner?.gwNetPoints} pts)`
  );
}

async function commitLeagueMeta({
  leagueName,
  gw,
  isFinal,
  allMatchesFinished,
  partialSync,
  nextDeadline,
  nextGw,
  managerCount,
}) {
  await db.doc("leagueMeta/info").set({
    leagueId: LEAGUE_ID,
    leagueName,
    lastSyncedGw: gw,
    isFinal,
    allMatchesFinished,
    partialSync,
    nextDeadline,
    nextGw,
    managerCount,
    syncVersion: 2,
    lastSyncedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

// ---------- Club Form, Goals & Injury Context for AI Fixture Weather ----------
function buildClubContext(allFixtures, bootstrap, teamsById) {
  const ctx = {};
  bootstrap.teams.forEach((t) => {
    ctx[t.short_name] = {
      code: t.short_name,
      name: t.name,
      matches: [],
      homeGf: 0,
      homeGa: 0,
      homeP: 0,
      awayGf: 0,
      awayGa: 0,
      awayP: 0,
      cleanSheets: 0,
      absentees: [],
      hotPlayers: [],
    };
  });

  const finished = (allFixtures || [])
    .filter((f) => f.finished_provisional && f.team_h_score != null && f.team_a_score != null)
    .sort((a, b) => new Date(a.kickoff_time || 0) - new Date(b.kickoff_time || 0));

  for (const f of finished) {
    const h = teamsById.get(f.team_h);
    const a = teamsById.get(f.team_a);
    if (!ctx[h] || !ctx[a]) continue;
    const hs = f.team_h_score;
    const as = f.team_a_score;

    ctx[h].homeP++;
    ctx[h].homeGf += hs;
    ctx[h].homeGa += as;
    if (as === 0) ctx[h].cleanSheets++;
    ctx[h].matches.push({ opp: a, venue: "H", gf: hs, ga: as, res: hs > as ? "W" : hs < as ? "L" : "D" });

    ctx[a].awayP++;
    ctx[a].awayGf += as;
    ctx[a].awayGa += hs;
    if (hs === 0) ctx[a].cleanSheets++;
    ctx[a].matches.push({ opp: h, venue: "A", gf: as, ga: hs, res: as > hs ? "W" : as < hs ? "L" : "D" });
  }

  // Injuries / doubts / suspensions & hot in-form players per club
  const byTeam = {};
  bootstrap.elements.forEach((p) => {
    const code = teamsById.get(p.team);
    if (!code || !ctx[code]) return;
    (byTeam[code] = byTeam[code] || []).push(p);
  });

  Object.entries(byTeam).forEach(([code, list]) => {
    const abs = list
      .filter((p) => p.status !== "a" && (parseFloat(p.selected_by_percent) >= 1.5 || p.total_points >= 20))
      .sort((a, b) => parseFloat(b.selected_by_percent) - parseFloat(a.selected_by_percent) || b.total_points - a.total_points)
      .slice(0, 3)
      .map((p) => ({
        name: p.web_name,
        pos: POSITION_MAP[p.element_type] || "MID",
        status: p.status === "d" ? `${p.chance_of_playing_next_round ?? 50}% doubt` : p.status === "s" ? "suspended" : "out",
        news: p.news || "",
      }));
    const hot = list
      .filter((p) => p.status === "a" && parseFloat(p.form) >= 5.5)
      .sort((a, b) => parseFloat(b.form) - parseFloat(a.form))
      .slice(0, 2)
      .map((p) => `${p.web_name} (form ${p.form})`);
    ctx[code].absentees = abs;
    ctx[code].hotPlayers = hot;
  });

  return ctx;
}

// Calibrated relative-percentile stats fallback (never tags every match cold!)
function fallbackFixtureWeather(fixtures, clubContext, teamStrength) {
  const upcoming = fixtures.filter((f) => !f.finished && f.kickoff !== null);
  if (upcoming.length === 0) return {};

  const scored = upcoming.map((f) => {
    const hCtx = clubContext[f.home];
    const aCtx = clubContext[f.away];
    const hStr = teamStrength[f.home] || { overallHome: 1100, attackHome: 1100, defenceHome: 1100 };
    const aStr = teamStrength[f.away] || { overallAway: 1100, attackAway: 1100, defenceAway: 1100 };

    const hGames = Math.max(1, (hCtx?.homeP || 0) + (hCtx?.awayP || 0));
    const aGames = Math.max(1, (aCtx?.homeP || 0) + (aCtx?.awayP || 0));
    const hGpg = hCtx?.homeP >= 2 ? hCtx.homeGf / hCtx.homeP : (hCtx ? (hCtx.homeGf + hCtx.awayGf) / hGames : 1.4);
    const aGpg = aCtx?.awayP >= 2 ? aCtx.awayGf / aCtx.awayP : (aCtx ? (aCtx.homeGf + aCtx.awayGf) / aGames : 1.2);
    const hGapg = hCtx?.homeP >= 2 ? hCtx.homeGa / hCtx.homeP : (hCtx ? (hCtx.homeGa + hCtx.awayGa) / hGames : 1.3);
    const aGapg = aCtx?.awayP >= 2 ? aCtx.awayGa / aCtx.awayP : (aCtx ? (aCtx.homeGa + aCtx.awayGa) / aGames : 1.4);

    // Combine real season goals with FPL attack-vs-defence strength ratio
    const strRatio = (hStr.attackHome / Math.max(aStr.defenceAway, 800)) + (aStr.attackAway / Math.max(hStr.defenceHome, 800));
    const expGoals = ((hGpg + aGapg) / 2 + (aGpg + hGapg) / 2) * 0.65 + (strRatio * 1.35) * 0.35;
    const mismatch = hStr.overallHome - aStr.overallAway;
    return { f, expGoals, mismatch };
  });

  const sortedByGoals = [...scored].sort((a, b) => b.expGoals - a.expGoals);
  const topHotIds = new Set(sortedByGoals.slice(0, Math.min(2, scored.length)).map((x) => x.f.id));
  const topColdIds = new Set(
    sortedByGoals
      .slice(-Math.min(2, scored.length))
      .filter((x) => x.expGoals < 2.55)
      .map((x) => x.f.id)
  );

  const out = {};
  for (const x of scored) {
    const hForm = (clubContext[x.f.home]?.matches || []).slice(-5).map((m) => m.res).join("") || "—";
    const aForm = (clubContext[x.f.away]?.matches || []).slice(-5).map((m) => m.res).join("") || "—";
    let tag = "none";
    let label = "";
    if (x.mismatch < -70) {
      tag = "upset";
      label = "Upset alert";
    } else if (topHotIds.has(x.f.id) || Math.abs(x.mismatch) > 220) {
      tag = "hot";
      label = Math.abs(x.mismatch) > 220 ? "Mismatch / goals" : "Goal fest";
    } else if (topColdIds.has(x.f.id)) {
      tag = "cold";
      label = "Cagey / CS watch";
    }
    const hAbs = (clubContext[x.f.home]?.absentees || []).map((a) => `${a.name} (${a.status})`);
    const aAbs = (clubContext[x.f.away]?.absentees || []).map((a) => `${a.name} (${a.status})`);
    out[x.f.id] = {
      tag,
      label,
      blurb: `${x.f.home} (form ${hForm}) host ${x.f.away} (form ${aForm}) with ~${x.expGoals.toFixed(1)} projected match goals.`,
      homeAbsentees: hAbs,
      awayAbsentees: aAbs,
      homeForm: hForm,
      awayForm: aForm,
      source: "stats",
    };
  }
  return out;
}

async function generateFixtureInsightsIfNeeded(targetGw, fixtures, clubContext, teamStrength, forceRegen = false) {
  const upcoming = (fixtures || []).filter((f) => !f.finished && f.kickoff !== null);
  if (upcoming.length === 0) return false;

  const ref = db.doc(`fixtureInsights/gw${targetGw}`);
  const today = todayNPTServer();
  const existing = await ref.get();
  if (!forceRegen && existing.exists && existing.data()?.generatedDate === today && existing.data()?.source === "ai") {
    return false;
  }

  const fallback = fallbackFixtureWeather(fixtures, clubContext, teamStrength);

  const matchSummaries = upcoming.map((f) => {
    const h = clubContext[f.home];
    const a = clubContext[f.away];
    const hForm = (h?.matches || []).slice(-5).map((m) => `${m.res}(${m.gf}-${m.ga})`).join(" ") || "no data";
    const aForm = (a?.matches || []).slice(-5).map((m) => `${m.res}(${m.gf}-${m.ga})`).join(" ") || "no data";
    const hAbs = (h?.absentees || []).map((x) => `${x.name} ${x.status}`).join(", ") || "none";
    const aAbs = (a?.absentees || []).map((x) => `${x.name} ${x.status}`).join(", ") || "none";
    const hHot = (h?.hotPlayers || []).join(", ") || "none";
    const aHot = (a?.hotPlayers || []).join(", ") || "none";
    return `ID ${f.id}: ${f.home} (H) vs ${f.away} (A)
  ${f.home} last 5: ${hForm} | key doubts/out: ${hAbs} | hot: ${hHot}
  ${f.away} last 5: ${aForm} | key doubts/out: ${aAbs} | hot: ${aHot}`;
  });

  const prompt = `You are a sharp Premier League & Fantasy Premier League analyst previewing Gameweek ${targetGw}.
For each fixture below, classify its FPL weather tag and write a crisp 1-2 sentence FPL preview referencing real momentum, injuries, or attacking/defensive trends from the data given.

Rules for "tag":
- "hot": high-scoring goal fest or heavy attacking mismatch
- "upset": away side or underdog has clear momentum/injury edge over home side
- "cold": genuinely tight, low-scoring clean-sheet battle
- "none": normal/balanced fixture (AT LEAST 35% of fixtures MUST be "none" — only tag true standouts!)

Fixtures:
${matchSummaries.join("\n\n")}

Return ONLY valid JSON:
{
  "fixtures": {
    "<fixtureId>": { "tag": "hot|upset|cold|none", "label": "2-4 word tag label or empty string", "blurb": "1-2 punchy sentences for FPL managers" }
  }
}`;

  const text = await callOpenRouter(prompt, 1100, "fixtureWeather", forceRegen);
  const parsed = parseJsonFromAi(text);

  if (parsed?.fixtures && typeof parsed.fixtures === "object") {
    const merged = {};
    let taggedCount = 0;
    const maxTagged = Math.max(1, Math.floor(upcoming.length * 0.6)); // max 6 of 10 tagged

    for (const f of upcoming) {
      const fb = fallback[f.id] || {};
      const aiItem = parsed.fixtures[String(f.id)] || parsed.fixtures[f.id];
      let tag = ["hot", "upset", "cold", "none"].includes(aiItem?.tag) ? aiItem.tag : fb.tag || "none";
      if (tag !== "none") {
        taggedCount++;
        if (taggedCount > maxTagged) tag = "none";
      }
      const defaultLabels = { hot: "Goal fest", upset: "Upset alert", cold: "Cagey / CS watch", none: "" };
      merged[f.id] = {
        tag,
        label: tag === "none" ? "" : (aiItem?.label || defaultLabels[tag]),
        blurb: (aiItem?.blurb && String(aiItem.blurb).trim()) || fb.blurb || "",
        homeAbsentees: fb.homeAbsentees || [],
        awayAbsentees: fb.awayAbsentees || [],
        homeForm: fb.homeForm || "—",
        awayForm: fb.awayForm || "—",
        source: "ai",
      };
    }

    await ref.set({
      gw: targetGw,
      generatedDate: today,
      source: "ai",
      fixtures: merged,
      generatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`Fixture Insights GW${targetGw} generated via AI (${taggedCount}/${upcoming.length} tagged)`);
    return true;
  }

  // Write/refresh stats fallback if nothing exists yet
  if (!existing.exists) {
    await ref.set({
      gw: targetGw,
      generatedDate: today,
      source: "stats",
      fixtures: fallback,
      generatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`Fixture Insights GW${targetGw} saved using calibrated stats fallback`);
  }
  return false;
}

// ---------- GW Bingo (43-square rotating pool) ----------
async function computeGwBingo(
  gw,
  gwResults,
  gwSquadsRollup,
  gwSquadFullByEntry,
  managerHistoryMap,
  livePointsByElement,
  liveStatsByElement,
  ownershipCount,
  players,
  avgPoints
) {
  const ghostSnap = await db.doc(`ghostTeams/gw${gw}`).get();
  const ghostData = ghostSnap.exists ? ghostSnap.data() : null;

  const prevRankByEntry = {};
  const currentRankByEntry = {};
  Object.values(managerHistoryMap).forEach((m) => {
    const cur = m.fullHistory.find((h) => h.gw === gw);
    const prev = m.fullHistory.find((h) => h.gw === gw - 1);
    if (cur?.leagueRank != null) currentRankByEntry[m.entryId] = cur.leagueRank;
    if (prev?.leagueRank != null) prevRankByEntry[m.entryId] = prev.leagueRank;
  });

  const effectiveCapPointsByEntry = {};
  const capRawPointsByEntry = {};
  gwResults.forEach((r) => {
    const full = gwSquadFullByEntry[r.entryId];
    const capPick = full ? [...full.starting, ...full.bench].find((p) => p.isCaptain) : null;
    effectiveCapPointsByEntry[r.entryId] = capPick ? capPick.pts * capPick.multiplier : 0;
    capRawPointsByEntry[r.entryId] = capPick ? capPick.pts : 0;
  });
  const maxEffectiveCapPoints = Math.max(0, ...Object.values(effectiveCapPointsByEntry));
  const topPlayerScoreThisGw = Math.max(0, ...Object.values(livePointsByElement));

  const captainElementCounts = {};
  Object.values(gwSquadsRollup).forEach((entry) => {
    if (entry.captain) captainElementCounts[entry.captain] = (captainElementCounts[entry.captain] || 0) + 1;
  });
  const mostCaptainedIdEntry = Object.entries(captainElementCounts).sort((a, b) => b[1] - a[1])[0];
  const mostCaptainedElementId = mostCaptainedIdEntry ? parseInt(mostCaptainedIdEntry[0], 10) : null;

  const gwPointsByEntry = {};
  gwResults.forEach((r) => {
    gwPointsByEntry[r.entryId] = r.gwNetPoints;
  });
  const rankSorted = Object.values(managerHistoryMap).sort(
    (a, b) => (currentRankByEntry[a.entryId] || 99) - (currentRankByEntry[b.entryId] || 99)
  );
  const rankIndexByEntry = {};
  rankSorted.forEach((m, i) => {
    rankIndexByEntry[m.entryId] = i;
  });
  const leagueLeaderEntry = rankSorted[0]?.entryId ?? null;
  const scoreFrequency = {};
  gwResults.forEach((r) => {
    scoreFrequency[r.gwNetPoints] = (scoreFrequency[r.gwNetPoints] || 0) + 1;
  });

  const BINGO_SQUARE_POOL = [
    { id: "captain_blank", cat: "captaincy", rarity: "common", check: (r, sq) => sq.starting.includes(r.capElement) && (livePointsByElement[r.capElement] || 0) < 4 },
    { id: "captain_wins", cat: "captaincy", rarity: "rare", check: (r) => maxEffectiveCapPoints > 0 && effectiveCapPointsByEntry[r.entryId] === maxEffectiveCapPoints },
    { id: "differential_captain", cat: "captaincy", rarity: "rare", check: (r) => (ownershipCount[r.capElement] || 0) <= 3 && (livePointsByElement[r.capElement] || 0) >= 8 },
    { id: "template_captain_blank", cat: "captaincy", rarity: "uncommon", check: (r) => mostCaptainedElementId != null && r.capElement === mostCaptainedElementId && (livePointsByElement[r.capElement] || 0) < 4 },
    { id: "captain_top_scorer", cat: "captaincy", rarity: "legendary", check: (r) => topPlayerScoreThisGw > 0 && capRawPointsByEntry[r.entryId] === topPlayerScoreThisGw },
    { id: "hit_scores", cat: "transfers", rarity: "common", check: (r, sq) => r.transferCost > 0 && sq.starting.some((id) => (livePointsByElement[id] || 0) >= 8) },
    { id: "no_transfers", cat: "transfers", rarity: "common", check: (r) => r.transfers === 0 },
    { id: "big_hit", cat: "transfers", rarity: "uncommon", check: (r) => r.transferCost >= 8 },
    { id: "transfer_masterstroke", cat: "transfers", rarity: "rare", check: (r, sq, full) => !!full && full.chip !== "wildcard" && full.chip !== "freehit" && full.transfersIn.some((t, i) => { const outEl = full.transfersOut[i]?.element; return outEl != null && (livePointsByElement[t.element] || 0) - (livePointsByElement[outEl] || 0) >= 10; }) },
    { id: "transfer_flop", cat: "transfers", rarity: "uncommon", check: (r, sq, full) => !!full && full.chip !== "wildcard" && full.chip !== "freehit" && full.transfersIn.some((t, i) => { const outEl = full.transfersOut[i]?.element; return outEl != null && (livePointsByElement[outEl] || 0) - (livePointsByElement[t.element] || 0) >= 6; }) },
    { id: "panic_swap", cat: "transfers", rarity: "common", check: (r) => r.transfers >= 3 },
    { id: "bench_beats", cat: "bench", rarity: "rare", check: (r) => r.benchPoints > r.gwPoints - r.benchPoints },
    { id: "best_on_bench", cat: "bench", rarity: "common", check: (r, sq) => { const bMax = sq.bench.reduce((m, id) => Math.max(m, livePointsByElement[id] || 0), 0); const sMin = sq.starting.reduce((m, id) => Math.min(m, livePointsByElement[id] || 0), 99); return bMax > sMin; } },
    { id: "costly_bench", cat: "bench", rarity: "uncommon", check: (r, sq) => sq.bench.some((id) => (livePointsByElement[id] || 0) >= 12) },
    { id: "bench_fodder", cat: "bench", rarity: "common", check: (r, sq) => sq.bench.length > 0 && sq.bench.every((id) => (livePointsByElement[id] || 0) === 0) },
    { id: "under_avg", cat: "performance", rarity: "common", check: (r) => r.gwNetPoints < avgPoints - 2 },
    { id: "on_avg", cat: "performance", rarity: "uncommon", check: (r) => Math.abs(r.gwNetPoints - avgPoints) <= 1 },
    { id: "under_30", cat: "performance", rarity: "common", check: (r) => r.gwNetPoints < 30 },
    { id: "score_over_70", cat: "performance", rarity: "rare", check: (r) => r.gwNetPoints >= 70 },
    { id: "haul_15", cat: "performance", rarity: "uncommon", check: (r, sq) => sq.starting.some((id) => (livePointsByElement[id] || 0) >= 15) },
    { id: "season_low", cat: "performance", rarity: "rare", check: (r) => { const past = (managerHistoryMap[r.entryId]?.fullHistory || []).filter((h) => h.gw < gw); return past.length > 0 && r.gwNetPoints <= Math.min(...past.map((h) => h.netPoints ?? h.points)); } },
    { id: "season_high", cat: "performance", rarity: "rare", check: (r) => { const past = (managerHistoryMap[r.entryId]?.fullHistory || []).filter((h) => h.gw < gw); return past.length > 0 && r.gwNetPoints >= Math.max(...past.map((h) => h.netPoints ?? h.points)); } },
    { id: "nailed_it", cat: "performance", rarity: "uncommon", check: (r, sq) => sq.starting.length === 11 && sq.starting.every((id) => (liveStatsByElement[id]?.minutes || 0) >= 60) },
    { id: "chip_played", cat: "chips", rarity: "common", check: (r) => !!r.chip },
    { id: "triple_captain", cat: "chips", rarity: "uncommon", check: (r) => r.chip === "3xc" },
    { id: "chip_backfire", cat: "chips", rarity: "rare", check: (r) => !!r.chip && r.gwNetPoints < avgPoints },
    { id: "beat_the_bots", cat: "chaos", rarity: "rare", check: (r) => !!ghostData && r.gwNetPoints > (ghostData.algorithm?.points || 0) && r.gwNetPoints > (ghostData.robot?.points || 0) && r.gwNetPoints > (ghostData.madman?.points || 0) },
    { id: "swept_by_bots", cat: "chaos", rarity: "legendary", check: (r) => !!ghostData && r.gwNetPoints < (ghostData.algorithm?.points || 0) && r.gwNetPoints < (ghostData.robot?.points || 0) && r.gwNetPoints < (ghostData.madman?.points || 0) },
    { id: "climb_5", cat: "chaos", rarity: "rare", check: (r) => { const prev = prevRankByEntry[r.entryId]; const cur = currentRankByEntry[r.entryId]; return prev != null && cur != null && prev - cur >= 5; } },
    { id: "free_fall", cat: "chaos", rarity: "rare", check: (r) => { const prev = prevRankByEntry[r.entryId]; const cur = currentRankByEntry[r.entryId]; return prev != null && cur != null && cur - prev >= 5; } },
    { id: "top_3", cat: "chaos", rarity: "legendary", check: (r) => (currentRankByEntry[r.entryId] || 99) <= 3 },
    { id: "beat_the_leader", cat: "chaos", rarity: "uncommon", check: (r) => leagueLeaderEntry != null && r.entryId !== leagueLeaderEntry && r.gwNetPoints > (gwPointsByEntry[leagueLeaderEntry] ?? -1) },
    { id: "closest_call", cat: "chaos", rarity: "common", check: (r) => { const idx = rankIndexByEntry[r.entryId]; if (idx == null) return false; const neighbours = [rankSorted[idx - 1], rankSorted[idx + 1]].filter(Boolean); return neighbours.some((n) => { const p = gwPointsByEntry[n.entryId]; return p != null && Math.abs(p - r.gwNetPoints) <= 1; }); } },
    { id: "score_twin", cat: "chaos", rarity: "common", check: (r) => (scoreFrequency[r.gwNetPoints] || 0) >= 2 },
    { id: "diff_scores", cat: "chaos", rarity: "uncommon", check: (r, sq) => sq.starting.some((id) => (ownershipCount[id] || 0) <= 2 && (livePointsByElement[id] || 0) >= 10) },
    { id: "hattrick", cat: "milestones", rarity: "rare", check: (r, sq) => sq.starting.some((id) => (liveStatsByElement[id]?.goals || 0) >= 3) },
    { id: "clean_sheet", cat: "milestones", rarity: "common", check: (r, sq) => sq.starting.some((id) => { const p = players.get(id); return p && [1, 2].includes(p.element_type) && (liveStatsByElement[id]?.cleanSheet || 0) > 0; }) },
    { id: "clean_sheet_duo", cat: "milestones", rarity: "uncommon", check: (r, sq) => sq.starting.filter((id) => { const p = players.get(id); return p && [1, 2].includes(p.element_type) && (liveStatsByElement[id]?.cleanSheet || 0) > 0; }).length >= 2 },
    { id: "assist_party", cat: "milestones", rarity: "uncommon", check: (r, sq) => sq.starting.some((id) => (liveStatsByElement[id]?.assists || 0) >= 2) },
    { id: "red_card_ruin", cat: "milestones", rarity: "rare", check: (r, sq) => sq.starting.some((id) => (liveStatsByElement[id]?.redCards || 0) >= 1) },
    { id: "penalty_pain", cat: "milestones", rarity: "uncommon", check: (r, sq) => sq.starting.some((id) => (liveStatsByElement[id]?.penMissed || 0) >= 1) },
    { id: "bonus_magnet", cat: "milestones", rarity: "common", check: (r, sq) => sq.starting.some((id) => (liveStatsByElement[id]?.bonus || 0) >= 3) },
    { id: "own_goal_oops", cat: "milestones", rarity: "legendary", check: (r, sq) => sq.starting.some((id) => (liveStatsByElement[id]?.ownGoals || 0) >= 1) },
  ];

  function seededShuffle(arr, seed) {
    const a = [...arr];
    let s = seed;
    for (let i = a.length - 1; i > 0; i--) {
      s = (s * 1664525 + 1013904223) & 0xffffffff;
      const j = Math.abs(s) % (i + 1);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function pickWeeklyBingoPool(pool, seedBase, size) {
    const RARITY_WEIGHT = { common: 10, uncommon: 6, rare: 3, legendary: 1 };
    let s = seedBase;
    const rand = () => {
      s = (s * 1664525 + 1013904223) & 0xffffffff;
      return Math.abs(s) / 0xffffffff;
    };
    const remaining = pool.map((sq) => ({ sq, w: RARITY_WEIGHT[sq.rarity] || 5 }));
    const picked = [];
    const takeTier = (tier, count) => {
      for (let i = 0; i < count; i++) {
        const idxs = remaining.map((x, idx) => (x.sq.rarity === tier ? idx : -1)).filter((idx) => idx >= 0);
        if (idxs.length === 0) return;
        const pick = idxs[Math.floor(rand() * idxs.length)];
        picked.push(remaining[pick].sq);
        remaining.splice(pick, 1);
      }
    };
    takeTier("legendary", 1);
    takeTier("rare", 2);
    while (picked.length < size && remaining.length > 0) {
      const totalW = remaining.reduce((sum, x) => sum + x.w, 0);
      let roll = rand() * totalW;
      let i = 0;
      while (i < remaining.length - 1 && roll > remaining[i].w) {
        roll -= remaining[i].w;
        i++;
      }
      picked.push(remaining[i].sq);
      remaining.splice(i, 1);
    }
    return picked;
  }

  const weeklyBingoPool = pickWeeklyBingoPool(BINGO_SQUARE_POOL, gw * 104729 + 7, 24);
  const BINGO_LINES = [
    [0, 1, 2, 3, 4], [5, 6, 7, 8, 9], [10, 11, 12, 13, 14], [15, 16, 17, 18, 19], [20, 21, 22, 23, 24],
    [0, 5, 10, 15, 20], [1, 6, 11, 16, 21], [2, 7, 12, 17, 22], [3, 8, 13, 18, 23], [4, 9, 14, 19, 24],
    [0, 6, 12, 18, 24], [4, 8, 12, 16, 20],
  ];

  const bingoWrites = [];
  for (const r of gwResults) {
    const squad = gwSquadsRollup[r.entryId];
    if (!squad) continue;
    const full = gwSquadFullByEntry[r.entryId] || null;
    const augmented = {
      ...r,
      capElement: squad.captain,
      currentRank: currentRankByEntry[r.entryId] || 99,
      prevRank: prevRankByEntry[r.entryId] || null,
    };
    const seed = (r.entryId * 31 + gw * 997) | 0;
    const shuffled = seededShuffle(weeklyBingoPool, seed);
    const card = [...shuffled.slice(0, 12), null, ...shuffled.slice(12, 24)];
    const hits = card.map((sq, i) => {
      if (i === 12) return true;
      if (!sq) return false;
      try {
        return !!sq.check(augmented, squad, full);
      } catch {
        return false;
      }
    });
    const bingoLines = BINGO_LINES.filter((line) => line.every((i) => hits[i])).length;
    bingoWrites.push(
      db.doc(`gwBingo/gw${gw}_${r.entryId}`).set({
        gw,
        entryId: r.entryId,
        teamName: r.teamName,
        card: card.map((sq) => sq?.id || "free"),
        hits,
        bingoCount: bingoLines,
        syncedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
    );
  }
  if (bingoWrites.length > 0) {
    await Promise.all(bingoWrites);
    console.log(`GW Bingo computed for ${bingoWrites.length} managers`);
  }
}

// ---------- Decision Accumulators ----------
async function loadDeepStats(entryIds) {
  async function readAll(collection) {
    const snaps = await Promise.all(entryIds.map((id) => db.doc(`${collection}/${id}`).get()));
    const m = {};
    snaps.forEach((s, i) => {
      if (s.exists) m[entryIds[i]] = s.data();
    });
    return m;
  }
  const [lostPointsMap, actualVsPerfectMap, transferROIMap, chipMap, ownershipMap, luckMap] =
    await Promise.all([
      readAll("lostPoints"),
      readAll("actualVsPerfect"),
      readAll("transferROI"),
      readAll("chipPerformance"),
      readAll("ownershipHistory"),
      readAll("luckIndex"),
    ]);
  return { lostPointsMap, actualVsPerfectMap, transferROIMap, chipMap, ownershipMap, luckMap };
}

async function computeOwnershipHistory(gwSquadFullByEntry, ownershipCount, totalManagers, gw) {
  if (!gw || totalManagers === 0) return;
  const writes = [];
  for (const [entryId, squad] of Object.entries(gwSquadFullByEntry)) {
    const ref = db.doc(`ownershipHistory/${entryId}`);
    const snap = await ref.get();
    const existing = snap.exists ? snap.data() : { templateSum: 0, diffSum: 0, gwCount: 0, processedGws: [] };
    if ((existing.processedGws || []).includes(gw)) continue;
    const myIds = [...squad.starting.map((p) => p.element), ...squad.bench.map((p) => p.element)];
    if (myIds.length === 0) continue;
    const ownershipPct = myIds.map((id) => ((ownershipCount[id] || 0) / totalManagers) * 100);
    const templateThisGw = ownershipPct.reduce((s, v) => s + v, 0) / myIds.length;
    const diffThreshold = Math.max(1, Math.round(totalManagers * 0.15));
    const diffThisGw =
      (myIds.filter((id) => (ownershipCount[id] || 0) <= diffThreshold).length / myIds.length) * 100;
    writes.push(
      ref.set({
        entryId: parseInt(entryId, 10),
        templateSum: (existing.templateSum || 0) + templateThisGw,
        diffSum: (existing.diffSum || 0) + diffThisGw,
        gwCount: (existing.gwCount || 0) + 1,
        processedGws: [...(existing.processedGws || []), gw],
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
    );
  }
  if (writes.length > 0) await Promise.all(writes);
}

async function computeLuckIndex(gwSquadFullByEntry, gwResults, players, gw, isFinal) {
  if (!isFinal) return;
  const writes = [];
  for (const [entryId, squad] of Object.entries(gwSquadFullByEntry)) {
    const r = gwResults.find((x) => String(x.entryId) === String(entryId));
    if (!r) continue;
    const ref = db.doc(`luckIndex/${entryId}`);
    const snap = await ref.get();
    const existing = snap.exists ? snap.data() : { totalActual: 0, totalExpected: 0, processedGws: [] };
    if ((existing.processedGws || []).includes(gw)) continue;
    const expected = squad.starting.reduce((s, p) => {
      const ppg = parseFloat(players.get(p.element)?.points_per_game) || 0;
      return s + ppg * (p.multiplier || 1);
    }, 0);
    writes.push(
      ref.set({
        entryId: parseInt(entryId, 10),
        teamName: r.teamName,
        totalActual: (existing.totalActual || 0) + r.gwPoints,
        totalExpected: Math.round(((existing.totalExpected || 0) + expected) * 10) / 10,
        processedGws: [...(existing.processedGws || []), gw],
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
    );
  }
  if (writes.length > 0) await Promise.all(writes);
}

async function computeTransferROI(gwSquadFullByEntry, livePointsByElement, gw, isFinal, players) {
  if (!isFinal) return;
  const writes = [];
  for (const [entryId, squad] of Object.entries(gwSquadFullByEntry)) {
    // Skip Wildcard & Free Hit GWs — positional pairs are meaningless on 10-player overhauls
    if (squad.chip === "wildcard" || squad.chip === "freehit") continue;
    if (!squad.transfersIn || squad.transfersIn.length === 0) continue;
    const ref = db.doc(`transferROI/${entryId}`);
    const snap = await ref.get();
    const existing = snap.exists
      ? snap.data()
      : { totalROI: 0, totalTransfers: 0, processedGws: [], bestSwap: null, worstSwap: null };
    if ((existing.processedGws || []).includes(gw)) continue;

    let gwROI = 0;
    let bestSwap = existing.bestSwap;
    let worstSwap = existing.worstSwap;
    squad.transfersIn.forEach((inT, i) => {
      const outT = squad.transfersOut[i];
      if (!outT) return;
      const inPts = livePointsByElement[inT.element] || 0;
      const outPts = livePointsByElement[outT.element] || 0;
      const delta = inPts - outPts;
      gwROI += delta;
      const evidence = {
        gw,
        inName: players.get(inT.element)?.web_name || "?",
        outName: players.get(outT.element)?.web_name || "?",
        inPts,
        outPts,
        delta,
      };
      if (!bestSwap || delta > bestSwap.delta) bestSwap = evidence;
      if (!worstSwap || delta < worstSwap.delta) worstSwap = evidence;
    });

    writes.push(
      ref.set({
        entryId: parseInt(entryId, 10),
        teamName: squad.teamName || null,
        totalROI: (existing.totalROI || 0) + gwROI,
        totalTransfers: (existing.totalTransfers || 0) + squad.transfersIn.length,
        processedGws: [...(existing.processedGws || []), gw],
        bestSwap,
        worstSwap,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
    );
  }
  if (writes.length > 0) await Promise.all(writes);
}

async function computeChipPerformance(gwSquadFullByEntry, gwResults, avgPoints, gw, isFinal) {
  if (!isFinal) return;
  const sortedScores = [...gwResults].sort((a, b) => b.gwNetPoints - a.gwNetPoints);
  const writes = [];
  for (const [entryId, squad] of Object.entries(gwSquadFullByEntry)) {
    if (!squad.chip) continue;
    const r = gwResults.find((x) => String(x.entryId) === String(entryId));
    if (!r) continue;
    const ref = db.doc(`chipPerformance/${entryId}`);
    const snap = await ref.get();
    const existing = snap.exists ? snap.data() : { chips: [], processedGws: [] };
    if ((existing.processedGws || []).includes(gw)) continue;
    const rankThisGw = sortedScores.findIndex((x) => x.entryId === r.entryId) + 1;
    const percentile = Math.round((1 - (rankThisGw - 1) / Math.max(sortedScores.length - 1, 1)) * 100);
    const entry = {
      chip: squad.chip,
      gw,
      points: r.gwNetPoints,
      vsAvg: Math.round((r.gwNetPoints - avgPoints) * 10) / 10,
      percentile,
    };
    writes.push(
      ref.set({
        entryId: parseInt(entryId, 10),
        teamName: r.teamName,
        chips: [...(existing.chips || []), entry],
        processedGws: [...(existing.processedGws || []), gw],
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
    );
  }
  if (writes.length > 0) await Promise.all(writes);
}

async function computeLostPoints(gwResults, gwSquadsRollup, livePointsByElement, players, gw, isFinal) {
  if (!isFinal) return;
  const writes = [];
  for (const r of gwResults) {
    const squad = gwSquadsRollup[r.entryId];
    if (!squad) continue;
    const ref = db.doc(`lostPoints/${r.entryId}`);
    const snap = await ref.get();
    const existing = snap.exists ? snap.data() : { totalLost: 0, processedGws: [] };
    if ((existing.processedGws || []).includes(gw)) continue;

    // Exact formation-legal optimal bench gain (automatically 0 on Bench Boost weeks!)
    const lostThisGw = computeOptimalBenchGain(
      squad.starting,
      squad.bench,
      players,
      (id) => livePointsByElement[id] || 0,
      squad.chip
    );

    writes.push(
      ref.set({
        entryId: r.entryId,
        teamName: r.teamName,
        totalLost: (existing.totalLost || 0) + lostThisGw,
        processedGws: [...(existing.processedGws || []), gw],
        lastGw: gw,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
    );
  }
  if (writes.length > 0) await Promise.all(writes);
}

async function computeActualVsPerfect(gwResults, gwSquadFullByEntry, livePointsByElement, players, gw, isFinal) {
  if (!isFinal) return;
  const writes = [];
  for (const r of gwResults) {
    const squad = gwSquadFullByEntry[r.entryId];
    if (!squad || !squad.captain) continue;
    const ref = db.doc(`actualVsPerfect/${r.entryId}`);
    const snap = await ref.get();
    const existing = snap.exists
      ? snap.data()
      : { totalGap: 0, processedGws: [], perfectCount: 0, bestCall: null, worstCall: null };
    if ((existing.processedGws || []).includes(gw)) continue;

    const capPick = squad.starting.find((p) => p.isCaptain) || squad.starting[0];
    const capMult = capPick?.multiplier || 2;
    const captainPts = livePointsByElement[squad.captain] || 0;
    const bestPossible = Math.max(...squad.starting.map((p) => livePointsByElement[p.element] || 0));
    // Multiply by (capMult - 1) so Triple Captain counts its true 2x missed upside!
    const gap = Math.max(0, (bestPossible - captainPts) * Math.max(1, capMult - 1));

    const captainName = players?.get(squad.captain)?.web_name || "?";
    const evidence = { gw, captainName, points: captainPts, gap };
    let bestCall = existing.bestCall;
    let worstCall = existing.worstCall;
    if (!bestCall || gap < bestCall.gap || (gap === bestCall.gap && captainPts > bestCall.points)) {
      bestCall = evidence;
    }
    if (!worstCall || gap > worstCall.gap) worstCall = evidence;

    writes.push(
      ref.set({
        entryId: r.entryId,
        teamName: r.teamName,
        totalGap: (existing.totalGap || 0) + gap,
        processedGws: [...(existing.processedGws || []), gw],
        perfectCount: (existing.perfectCount || 0) + (gap === 0 && captainPts > 0 ? 1 : 0),
        bestCall,
        worstCall,
        lastGw: gw,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
    );
  }
  if (writes.length > 0) await Promise.all(writes);
}

// ---------- Manager DNA & FPL IQ ----------
const SOLO_ARCHETYPES = {
  gambler: "🎲 Gambler",
  template: "📋 Set & Forget",
  consistent: "🪨 Steady Eddie",
  clutch: "⚡ Clutch Player",
  differential: "🦄 Contrarian",
};
const PAIR_ARCHETYPES = {
  "gambler|template": "🎰 Reckless Copycat",
  "consistent|gambler": "🎯 Calculated Risk-Taker",
  "clutch|gambler": "🔥 Boom or Bust",
  "differential|gambler": "🎰 Wild Maverick",
  "consistent|template": "📐 The Spreadsheet",
  "clutch|template": "🐑 Smart Sheep",
  "differential|template": "🧩 Balanced Hybrid",
  "clutch|consistent": "🪨 Silent Assassin",
  "consistent|differential": "🔬 Quiet Genius",
  "clutch|differential": "🦄 Momentum Maverick",
};
function archetypeFor(traits) {
  const sorted = Object.entries(traits).sort((a, b) => b[1] - a[1]);
  const [t1, v1] = sorted[0];
  const [t2, v2] = sorted[1];
  if (v1 - v2 >= 25) return SOLO_ARCHETYPES[t1];
  const key = [t1, t2].sort().join("|");
  return PAIR_ARCHETYPES[key] || SOLO_ARCHETYPES[t1];
}

async function computeManagerDNA(managerHistoryMap, currentGw, deepStats) {
  const outMap = {};
  if (currentGw < 3) return outMap;

  const raw = [];
  for (const [entryId, m] of Object.entries(managerHistoryMap)) {
    const history = m.fullHistory.filter((h) => h.gw <= currentGw);
    if (history.length < 2) continue;
    const gwCount = history.length;
    const totalHits = history.reduce((s, h) => s + (h.transferCost || 0), 0);
    const gamblerScore = Math.min(100, Math.round((totalHits / gwCount) * 12.5));
    const scores = history.map((h) => h.netPoints ?? h.points ?? 0);
    const mean = scores.reduce((s, v) => s + v, 0) / scores.length;
    const variance = scores.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / scores.length;
    const consistencyScore = Math.max(0, 100 - Math.round(Math.sqrt(variance) * 2.5));

    // Uses TRUE mini-league rank (not FPL global rank!)
    const rankImprovements = history.filter(
      (h, i) => i > 0 && h.leagueRank != null && history[i - 1].leagueRank != null && h.leagueRank < history[i - 1].leagueRank
    ).length;
    const clutchScore = Math.round((rankImprovements / Math.max(gwCount - 1, 1)) * 100);

    const own = deepStats.ownershipMap[entryId];
    const templateScore = own && own.gwCount > 0 ? Math.round(own.templateSum / own.gwCount) : 0;
    const differentialScore = own && own.gwCount > 0 ? Math.round(own.diffSum / own.gwCount) : 0;

    const traits = {
      gambler: gamblerScore,
      template: templateScore,
      consistent: consistencyScore,
      clutch: clutchScore,
      differential: differentialScore,
    };
    const archetype = archetypeFor(traits);

    const avp = deepStats.actualVsPerfectMap[entryId];
    const troi = deepStats.transferROIMap[entryId];
    const chips = deepStats.chipMap[entryId];
    const luck = deepStats.luckMap[entryId];
    const bestGw = Math.max(...scores);
    const worstGw = Math.min(...scores);
    const avpGwCount = avp ? (avp.processedGws || []).length : 0;
    const luckGwCount = luck ? (luck.processedGws || []).length : 0;

    raw.push({
      entryId,
      teamName: m.entry_name,
      traits,
      archetype,
      confidence: Math.min(5, Math.max(1, Math.round(gwCount / 4))),
      boomBust: { ratio: worstGw > 0 ? Math.round((bestGw / worstGw) * 10) / 10 : bestGw, bestGw, worstGw },
      captainConviction:
        avp && avpGwCount > 0
          ? {
              hitRate: Math.round((avp.perfectCount / avpGwCount) * 100),
              bestCall: avp.bestCall || null,
              worstCall: avp.worstCall || null,
            }
          : null,
      transferROI:
        troi && troi.totalTransfers > 0
          ? {
              avgROI: Math.round((troi.totalROI / troi.totalTransfers) * 10) / 10,
              totalTransfers: troi.totalTransfers,
              bestSwap: troi.bestSwap || null,
              worstSwap: troi.worstSwap || null,
            }
          : null,
      chips: chips ? chips.chips : [],
      luckIndex:
        luck && luckGwCount > 0
          ? {
              total: Math.round((luck.totalActual - luck.totalExpected) * 10) / 10,
              perGw: Math.round(((luck.totalActual - luck.totalExpected) / luckGwCount) * 10) / 10,
            }
          : null,
    });
  }

  const roiVals = raw.filter((x) => x.transferROI).map((x) => x.transferROI.avgROI).sort((a, b) => a - b);
  const luckVals = raw.filter((x) => x.luckIndex).map((x) => x.luckIndex.total).sort((a, b) => a - b);
  const percentileOf = (val, sorted) =>
    sorted.length < 2 ? 50 : Math.round((sorted.filter((v) => v < val).length / (sorted.length - 1)) * 100);

  const writes = raw.map((x) => {
    const docData = {
      entryId: parseInt(x.entryId, 10),
      teamName: x.teamName,
      archetype: x.archetype,
      traits: x.traits,
      confidence: x.confidence,
      deepDive: {
        boomBust: x.boomBust,
        captainConviction: x.captainConviction,
        transferROI: x.transferROI
          ? { ...x.transferROI, percentile: percentileOf(x.transferROI.avgROI, roiVals) }
          : null,
        chips: x.chips,
        luckIndex: x.luckIndex
          ? { ...x.luckIndex, percentile: percentileOf(x.luckIndex.total, luckVals) }
          : null,
      },
    };
    outMap[x.entryId] = docData;
    return db
      .doc(`managerDNA/${x.entryId}`)
      .set({ ...docData, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  });
  if (writes.length > 0) await Promise.all(writes);
  return outMap;
}

async function computeFplIQ(managerHistoryMap, currentGw, deepStats) {
  const outMap = {};
  const entries = Object.entries(managerHistoryMap);

  let sumGap = 0, cntGapGw = 0, sumBench = 0, cntBenchGw = 0, sumROI = 0, cntROITransfers = 0, sumChipPct = 0, cntChips = 0;
  entries.forEach(([entryId]) => {
    const avp = deepStats.actualVsPerfectMap[entryId];
    if (avp) { sumGap += avp.totalGap; cntGapGw += (avp.processedGws || []).length; }
    const lp = deepStats.lostPointsMap[entryId];
    if (lp) { sumBench += lp.totalLost; cntBenchGw += (lp.processedGws || []).length; }
    const troi = deepStats.transferROIMap[entryId];
    if (troi) { sumROI += troi.totalROI; cntROITransfers += troi.totalTransfers; }
    const chips = deepStats.chipMap[entryId];
    if (chips) chips.chips.forEach((c) => { sumChipPct += c.percentile; cntChips++; });
  });

  const priorGap = cntGapGw > 0 ? sumGap / cntGapGw : 2;
  const priorBench = cntBenchGw > 0 ? sumBench / cntBenchGw : 2;
  const priorROI = cntROITransfers > 0 ? sumROI / cntROITransfers : 0;
  const priorChipPct = cntChips > 0 ? sumChipPct / cntChips : 50;
  const K_GW = 4, K_TRANSFERS = 3, K_CHIPS = 2;

  const byGw = {};
  Object.values(managerHistoryMap).forEach((m) =>
    m.fullHistory.forEach((h) => {
      if (h.gw <= currentGw) (byGw[h.gw] = byGw[h.gw] || []).push(h.netPoints ?? h.points ?? 0);
    })
  );
  const gwStats = {};
  Object.entries(byGw).forEach(([gwKey, arr]) => {
    const gMean = arr.reduce((s, v) => s + v, 0) / arr.length;
    const mad = arr.reduce((s, v) => s + Math.abs(v - gMean), 0) / arr.length;
    gwStats[gwKey] = { mean: gMean, spread: Math.max(mad, 1) };
  });

  const raw = [];
  for (const [entryId, m] of entries) {
    const history = m.fullHistory.filter((h) => h.gw <= currentGw);
    if (history.length < 1) continue;

    const zScores = history.map((h) => {
      const gs = gwStats[h.gw];
      return gs ? ((h.netPoints ?? h.points ?? 0) - gs.mean) / gs.spread : 0;
    });
    const zMean = zScores.reduce((s, v) => s + v, 0) / zScores.length;
    const zSpread = zScores.reduce((s, v) => s + Math.abs(v - zMean), 0) / zScores.length;

    const avp = deepStats.actualVsPerfectMap[entryId];
    const avpGws = avp ? (avp.processedGws || []).length : 0;
    const avgGap = avpGws > 0 ? avp.totalGap / avpGws : priorGap;
    const shrunkGap = (avpGws * avgGap + K_GW * priorGap) / (avpGws + K_GW);

    const lp = deepStats.lostPointsMap[entryId];
    const lpGws = lp ? (lp.processedGws || []).length : 0;
    const avgBench = lpGws > 0 ? lp.totalLost / lpGws : priorBench;
    const shrunkBench = (lpGws * avgBench + K_GW * priorBench) / (lpGws + K_GW);

    const troi = deepStats.transferROIMap[entryId];
    const tCount = troi ? troi.totalTransfers : 0;
    const avgROI = tCount > 0 ? troi.totalROI / tCount : priorROI;
    const shrunkROI = (tCount * avgROI + K_TRANSFERS * priorROI) / (tCount + K_TRANSFERS);

    const chips = deepStats.chipMap[entryId];
    const chipCount = chips ? chips.chips.length : 0;
    const avgChipPct = chipCount > 0 ? chips.chips.reduce((s, c) => s + c.percentile, 0) / chipCount : priorChipPct;
    const shrunkChip = (chipCount * avgChipPct + K_CHIPS * priorChipPct) / (chipCount + K_CHIPS);

    raw.push({
      entryId,
      teamName: m.entry_name,
      totalPoints: history[history.length - 1]?.totalPoints || 0,
      rawVals: { captain: -shrunkGap, transfer: shrunkROI, bench: -shrunkBench, consistency: -zSpread, chip: shrunkChip },
      sampleSizes: { captainGws: avpGws, benchGws: lpGws, transfers: tCount, chips: chipCount, totalGws: history.length },
      evidence: {
        bestCaptain: avp?.bestCall || null,
        worstCaptain: avp?.worstCall || null,
        bestTransfer: troi?.bestSwap || null,
        worstTransfer: troi?.worstSwap || null,
      },
    });
  }

  const PILLARS = ["captain", "transfer", "bench", "consistency", "chip"];
  const sortedVals = {};
  PILLARS.forEach((p) => {
    sortedVals[p] = raw.map((x) => x.rawVals[p]).sort((a, b) => a - b);
  });
  const percentileOf = (val, arr) =>
    arr.length < 2 ? 50 : Math.round((arr.filter((v) => v < val).length / (arr.length - 1)) * 100);
  raw.forEach((x) => {
    x.pillarScores = {};
    PILLARS.forEach((p) => {
      x.pillarScores[p] = percentileOf(x.rawVals[p], sortedVals[p]);
    });
  });

  const PRIOR_WEIGHTS = { captain: 0.25, transfer: 0.25, bench: 0.2, consistency: 0.15, chip: 0.15 };
  function pearson(xs, ys) {
    const n = xs.length;
    if (n < 3) return 0;
    const mx = xs.reduce((s, v) => s + v, 0) / n;
    const my = ys.reduce((s, v) => s + v, 0) / n;
    const num = xs.reduce((s, v, i) => s + (v - mx) * (ys[i] - my), 0);
    const den = Math.sqrt(xs.reduce((s, v) => s + (v - mx) ** 2, 0) * ys.reduce((s, v) => s + (v - my) ** 2, 0));
    return den > 0 ? num / den : 0;
  }
  const totalPointsArr = raw.map((x) => x.totalPoints);
  const corrs = {};
  PILLARS.forEach((p) => {
    corrs[p] = Math.abs(pearson(raw.map((x) => x.pillarScores[p]), totalPointsArr));
  });
  const corrSum = PILLARS.reduce((s, p) => s + corrs[p], 0) || 1;
  const weights = {};
  PILLARS.forEach((p) => {
    weights[p] = 0.5 * PRIOR_WEIGHTS[p] + 0.5 * (corrs[p] / corrSum);
  });
  const wSum = PILLARS.reduce((s, p) => s + weights[p], 0);
  PILLARS.forEach((p) => {
    weights[p] = weights[p] / wSum;
  });

  raw.forEach((x) => {
    x.iq = Math.round(PILLARS.reduce((s, p) => s + x.pillarScores[p] * weights[p], 0));
  });
  const iqVals = raw.map((x) => x.iq).sort((a, b) => a - b);
  const percentileOfIQ = (val) =>
    iqVals.length < 2 ? 50 : Math.round((iqVals.filter((v) => v < val).length / (iqVals.length - 1)) * 100);

  const writes = raw.map((x) => {
    const label =
      x.iq >= 85 ? "🧠 Elite" : x.iq >= 70 ? "🎓 Sharp" : x.iq >= 55 ? "📚 Learning" : x.iq >= 40 ? "🤔 Questionable" : "💀 What Are You Doing";
    const docData = {
      entryId: parseInt(x.entryId, 10),
      teamName: x.teamName,
      iq: x.iq,
      label,
      percentile: percentileOfIQ(x.iq),
      confidence: Math.min(5, Math.max(1, Math.round(x.sampleSizes.totalGws / 4))),
      breakdown: {
        captainIQ: x.pillarScores.captain,
        transferIQ: x.pillarScores.transfer,
        benchIQ: x.pillarScores.bench,
        consistencyIQ: x.pillarScores.consistency,
        chipIQ: x.pillarScores.chip,
      },
      weights,
      evidence: x.evidence,
      sampleSizes: x.sampleSizes,
    };
    outMap[x.entryId] = docData;
    return db
      .doc(`fplIQ/${x.entryId}`)
      .set({ ...docData, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  });
  if (writes.length > 0) await Promise.all(writes);
  return outMap;
}

// ---------- Got Away (ignores Free Hit & drops re-bought players!) ----------
async function computeGotAway(
  managerHistoryMap,
  gwTransfersRollup,
  gwSquadFullByEntry,
  livePointsByElement,
  playersMeta,
  gw,
  isFinal
) {
  const outMap = {};
  const ids = Object.keys(managerHistoryMap);
  const snaps = await Promise.all(ids.map((id) => db.doc(`gotAway/${id}`).get()));
  const writes = [];

  snaps.forEach((snap, i) => {
    const entryId = parseInt(ids[i], 10);
    const m = managerHistoryMap[ids[i]];
    const squad = gwSquadFullByEntry[ids[i]];
    const isFreeHit = squad?.chip === "freehit";
    const currentOwnedIds = new Set([
      ...(squad?.starting || []).map((p) => p.element),
      ...(squad?.bench || []).map((p) => p.element),
    ]);

    const existing = snap.exists ? snap.data() : { players: [] };
    // Remove anyone who is back in the manager's squad!
    let list = (existing.players || []).filter((p) => !currentOwnedIds.has(p.elementId));

    list = list.map((p) => {
      if (!isFinal || p.lastCountedGw === gw) return p;
      return {
        ...p,
        pointsSince: (p.pointsSince || 0) + (livePointsByElement[p.elementId] || 0),
        lastCountedGw: gw,
      };
    });

    const transfers = gwTransfersRollup[entryId];
    if (!isFreeHit && transfers?.transfersOut) {
      const trackedIds = new Set(list.map((p) => p.elementId));
      transfers.transfersOut.forEach((elementId) => {
        if (!trackedIds.has(elementId) && !currentOwnedIds.has(elementId)) {
          const p = playersMeta[elementId];
          list.push({
            elementId,
            name: p?.n || "Unknown",
            soldGw: gw,
            pointsSince: 0,
            lastCountedGw: null,
          });
        }
      });
    }

    list.sort((a, b) => b.pointsSince - a.pointsSince);
    if (list.length > 8) list = list.slice(0, 8);
    outMap[ids[i]] = { players: list };

    writes.push(
      db.doc(`gotAway/${entryId}`).set({
        entryId,
        teamName: m.entry_name,
        players: list,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
    );
  });
  if (writes.length > 0) await Promise.all(writes);
  return outMap;
}

async function computeDeathPlayer(gwSquadsRollup, managerHistoryMap, livePointsByElement, gw) {
  if (!gw) return;
  const top10Ids = new Set(
    Object.values(managerHistoryMap)
      .sort((a, b) => {
        const ta = a.fullHistory[a.fullHistory.length - 1]?.totalPoints || 0;
        const tb = b.fullHistory[b.fullHistory.length - 1]?.totalPoints || 0;
        return tb - ta;
      })
      .slice(0, 10)
      .map((m) => m.entryId)
  );
  const ownership = {};
  const top10Owners = {};
  Object.entries(gwSquadsRollup).forEach(([entryId, squad]) => {
    [...squad.starting, ...squad.bench].forEach((id) => {
      ownership[id] = (ownership[id] || 0) + 1;
      if (top10Ids.has(parseInt(entryId, 10))) {
        (top10Owners[id] = top10Owners[id] || []).push(squad.teamName);
      }
    });
  });
  const deathPlayer = Object.entries(top10Owners)
    .map(([id, owners]) => ({ id: parseInt(id, 10), owners, totalOwnership: ownership[id] || 0 }))
    .sort((a, b) => a.totalOwnership - b.totalOwnership)[0];
  if (!deathPlayer) return;

  await db.doc(`deathPlayer/gw${gw}`).set({
    gw,
    elementId: deathPlayer.id,
    ownedByTop10: deathPlayer.owners,
    totalOwnership: deathPlayer.totalOwnership,
    currentPoints: livePointsByElement[deathPlayer.id] || 0,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

// ---------- Achievements (uses true mini-league rank & heals old global-rank comeback bugs) ----------
async function computeAchievements(gwResults, gwSquadsRollup, livePointsByElement, managerHistoryMap, gw, isFinal) {
  const outMap = {};
  const ids = Object.keys(managerHistoryMap);
  const existingSnaps = await Promise.all(ids.map((id) => db.doc(`achievements/${id}`).get()));
  const existingById = {};
  existingSnaps.forEach((s, i) => {
    existingById[ids[i]] = s.exists ? s.data().earned || [] : [];
    outMap[ids[i]] = { earned: existingById[ids[i]] };
  });

  if (!isFinal) return outMap;

  const ghostSnap = await db.doc(`ghostTeams/gw${gw}`).get();
  const algorithmPts = ghostSnap.exists ? ghostSnap.data().algorithm?.points || 0 : null;

  // Determine finalized GW winners across all finalized GWs (1..gw) for accurate First Blood!
  const gwTopNetByGw = {};
  for (let g = 1; g <= gw; g++) {
    const scores = Object.values(managerHistoryMap)
      .map((m) => m.fullHistory.find((h) => h.gw === g))
      .filter(Boolean)
      .map((h) => h.netPoints ?? h.points);
    if (scores.length) gwTopNetByGw[g] = Math.max(...scores);
  }

  const writes = [];
  for (const r of gwResults) {
    const idStr = String(r.entryId);
    const m = managerHistoryMap[idStr];
    const squad = gwSquadsRollup[r.entryId];
    if (!m || !squad) continue;

    const history = m.fullHistory.filter((h) => h.gw <= gw).sort((a, b) => a.gw - b.gw);
    // Preserve squad-level historical badges (perfect_captain, giant_slayer) and recompute history-based badges accurately
    const keepMap = new Map();
    (existingById[idStr] || []).forEach((b) => {
      if (b.id === "perfect_captain" || b.id === "giant_slayer") {
        keepMap.set(b.id, b);
      }
    });

    const addBadge = (id, earnedGw) => {
      if (!keepMap.has(id)) {
        keepMap.set(id, { id, gw: earnedGw, earnedAt: new Date().toISOString() });
      }
    };

    for (let i = 0; i < history.length; i++) {
      const h = history[i];
      const net = h.netPoints ?? h.points;
      if (gwTopNetByGw[h.gw] != null && net === gwTopNetByGw[h.gw]) addBadge("first_win", h.gw);
      if (net >= 100) addBadge("century", h.gw);
      if ((h.benchPoints || 0) >= 20) addBadge("bench_disaster", h.gw);
      if (net > 0 && net < 20) addBadge("zero_hero", h.gw);
      if ((h.transferCost || 0) >= 12) addBadge("risk_taker", h.gw);
      if (i > 0 && history[i - 1].leagueRank != null && h.leagueRank != null) {
        if (history[i - 1].leagueRank - h.leagueRank >= 10) addBadge("comeback", h.gw);
      }
    }

    // Current GW squad-level checks
    if (squad.captain) {
      const capPts = livePointsByElement[squad.captain] || 0;
      const bestInSquad = Math.max(...squad.starting.map((id) => livePointsByElement[id] || 0));
      if (capPts === bestInSquad && capPts > 0) addBadge("perfect_captain", gw);
    }
    if (algorithmPts !== null && r.gwNetPoints > algorithmPts) addBadge("giant_slayer", gw);

    const earnedList = [...keepMap.values()].sort((a, b) => a.gw - b.gw);
    outMap[idStr] = { earned: earnedList };
    writes.push(
      db.doc(`achievements/${r.entryId}`).set({
        entryId: r.entryId,
        teamName: r.teamName,
        earned: earnedList,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
    );
  }
  if (writes.length > 0) await Promise.all(writes);
  return outMap;
}

async function computeRecordBook(gwResults, gw, isFinal) {
  if (!isFinal || gwResults.length === 0) return;
  const ref = db.doc("recordBook/season");
  const snap = await ref.get();
  const records = snap.exists ? snap.data() : {};
  const highest = [...gwResults].sort((a, b) => b.gwNetPoints - a.gwNetPoints)[0];
  const lowest = [...gwResults].sort((a, b) => a.gwNetPoints - b.gwNetPoints)[0];
  const biggestBenchGw = [...gwResults].sort((a, b) => b.benchPoints - a.benchPoints)[0];
  const biggestHitGw = [...gwResults].sort((a, b) => b.transferCost - a.transferCost)[0];

  const updates = {};
  if (!records.highestGw || highest.gwNetPoints > records.highestGw.points) {
    updates.highestGw = { entryId: highest.entryId, teamName: highest.teamName, points: highest.gwNetPoints, gw };
  }
  if (!records.lowestGw || lowest.gwNetPoints < records.lowestGw.points) {
    updates.lowestGw = { entryId: lowest.entryId, teamName: lowest.teamName, points: lowest.gwNetPoints, gw };
  }
  if (!records.biggestBenchWaste || biggestBenchGw.benchPoints > records.biggestBenchWaste.points) {
    updates.biggestBenchWaste = {
      entryId: biggestBenchGw.entryId,
      teamName: biggestBenchGw.teamName,
      points: biggestBenchGw.benchPoints,
      gw,
    };
  }
  if (!records.biggestHit || biggestHitGw.transferCost > records.biggestHit.points) {
    updates.biggestHit = {
      entryId: biggestHitGw.entryId,
      teamName: biggestHitGw.teamName,
      points: biggestHitGw.transferCost,
      gw,
    };
  }
  if (Object.keys(updates).length === 0) return;
  await ref.set({ ...records, ...updates, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
}

// Guarded by isFinal AND deduplicated by gw so no duplicate snapshots are appended
async function computeManagerEvolutionSnapshot(managerHistoryMap, dnaMap, gw, isFinal) {
  const outMap = {};
  const ids = Object.keys(managerHistoryMap);
  const snaps = await Promise.all(ids.map((id) => db.doc(`managerEvolution/${id}`).get()));
  const writes = [];

  snaps.forEach((snap, i) => {
    const idStr = ids[i];
    const existingList = snap.exists ? snap.data().snapshots || [] : [];
    // Deduplicate any legacy duplicate GW entries
    const byGw = new Map();
    existingList.forEach((s) => byGw.set(s.gw, s));

    if (isFinal && gw >= 4 && gw % 4 === 0 && dnaMap[idStr]) {
      byGw.set(gw, { gw, archetype: dnaMap[idStr].archetype, traits: dnaMap[idStr].traits });
      const cleanList = [...byGw.values()].sort((a, b) => a.gw - b.gw);
      outMap[idStr] = { snapshots: cleanList };
      writes.push(
        db.doc(`managerEvolution/${idStr}`).set({
          entryId: parseInt(idStr, 10),
          teamName: dnaMap[idStr].teamName,
          snapshots: cleanList,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        })
      );
    } else {
      outMap[idStr] = { snapshots: [...byGw.values()].sort((a, b) => a.gw - b.gw) };
    }
  });
  if (writes.length > 0) await Promise.all(writes);
  return outMap;
}

async function computeTransferHallOfShame(gwTransfersRollup, livePointsByElement, gw, isFinal) {
  if (!isFinal) return;
  const ref = db.doc("transferHallOfShame/season");
  const snap = await ref.get();
  const existingData = snap.exists ? snap.data() : { worst: [], processedGws: [] };
  if ((existingData.processedGws || []).includes(gw)) return;

  const candidates = [];
  Object.values(gwTransfersRollup).forEach((entry) => {
    if (entry.chip === "wildcard" || entry.chip === "freehit") return;
    (entry.transfersIn || []).forEach((inId, i) => {
      const outId = entry.transfersOut?.[i];
      if (outId === undefined) return;
      const delta = (livePointsByElement[inId] || 0) - (livePointsByElement[outId] || 0);
      if (delta < -3) {
        candidates.push({ gw, teamName: entry.teamName, inId, outId, delta });
      }
    });
  });

  const combined = [...(existingData.worst || []), ...candidates]
    .sort((a, b) => a.delta - b.delta)
    .slice(0, 10);
  await ref.set({
    worst: combined,
    processedGws: [...(existingData.processedGws || []), gw],
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

// ---------- Single-Doc Analytics Rollup (cuts frontend reads by >95%) ----------
async function updateLeagueAnalyticsRollup({
  gw,
  isFinal,
  newlyFinalizedPastGw,
  managerHistoryMap,
  gwSquadFullByEntry,
  players,
  dnaMap,
  fplIQMap,
  deepStats,
  achievementsMap,
  gotAwayMap,
  evolutionMap,
}) {
  const ref = db.doc("leagueAnalytics/rollups");
  const snap = await ref.get();
  const prev = snap.exists ? snap.data() : {};

  let squadRollupByEntry = prev.squadRollupByEntry || {};
  let backfilled = !!prev.backfilledV2;
  const ids = Object.keys(managerHistoryMap);

  const summarizeSquadDoc = (sq) => {
    const starting = sq.starting || [];
    const bench = sq.bench || [];
    if (starting.length === 0) return null;

    const cap = starting.find((p) => p.isCaptain) || starting[0];
    const capMult = cap?.multiplier || 2;
    const capPts = cap?.pts ?? 0;
    const others = starting.filter((p) => p.element !== cap?.element);
    const bestAlt = others.reduce((b, p) => (!b || (p.pts ?? 0) > (b.pts ?? 0) ? p : b), null) || cap;
    const bestStarterPts = Math.max(...starting.map((p) => p.pts ?? 0));

    const perfectCapGain = Math.max(0, (bestStarterPts - capPts) * Math.max(1, capMult - 1));
    const bestBenchGain = computeOptimalBenchGain(starting, bench, players, (p) => p.pts ?? 0, sq.chip);

    return {
      gw: sq.gw,
      capEl: cap?.element ?? null,
      capPts,
      capMult,
      altEl: bestAlt?.element ?? null,
      altPts: bestAlt?.pts ?? 0,
      delta: capPts - (bestAlt?.pts ?? 0),
      perfectCapGain,
      bestBenchGain,
    };
  };

  if (!backfilled) {
    console.log("Running one-time backfill of gwSquads into leagueAnalytics/rollups...");
    squadRollupByEntry = {};
    for (const id of ids) {
      const sqSnaps = await db.collection(`managers/${id}/gwSquads`).get();
      const perGw = {};
      sqSnaps.docs.forEach((d) => {
        const s = summarizeSquadDoc(d.data());
        if (s) perGw[s.gw] = s;
      });
      squadRollupByEntry[id] = perGw;
    }
    backfilled = true;
  } else {
    // Incremental update for current GW (and any newly finalized past GW)
    for (const id of ids) {
      const sq = gwSquadFullByEntry[id];
      if (sq) {
        const s = summarizeSquadDoc({ gw, ...sq });
        if (s) {
          if (!squadRollupByEntry[id]) squadRollupByEntry[id] = {};
          squadRollupByEntry[id][gw] = s;
        }
      }
      if (newlyFinalizedPastGw) {
        const pastSnap = await db.doc(`managers/${id}/gwSquads/gw${newlyFinalizedPastGw}`).get();
        if (pastSnap.exists) {
          const ps = summarizeSquadDoc(pastSnap.data());
          if (ps) {
            if (!squadRollupByEntry[id]) squadRollupByEntry[id] = {};
            squadRollupByEntry[id][newlyFinalizedPastGw] = ps;
          }
        }
      }
    }
  }

  const whatIf = {};
  const captaincy = {};
  const lostPoints = {};
  const transferROI = {};
  const chipPerf = {};

  for (const id of ids) {
    const m = managerHistoryMap[id];
    const perGwMap = squadRollupByEntry[id] || {};
    const rows = Object.values(perGwMap).sort((a, b) => a.gw - b.gw);

    const noHitsGain = m.fullHistory.reduce((s, h) => s + (h.transferCost || 0), 0);
    const rawBenchTotal = m.fullHistory.reduce((s, h) => s + (h.benchPoints || 0), 0);
    const perfectCapGain = rows.reduce((s, r) => s + (r.perfectCapGain || 0), 0);
    const bestBenchGain = rows.reduce((s, r) => s + (r.bestBenchGain || 0), 0);

    whatIf[id] = {
      perfectCapGain,
      noHitsGain,
      bestBenchGain,
      gwsCounted: rows.length,
    };

    captaincy[id] = {
      alpha: rows.reduce((s, r) => s + (r.delta || 0), 0),
      rows: rows.map((r) => ({
        gw: r.gw,
        capEl: r.capEl,
        capPts: r.capPts,
        capMult: r.capMult,
        altEl: r.altEl,
        altPts: r.altPts,
        delta: r.delta,
      })),
    };

    lostPoints[id] = {
      totalLost: deepStats.lostPointsMap[id]?.totalLost ?? bestBenchGain,
      rawBenchTotal,
    };

    if (deepStats.transferROIMap[id]) {
      const t = deepStats.transferROIMap[id];
      transferROI[id] = {
        totalROI: t.totalROI || 0,
        totalTransfers: t.totalTransfers || 0,
        bestSwap: t.bestSwap || null,
        worstSwap: t.worstSwap || null,
      };
    }

    if (deepStats.chipMap[id]) {
      chipPerf[id] = deepStats.chipMap[id].chips || [];
    }
  }

  await ref.set({
    gw,
    isFinal,
    backfilledV2: backfilled,
    squadRollupByEntry,
    whatIf,
    captaincy,
    dna: dnaMap,
    fplIQ: fplIQMap,
    lostPoints,
    transferROI,
    chipPerf,
    achievements: achievementsMap,
    gotAway: gotAwayMap,
    evolution: evolutionMap,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log(`leagueAnalytics/rollups updated for ${ids.length} managers`);
}

// ---------- Matchday & Whole-GW Readiness Helpers (postponed-fixture safe!) ----------
function findLatestReadyMatchdayFromFixtures(fixtures) {
  const scheduled = (fixtures || []).filter((f) => f.kickoff !== null);
  if (scheduled.length === 0) return null;
  const byDate = {};
  scheduled.forEach((f) => {
    const d = toNPTDateStr(f.kickoff);
    if (d) (byDate[d] = byDate[d] || []).push(f);
  });
  const today = todayNPTServer();
  const readyDates = Object.keys(byDate)
    .filter((d) => d <= today && byDate[d].every((f) => f.finished))
    .sort();
  return readyDates.length ? readyDates[readyDates.length - 1] : null;
}

// Uses official `/api/event-status/` bonus_added confirmation when available,
// with a clean 5-hour post-kickoff fallback (ignoring postponed kickoff:null matches).
function checkGwSafelyDoneForAI(fixtures, eventStatus) {
  const scheduled = (fixtures || []).filter((f) => f.kickoff !== null);
  if (scheduled.length === 0) return false;
  if (scheduled.some((f) => !f.finished)) return false;

  const statusRows = eventStatus?.status || [];
  if (statusRows.length > 0 && statusRows.every((s) => s.bonus_added === true)) {
    return true;
  }

  const lastKickoff = Math.max(...scheduled.map((f) => new Date(f.kickoff).getTime()));
  const READY_BUFFER_MS = 5 * 60 * 60 * 1000; // ~2h match + 3h bonus settling
  return Date.now() >= lastKickoff + READY_BUFFER_MS;
}

// ---------- AI Narrative Features ----------
async function generateAutopsyIfNeeded(gw, stats, forceRegen = false) {
  const ref = db.doc(`autopsyReports/gw${gw}`);
  const existing = await ref.get();
  if (existing.exists && !forceRegen) return false;

  const { gwWinnersNet, gwLoser, biggestBench, mostHits, mostCaptained, avgNetPoints } = stats;
  const winnerLine =
    gwWinnersNet.length > 1
      ? `Tied winners (${gwWinnersNet[0].gwNetPoints} net pts each): ${gwWinnersNet.map((w) => w.teamName).join(" & ")}`
      : gwWinnersNet[0]
      ? `Winner: ${gwWinnersNet[0].teamName} (${gwWinnersNet[0].managerName}) with ${gwWinnersNet[0].gwNetPoints} net points`
      : null;

  const facts = [
    winnerLine,
    gwLoser ? `Bottom of the table this week: ${gwLoser.teamName} (${gwLoser.managerName}) with ${gwLoser.gwNetPoints} net points` : null,
    `League average net score: ${Math.round(avgNetPoints * 10) / 10}`,
    biggestBench && biggestBench.benchPoints > 0
      ? `Most points wasted on the bench: ${biggestBench.teamName} left ${biggestBench.benchPoints} points unused`
      : null,
    mostHits && mostHits.transferCost > 0
      ? `Biggest gambler: ${mostHits.teamName} took a -${mostHits.transferCost} hit on transfers`
      : null,
    mostCaptained ? `Most popular captain pick: ${mostCaptained[0]}, chosen by ${mostCaptained[1]} managers` : null,
  ].filter(Boolean);

  const prompt = `You are a witty sports journalist covering "K&A Paid FPL", an office Fantasy Premier League mini-league. Write a short, punchy Gameweek ${gw} recap — 3 short paragraphs, casual and funny, like a proper post-match column, referencing ONLY the real names and numbers below. Plain text only, no markdown, no headers.

Facts:
- ${facts.join("\n- ")}`;

  const text = await callOpenRouter(prompt, 500, "autopsy", forceRegen);
  if (!text) return false;
  await ref.set({
    text,
    gw,
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log(`Autopsy ${existing.exists ? "regenerated" : "generated"} for GW${gw}`);
  return true;
}

async function generateMicroBanterIfNeeded(gw, fixtures, gwResults, gwSquadsRollup, livePointsByElement, forceRegen = false) {
  const ref = db.doc(`microBanter/gw${gw}`);
  const existing = await ref.get();
  const existingData = existing.exists ? existing.data() : null;
  const latestReady = findLatestReadyMatchdayFromFixtures(fixtures);
  if (!latestReady && !forceRegen) return false;
  const targetDate = latestReady || todayNPTServer();
  if (!forceRegen && existingData?.lastGeneratedForDate === targetDate) return false;

  const byPoints = [...gwResults].sort((a, b) => b.gwNetPoints - a.gwNetPoints);
  const winner = byPoints[0];
  const biggestBench = [...gwResults].sort((a, b) => b.benchPoints - a.benchPoints)[0];
  const captainBlank = gwResults.find((r) => {
    const squad = gwSquadsRollup[r.entryId];
    return squad?.captain && (livePointsByElement[squad.captain] || 0) < 3;
  });

  const facts = [
    winner ? `${winner.teamName} is leading GW${gw} with ${winner.gwNetPoints} net points` : null,
    biggestBench && biggestBench.benchPoints > 8
      ? `${biggestBench.teamName} left ${biggestBench.benchPoints} points on the bench`
      : null,
    captainBlank ? `${captainBlank.teamName}'s captain blanked` : null,
  ].filter(Boolean);
  if (facts.length === 0) return false;

  const prompt = `Write ${facts.length} punchy, funny one-liners (one per fact, under 20 words each) for "K&A Paid FPL", an office Fantasy Premier League mini-league in Gameweek ${gw}. Plain text, one line per bullet, no numbering, no markdown.

Facts:
${facts.map((f) => `- ${f}`).join("\n")}`;

  const text = await callOpenRouter(prompt, 250, "microBanter", forceRegen);
  if (!text) return false;
  const lines = text
    .split("\n")
    .map((l) => l.replace(/^[-*•\d.)\s]+/, "").trim())
    .filter(Boolean)
    .slice(0, 4);
  if (lines.length === 0) return false;

  await ref.set({
    gw,
    lastGeneratedForDate: targetDate,
    lines,
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log(`Micro Banter generated for GW${gw} (${lines.length} lines)`);
  return true;
}

async function generateFplCourtIfNeeded(
  gw,
  fixtures,
  gwResults,
  gwSquadsRollup,
  livePointsByElement,
  avgPoints,
  playersMeta,
  forceRegen = false
) {
  const ref = db.doc(`fplCourt/gw${gw}`);
  const existing = await ref.get();
  const existingData = existing.exists ? existing.data() : null;
  const latestReady = findLatestReadyMatchdayFromFixtures(fixtures);
  if (!latestReady && !forceRegen) return false;
  const targetDate = latestReady || todayNPTServer();
  if (!forceRegen && existingData?.lastGeneratedForDate === targetDate) return false;

  const defendant = [...gwResults].sort((a, b) => b.benchPoints - a.benchPoints)[0];
  if (!defendant || defendant.benchPoints < 4) return false;
  const squad = gwSquadsRollup[defendant.entryId];
  const bestBench = squad?.bench
    ?.map((id) => ({ id, pts: livePointsByElement[id] || 0 }))
    ?.sort((a, b) => b.pts - a.pts)?.[0];

  const facts = [
    `Defendant: ${defendant.teamName} (managed by ${defendant.managerName})`,
    `Crime: Left ${defendant.benchPoints} points unused on the bench in GW${gw}`,
    bestBench
      ? `Key exhibit: ${playersMeta[bestBench.id]?.n || "Unknown"} scored ${bestBench.pts} points on the bench`
      : null,
    `Their net score: ${defendant.gwNetPoints} points (league average ${Math.round(avgPoints)} pts)`,
  ].filter(Boolean);

  const prompt = `You are presiding over "FPL Court", a funny mock tribunal for an office Fantasy Premier League league called K&A Paid FPL.

Defendant: ${defendant.teamName}.
1. PROSECUTION (2-3 sentences): Dramatic, funny case against them.
2. DEFENCE (2-3 sentences): Their best sympathetic-yet-funny excuse.

Facts:
${facts.map((f) => `- ${f}`).join("\n")}

Return ONLY valid JSON: { "prosecution": "...", "defence": "..." }`;

  const text = await callOpenRouter(prompt, 400, "fplCourt", forceRegen);
  const parsed = parseJsonFromAi(text);
  if (!parsed?.prosecution || !parsed?.defence) return false;

  await ref.set({
    gw,
    lastGeneratedForDate: targetDate,
    defendant: {
      entryId: defendant.entryId,
      teamName: defendant.teamName,
      managerName: defendant.managerName,
      crime: `${defendant.benchPoints} bench points wasted`,
    },
    prosecution: parsed.prosecution,
    defence: parsed.defence,
    verdict: existingData?.verdict ?? null,
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log(`FPL Court generated for GW${gw} — defendant: ${defendant.teamName}`);
  return true;
}

async function generatePressConferenceIfNeeded(gw, fixtures, gwResults, avgPoints, forceRegen = false) {
  const ref = db.doc(`pressConference/gw${gw}`);
  const existing = await ref.get();
  const existingData = existing.exists ? existing.data() : null;
  const latestReady = findLatestReadyMatchdayFromFixtures(fixtures);
  if (!latestReady && !forceRegen) return false;
  const targetDate = latestReady || todayNPTServer();
  if (!forceRegen && existingData?.lastGeneratedForDate === targetDate) return false;

  const byPoints = [...gwResults].sort((a, b) => b.gwNetPoints - a.gwNetPoints);
  const winner = byPoints[0];
  const loser = byPoints[byPoints.length - 1];
  if (!winner || !loser) return false;

  const prompt = `You are a sports journalist covering "K&A Paid FPL", an office Fantasy Premier League mini-league. Write a funny post-match press conference for Gameweek ${gw}.

Two interview segments:
1. Winner: ${winner.teamName} (${winner.managerName}) with ${winner.gwNetPoints} net points
2. Loser: ${loser.teamName} (${loser.managerName}) with ${loser.gwNetPoints} net points (league avg ${Math.round(avgPoints)})

Each segment: 1 journalist question + 2-3 sentence manager answer. Plain text, no markdown.
Return ONLY valid JSON: { "winner": { "question": "...", "answer": "..." }, "loser": { "question": "...", "answer": "..." } }`;

  const text = await callOpenRouter(prompt, 450, "pressConference", forceRegen);
  const parsed = parseJsonFromAi(text);
  if (!parsed?.winner || !parsed?.loser) return false;

  await ref.set({
    gw,
    lastGeneratedForDate: targetDate,
    winner: {
      entryId: winner.entryId,
      teamName: winner.teamName,
      points: winner.gwNetPoints,
      ...parsed.winner,
    },
    loser: {
      entryId: loser.entryId,
      teamName: loser.teamName,
      points: loser.gwNetPoints,
      ...parsed.loser,
    },
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log(`Press Conference generated for GW${gw}`);
  return true;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
