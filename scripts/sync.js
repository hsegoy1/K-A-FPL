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
// Optional secondary fallback — if you ever add GEMINI_API_KEY to GitHub Secrets,
// sync.js automatically falls back to Gemini 2.5 Flash whenever OpenRouter's free pool
// is congested. Totally optional: works out of the box with OPENROUTER_API_KEY alone.
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";

// Preferred free chat models (priority order). At runtime, sync.js fetches OpenRouter's
// live /api/v1/models catalog to (1) drop retired slugs, (2) read each model's exact
// reasoning metadata so hidden thinking tokens never starve message.content, and
// (3) auto-discover new free chat models so this stays working even after catalog rotations.
const PREFERRED_FREE_MODELS = [
  "nvidia/nemotron-3.5-super-vl:free",
  "baidu/ernie-5.5-flash-preview:free",
  "nvidia/nemotron-3.5-lightning:free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
];

// Exclude non-chat utility models when auto-discovering free models from /api/v1/models
const EXCLUDED_MODEL_PATTERN = /embed|rerank|audio|voice|whisper|tts|decider|decision|content-safety|guard|moderation|safeguard|image-gen/i;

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

// Per-run smart model discovery + health tracking (avoids wasting daily quota on 429/retired slugs)
let openRouterCatalogCache = null; // { orderedIds: string[], metaById: Map<string, object> }
const runSkipModels = new Set();   // models that returned 429/404/402 during this run
let lastWorkingModel = null;       // proven healthy model from earlier in this same run

async function resolveOpenRouterFreeModels() {
  if (openRouterCatalogCache) return openRouterCatalogCache;
  const metaById = new Map();
  try {
    const res = await fetch("https://openrouter.ai/api/v1/models", {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok) {
      const payload = await res.json();
      const liveFree = (payload.data || []).filter((m) => {
        if (!m?.id || m.id === "openrouter/free") return false;
        const pIn = parseFloat(m.pricing?.prompt ?? "1");
        const pOut = parseFloat(m.pricing?.completion ?? "1");
        if (pIn !== 0 || pOut !== 0) return false;
        if (EXCLUDED_MODEL_PATTERN.test(m.id) || EXCLUDED_MODEL_PATTERN.test(m.name || "")) return false;
        if (m.expiration_date) {
          const expMs = new Date(m.expiration_date).getTime();
          if (!Number.isNaN(expMs) && expMs <= Date.now()) return false;
        }
        return true;
      });
      liveFree.forEach((m) => metaById.set(m.id, m));

      // 1. Keep preferred models that are confirmed live right now
      const preferredLive = PREFERRED_FREE_MODELS.filter((id) => metaById.has(id));

      // 2. Auto-discover up to 3 extra live free chat models (prefer non-mandatory-reasoning & big context)
      const preferredSet = new Set(preferredLive);
      const discoveredExtras = liveFree
        .filter((m) => !preferredSet.has(m.id) && (m.context_length || 0) >= 16000)
        .sort((a, b) => {
          const aMand = a.reasoning?.mandatory ? 1 : 0;
          const bMand = b.reasoning?.mandatory ? 1 : 0;
          if (aMand !== bMand) return aMand - bMand;
          return (b.context_length || 0) - (a.context_length || 0);
        })
        .slice(0, 3)
        .map((m) => m.id);

      const orderedIds = [...preferredLive, ...discoveredExtras, "openrouter/free"];
      console.log(`🔎 OpenRouter live free catalog: ${liveFree.length} chat models found; chain = [${orderedIds.join(", ")}]`);
      openRouterCatalogCache = { orderedIds, metaById };
      return openRouterCatalogCache;
    }
  } catch (err) {
    console.log(`⚠️  OpenRouter catalog discovery failed (${err.message}) — using static fallback list`);
  }
  openRouterCatalogCache = {
    orderedIds: [...PREFERRED_FREE_MODELS, "openrouter/free"],
    metaById,
  };
  return openRouterCatalogCache;
}

async function callGeminiDirect(prompt, maxTokens = 1000) {
  if (!GEMINI_API_KEY) return null;
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: `${prompt}\n\nIMPORTANT: Respond with ONLY the final requested output. Do not show your reasoning, thinking process, or meta-commentary.`,
              },
            ],
          },
        ],
        generationConfig: {
          maxOutputTokens: Math.max(maxTokens, 1200),
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) {
      console.log(`⚠️  Gemini direct fallback failed (${res.status})`);
      return null;
    }
    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || "")
      .join("")
      .trim();
    if (text && !REASONING_LEAK_PATTERN.test(text)) {
      console.log(`✅ AI succeeded via direct Gemini 2.5 Flash fallback`);
      return text;
    }
  } catch (err) {
    console.log(`⚠️  Gemini direct fallback errored: ${err.message}`);
  }
  return null;
}

async function callOpenRouter(prompt, maxTokens = 600, featureKey = "default", forceRegen = false) {
  if (!OPENROUTER_API_KEY && !GEMINI_API_KEY) {
    console.log(`⚠️  Neither OPENROUTER_API_KEY nor GEMINI_API_KEY set — skipping AI (${featureKey})`);
    return null;
  }
  const state = await getAiState();
  const cooldownUntil = state[featureKey]?.cooldownUntil || 0;
  if (!forceRegen && Date.now() < cooldownUntil) {
    const minsLeft = Math.ceil((cooldownUntil - Date.now()) / 60000);
    console.log(`⏳ AI (${featureKey}) in cooldown (${minsLeft}m left) — skipping`);
    return null;
  }

  if (OPENROUTER_API_KEY) {
    const { orderedIds, metaById } = await resolveOpenRouterFreeModels();

    // Put any model that already succeeded earlier in THIS run first to save quota & latency
    const baseChain = lastWorkingModel && orderedIds.includes(lastWorkingModel)
      ? [lastWorkingModel, ...orderedIds.filter((id) => id !== lastWorkingModel)]
      : orderedIds;

    // Limit attempts per feature call so one busy window never burns OpenRouter's 50/day cap
    const candidates = baseChain.filter((id) => !runSkipModels.has(id)).slice(0, 5);

    const sendReq = (model, bodyExtra) =>
      fetch("https://openrouter.ai/api/v1/chat/completions", {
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
          ...bodyExtra,
        }),
        signal: AbortSignal.timeout(25000),
      });

    for (const model of candidates) {
      try {
        const meta = metaById.get(model);
        const mandatoryReasoning = !!meta?.reasoning?.mandatory;

        // Metadata-aware reasoning control:
        // - If reasoning is optional: disable it so 100% of tokens go directly into message.content
        // - If reasoning is mandatory: cap effort to "low" with generous max_tokens so thinking never starves content
        let res;
        if (!mandatoryReasoning) {
          res = await sendReq(model, {
            max_tokens: Math.max(maxTokens, 1200),
            reasoning: { enabled: false },
          });
          // Defensive retry if a model rejects reasoning.enabled=false with HTTP 400
          if (res.status === 400) {
            res = await sendReq(model, {
              max_tokens: Math.max(maxTokens * 5, 3200),
              reasoning: { effort: "low", exclude: true },
            });
          }
        } else {
          res = await sendReq(model, {
            max_tokens: Math.max(maxTokens * 5, 3200),
            reasoning: { effort: "low", exclude: true },
          });
        }

        if (!res.ok) {
          console.log(`⚠️  OpenRouter (${model}) failed (${res.status}) — trying next model`);
          // Circuit-break rate-limited or missing models for the rest of this sync run
          if (res.status === 429 || res.status === 404 || res.status === 402) {
            runSkipModels.add(model);
          }
          continue;
        }

        const data = await res.json();
        const choice = data.choices?.[0];
        let text = choice?.message?.content?.trim();

        // If a reasoning model still hit length with empty content on first try, skip cleanly
        if (!text) {
          console.log(
            `⚠️  OpenRouter (${model}) returned empty content (finish=${choice?.finish_reason || "unknown"}) — trying next model`
          );
          continue;
        }
        if (REASONING_LEAK_PATTERN.test(text)) {
          console.log(`⚠️  OpenRouter (${model}) leaked reasoning trace — rejecting`);
          continue;
        }

        lastWorkingModel = model;
        await setAiCooldown(featureKey, 0);
        console.log(`✅ AI (${featureKey}) succeeded via ${model}`);
        return text;
      } catch (err) {
        console.log(`⚠️  OpenRouter (${model}) errored: ${err.message} — trying next model`);
      }
    }
  }

  // Optional direct Gemini fallback if GEMINI_API_KEY secret is configured
  const geminiText = await callGeminiDirect(prompt, maxTokens);
  if (geminiText) {
    await setAiCooldown(featureKey, 0);
    return geminiText;
  }

  console.log(`⚠️  All AI models failed for ${featureKey} — backing off 60m`);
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

  // 1d. Current & next deadlines (prevDeadline powers the animated Grim Reaper deadline progress bar)
  const nextEvent = events.find((e) => e.is_next) || events.find((e) => !e.finished);
  const nextDeadline = nextEvent ? nextEvent.deadline_time : null;
  const prevDeadline = targetEvent ? targetEvent.deadline_time : null;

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
  // Pre-generate nextEvent on a subsequent tick when weatherTargetGw didn't already run AI
  if (!fixtureWeatherDone && nextEvent && nextEvent.id !== weatherTargetGw && nextGwFixtures.length > 0) {
    const fwState = (await getAiState()).fixtureWeather;
    const inCooldown = !forceFixtureWeather && Date.now() < (fwState?.cooldownUntil || 0);
    if (!inCooldown) {
      await generateFixtureInsightsIfNeeded(
        nextEvent.id,
        nextGwFixtures,
        clubContext,
        teamStrength,
        forceFixtureWeather
      );
    }
  }

  if (!gw || gwResults.length === 0) {
    await commitLeagueMeta({
      leagueName,
      gw,
      isFinal,
      allMatchesFinished,
      partialSync,
      nextDeadline,
      prevDeadline,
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

  // 8. AI Content Generation (16-Charge FPL Court + Shared Storyline Dossier for Autopsy, Press Conf & Micro Banter)
  const gwSafelyDone = checkGwSafelyDoneForAI(currentGwFixtures, eventStatus);
  let autopsyDone = false;
  let fplCourtDone = false;
  let pressConfDone = false;
  let microBanterDone = false;

  // Fetch lightweight context once for Court & Dossier (managerClubs, past fplCourt docs, prizeConfig, ghostTeams)
  const [clubsSnap, pastCourtSnap, prizeCfgSnap, ghostGwSnap] = await Promise.all([
    db.collection("managerClubs").get().catch(() => ({ docs: [] })),
    db.collection("fplCourt").get().catch(() => ({ docs: [] })),
    db.doc("adminConfig/prize").get().catch(() => ({ exists: false })),
    db.doc(`ghostTeams/gw${gw}`).get().catch(() => ({ exists: false })),
  ]);
  const managerClubsMap = {};
  clubsSnap.docs.forEach((d) => {
    managerClubsMap[d.id] = d.data().club;
  });
  const pastCourtByGw = {};
  pastCourtSnap.docs.forEach((d) => {
    const data = d.data();
    if (data?.gw && data.gw < gw) pastCourtByGw[data.gw] = data;
  });
  const prizeCfg = prizeCfgSnap.exists ? prizeCfgSnap.data() : {};
  const ghostGwData = ghostGwSnap.exists ? ghostGwSnap.data() : null;

  // Scan all 16 charges across the league first so both Court & Autopsy can coordinate cleanly
  const courtScan = scanFplCourtCrimes({
    gw,
    gwResults,
    gwSquadsRollup,
    gwSquadFullByEntry,
    gwTransfersRollup,
    managerHistoryMap,
    managerClubsMap,
    livePointsByElement,
    liveStatsByElement,
    currentGwFixtures,
    players,
    playersMeta,
    teamsById,
    ownershipCount,
    avgNetPoints,
    topNetScore,
    ghostGwData,
    pastCourtByGw,
    dnaMap,
    fplIQMap,
  });

  // Build one rich Weekly Storyline Dossier shared by Autopsy, Press Conference, and Micro Banter
  const dossier = buildWeeklyStorylineDossier({
    gw,
    gwResults,
    gwWinnersNet,
    gwLoser,
    biggestBench,
    mostHits,
    mostCaptained,
    avgNetPoints,
    topNetScore,
    gwSquadsRollup,
    gwSquadFullByEntry,
    gwTransfersRollup,
    managerHistoryMap,
    livePointsByElement,
    playersMeta,
    dnaMap,
    fplIQMap,
    prizeCfg,
    courtScan,
  });

  fplCourtDone = await generateFplCourtIfNeeded(
    gw,
    currentGwFixtures,
    courtScan,
    dossier,
    forceFplCourt
  );

  if (isFinal || gwSafelyDone || forceAutopsy) {
    autopsyDone = await generateAutopsyIfNeeded(gw, dossier, forceAutopsy);
  } else {
    console.log(`Autopsy GW${gw}: waiting for matches + bonus to settle`);
  }

  pressConfDone = await generatePressConferenceIfNeeded(
    gw,
    currentGwFixtures,
    dossier,
    forcePressConf
  );
  microBanterDone = await generateMicroBanterIfNeeded(
    gw,
    currentGwFixtures,
    dossier,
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
    prevDeadline,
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
  prevDeadline,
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
    prevDeadline: prevDeadline || null,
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

// Full-coverage 5-tier Fixture Weather model (100% of fixtures classified into hot|upset|cold|storm|mild)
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

    const strRatio = (hStr.attackHome / Math.max(aStr.defenceAway, 800)) + (aStr.attackAway / Math.max(hStr.defenceHome, 800));
    const expGoals = ((hGpg + aGapg) / 2 + (aGpg + hGapg) / 2) * 0.65 + (strRatio * 1.35) * 0.35;
    const mismatch = hStr.overallHome - aStr.overallAway;
    const absCount = (hCtx?.absentees?.length || 0) + (aCtx?.absentees?.length || 0);
    return { f, expGoals, mismatch, absCount };
  });

  const sortedByGoals = [...scored].sort((a, b) => b.expGoals - a.expGoals);
  const topHotIds = new Set(sortedByGoals.slice(0, Math.min(3, scored.length)).map((x) => x.f.id));
  const topColdIds = new Set(sortedByGoals.slice(-Math.min(2, scored.length)).map((x) => x.f.id));

  const out = {};
  for (const x of scored) {
    const hForm = (clubContext[x.f.home]?.matches || []).slice(-5).map((m) => m.res).join("") || "—";
    const aForm = (clubContext[x.f.away]?.matches || []).slice(-5).map((m) => m.res).join("") || "—";
    let tag = "mild";
    let label = "Tactical clash";
    if (x.mismatch < -55) {
      tag = "upset";
      label = "Upset alert";
    } else if (topHotIds.has(x.f.id) || Math.abs(x.mismatch) > 160) {
      tag = "hot";
      label = Math.abs(x.mismatch) > 160 ? "Mismatch / goals" : "Goal fest";
    } else if (topColdIds.has(x.f.id)) {
      tag = "cold";
      label = "Cagey / CS watch";
    } else if (x.absCount >= 3) {
      tag = "storm";
      label = "Injury / chaos watch";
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
  if (!forceRegen && existing.exists && existing.data()?.generatedDate === today && existing.data()?.source === "ai" && existing.data()?.v2AllTagged) {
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
For EVERY single fixture below, classify its FPL weather tag and write a crisp 1-2 sentence FPL preview referencing real momentum, injuries, or attacking/defensive trends from the data given.

Rules for "tag" (classify EVERY fixture into one of these 5 — aim for a realistic mix across the slate):
- "hot": high-scoring goal fest or heavy attacking mismatch
- "upset": away side or underdog has clear momentum/injury edge over home side
- "cold": tight, low-scoring clean-sheet battle
- "storm": injury-hit or volatile/unpredictable swing match
- "mild": evenly matched tactical battle

Fixtures:
${matchSummaries.join("\n\n")}

Return ONLY valid JSON:
{
  "fixtures": {
    "<fixtureId>": { "tag": "hot|upset|cold|storm|mild", "label": "2-4 word tag label", "blurb": "1-2 punchy sentences for FPL managers" }
  }
}`;

  const text = await callOpenRouter(prompt, 1250, "fixtureWeather", forceRegen);
  const parsed = parseJsonFromAi(text);

  if (parsed?.fixtures && typeof parsed.fixtures === "object") {
    const merged = {};
    const validTags = ["hot", "upset", "cold", "storm", "mild"];
    const defaultLabels = {
      hot: "Goal fest",
      upset: "Upset alert",
      cold: "Cagey / CS watch",
      storm: "Injury / chaos watch",
      mild: "Tactical clash",
    };

    for (const f of upcoming) {
      const fb = fallback[f.id] || {};
      const aiItem = parsed.fixtures[String(f.id)] || parsed.fixtures[f.id];
      const tag = validTags.includes(aiItem?.tag) ? aiItem.tag : (fb.tag || "mild");
      merged[f.id] = {
        tag,
        label: (aiItem?.label && String(aiItem.label).trim()) || defaultLabels[tag],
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
      v2AllTagged: true,
      fixtures: merged,
      generatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`Fixture Insights GW${targetGw} generated via AI (${upcoming.length}/${upcoming.length} classified)`);
    return true;
  }

  // Write/refresh stats fallback if nothing exists yet or if old v1 stats doc needs full 5-tier upgrade
  if (!existing.exists || (existing.data()?.source !== "ai" && !existing.data()?.v2StatsTagged)) {
    await ref.set({
      gw: targetGw,
      generatedDate: today,
      source: "stats",
      v2StatsTagged: true,
      fixtures: fallback,
      generatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`Fixture Insights GW${targetGw} saved using calibrated 5-tier stats fallback`);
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

// ---------- AI Voice Guide, 16-Charge FPL Court Scanner & Weekly Storyline Dossier ----------
const SAVAGE_VOICE_GUIDE = `STYLE & TONE RULES (CRITICAL):
- Voice: Dry, deadpan, razor-sharp British football journalism meets ruthless office-chat banter.
- Be subtly savage: mock ONLY bad FPL decisions, hubris, panic transfers, chip blunders, and embarrassing numbers. NEVER make personal, mean-spirited, or offensive attacks about a manager's real life or character.
- Use clinical understatement, irony, and backhanded compliments — let the raw numbers do the damage rather than shouting.
- HARD CLICHE BANLIST — NEVER use any of these phrases: "What a week", "rollercoaster", "buckle up", "absolute scenes", "spare a thought", "only time will tell", "in the world of FPL", "wild ride", "on the edge of our seats", "anything can happen", "fickle game".
- Avoid exclamation-mark spam (max 1 exclamation mark in the entire response, ideally 0).
- Ground EVERY claim strictly in the provided facts — never invent scores, players, transfers, or injuries.`;

function scanFplCourtCrimes({
  gw,
  gwResults,
  gwSquadsRollup,
  gwSquadFullByEntry,
  gwTransfersRollup,
  managerHistoryMap,
  managerClubsMap,
  livePointsByElement,
  liveStatsByElement,
  currentGwFixtures,
  players,
  playersMeta,
  teamsById,
  ownershipCount,
  avgNetPoints,
  topNetScore,
  ghostGwData,
  pastCourtByGw,
  dnaMap,
  fplIQMap,
}) {
  if (!gwResults || gwResults.length === 0) return null;

  const byNet = [...gwResults].sort((a, b) => b.gwNetPoints - a.gwNetPoints);
  const gwRankByEntry = {};
  byNet.forEach((r, i) => {
    gwRankByEntry[r.entryId] = i + 1;
  });

  // Previous GW net rankings & overall #1
  const prevGwScores = [];
  let prevOverallLeader = null;
  if (gw > 1) {
    Object.values(managerHistoryMap).forEach((m) => {
      const ph = m.fullHistory.find((h) => h.gw === gw - 1);
      if (ph) prevGwScores.push({ entryId: m.entryId, net: ph.netPoints ?? ph.points, total: ph.totalPoints, leagueRank: ph.leagueRank });
    });
    prevGwScores.sort((a, b) => b.net - a.net);
    const prevTopTotal = [...prevGwScores].sort((a, b) => b.total - a.total)[0];
    prevOverallLeader = prevTopTotal?.entryId ?? null;
  }
  const prevGwTop3 = new Set(prevGwScores.slice(0, 3).map((x) => x.entryId));

  // Template captain (most captained by element ID)
  const capCounts = {};
  Object.values(gwSquadsRollup).forEach((sq) => {
    if (sq.captain) capCounts[sq.captain] = (capCounts[sq.captain] || 0) + 1;
  });
  const topCapEntry = Object.entries(capCounts).sort((a, b) => b[1] - a[1])[0];
  const templateCapId = topCapEntry ? parseInt(topCapEntry[0], 10) : null;
  const templateCapPts = templateCapId != null ? (livePointsByElement[templateCapId] || 0) : 0;

  // Club goals conceded & finished status in this GW (for Triple-Up Demolition & Zombie Management)
  const clubConceded = {};
  const clubFinished = {};
  const clubLost = {};
  (currentGwFixtures || []).forEach((f) => {
    if (!f.finished) return;
    clubFinished[f.home] = true;
    clubFinished[f.away] = true;
    clubConceded[f.home] = (clubConceded[f.home] || 0) + (f.awayScore || 0);
    clubConceded[f.away] = (clubConceded[f.away] || 0) + (f.homeScore || 0);
    if ((f.homeScore || 0) < (f.awayScore || 0)) clubLost[f.home] = true;
    if ((f.awayScore || 0) < (f.homeScore || 0)) clubLost[f.away] = true;
  });

  // Repeat-offender counts + last GW winning charge (for variety damping)
  const priorIndictmentsByEntry = {};
  Object.values(pastCourtByGw || {}).forEach((c) => {
    const id = c?.defendant?.entryId;
    if (id != null) priorIndictmentsByEntry[id] = (priorIndictmentsByEntry[id] || 0) + 1;
  });
  const lastGwChargeId = pastCourtByGw?.[gw - 1]?.chargeId || null;

  const candidates = [];
  const pushCrime = (r, chargeId, chargeEmoji, chargeTitle, rawSeverity, shortCrime, exhibits) => {
    const damped = chargeId === lastGwChargeId ? rawSeverity * 0.75 : rawSeverity;
    const prior = priorIndictmentsByEntry[r.entryId] || 0;
    candidates.push({
      entryId: r.entryId,
      teamName: r.teamName,
      managerName: r.managerName,
      gwNetPoints: r.gwNetPoints,
      gwGrossPoints: r.gwPoints,
      chargeId,
      chargeEmoji,
      chargeTitle,
      severity: Math.round(damped * 10) / 10,
      crime: shortCrime,
      exhibits: exhibits.filter(Boolean).slice(0, 3),
      priorIndictments: prior,
      dna: dnaMap?.[r.entryId]?.archetype || null,
      iq: fplIQMap?.[r.entryId]?.iq ?? null,
    });
  };

  const nManagers = gwResults.length;

  for (const r of gwResults) {
    const id = r.entryId;
    const sq = gwSquadFullByEntry[id];
    const sqRoll = gwSquadsRollup[id];
    const mgrHist = managerHistoryMap[id]?.fullHistory || [];
    const curH = mgrHist.find((h) => h.gw === gw) || {};
    const prevH = mgrHist.find((h) => h.gw === gw - 1) || null;
    const gwRank = gwRankByEntry[id] || nManagers;
    const starting = sq?.starting || [];
    const bench = sq?.bench || [];
    const chip = sq?.chip || null;

    // 1. Financial Self-Harm: hit literally cost them the ₹500 GW win
    if (r.transferCost > 0 && r.gwPoints >= topNetScore && r.gwNetPoints < topNetScore) {
      const margin = topNetScore - r.gwNetPoints;
      pushCrime(
        r,
        "financial_self_harm",
        "💸",
        "Financial Self-Harm",
        96 + r.transferCost,
        `Took a -${r.transferCost} hit that literally cost them the ₹500 GW${gw} payout`,
        [
          `Scored ${r.gwPoints} gross points (enough to ${r.gwPoints > topNetScore ? "win outright" : "share the ₹500 pot"})`,
          `Self-inflicted -${r.transferCost} hit dropped their net score to ${r.gwNetPoints}, missing cash by ${margin} pt${margin === 1 ? "" : "s"}`,
          `Paid real transfer points to hand someone else ₹500`,
        ]
      );
    }

    // 2. Reckless Hit-and-Run
    if (r.transferCost >= 8 && r.gwNetPoints < avgNetPoints) {
      const deficit = Math.round((avgNetPoints - r.gwNetPoints) * 10) / 10;
      pushCrime(
        r,
        "reckless_hit_and_run",
        "🚗",
        "Reckless Hit-and-Run",
        55 + r.transferCost * 2 + deficit * 0.8,
        `Burned -${r.transferCost} on transfers only to finish ${deficit} pts below league average`,
        [
          `Paid -${r.transferCost} across ${r.transfers} transfer${r.transfers === 1 ? "" : "s"}`,
          `Finished with ${r.gwNetPoints} net pts (league average: ${Math.round(avgNetPoints)}, GW rank #${gwRank}/${nManagers})`,
          curH.leagueRank && prevH?.leagueRank ? `League table move: #${prevH.leagueRank} → #${curH.leagueRank}` : null,
        ]
      );
    }

    // 3. First-Degree Transfer Malpractice (even on free transfer, non-WC/FH)
    if (sq && chip !== "wildcard" && chip !== "freehit" && (sq.transfersIn || []).length > 0) {
      let worstSwap = null;
      sq.transfersIn.forEach((inT, i) => {
        const outT = sq.transfersOut?.[i];
        if (!outT) return;
        const inPts = livePointsByElement[inT.element] || 0;
        const outPts = livePointsByElement[outT.element] || 0;
        const delta = inPts - outPts;
        if (!worstSwap || delta < worstSwap.delta) {
          worstSwap = {
            inName: playersMeta[inT.element]?.n || "Unknown",
            outName: playersMeta[outT.element]?.n || "Unknown",
            inPts,
            outPts,
            delta,
          };
        }
      });
      if (worstSwap && worstSwap.delta <= -10) {
        const hitStr = r.transferCost > 0 ? ` (and paid a -${r.transferCost} hit to do it)` : "";
        pushCrime(
          r,
          "transfer_malpractice",
          "🔪",
          "First-Degree Transfer Malpractice",
          54 + Math.abs(worstSwap.delta) * 2 + (r.transferCost > 0 ? 10 : 0),
          `Sold ${worstSwap.outName} (${worstSwap.outPts} pts) for ${worstSwap.inName} (${worstSwap.inPts} pts) — a ${worstSwap.delta} pt swing`,
          [
            `Dropped ${worstSwap.outName} right before a ${worstSwap.outPts}-point haul`,
            `Replacement ${worstSwap.inName} returned ${worstSwap.inPts} pt${worstSwap.inPts === 1 ? "" : "s"}${hitStr}`,
            `Finished GW${gw} on ${r.gwNetPoints} net pts (rank #${gwRank}/${nManagers})`,
          ]
        );
      }
    }

    // 4. War Chest Hoarding (£4.0m+ unspent in bank while finishing bottom 10)
    if ((curH.bank || 0) >= 40 && gwRank > Math.max(5, nManagers - 10)) {
      const bankM = (curH.bank / 10).toFixed(1);
      pushCrime(
        r,
        "war_chest_hoarding",
        "🏦",
        "War Chest Hoarding",
        46 + (curH.bank - 35) * 0.7 + Math.max(0, avgNetPoints - r.gwNetPoints) * 0.6,
        `Hoarded £${bankM}m unused in the bank while finishing #${gwRank}/${nManagers} this GW`,
        [
          `Left £${bankM}m sitting idle in the bank instead of upgrading the XI`,
          `Posted ${r.gwNetPoints} net pts (league average: ${Math.round(avgNetPoints)})`,
          `GW${gw} rank: #${gwRank} out of ${nManagers}`,
        ]
      );
    }

    // 5. Compulsive Tinkering (hits in 2+ consecutive GWs while underperforming)
    if (gw >= 2 && r.transferCost > 0 && (prevH?.transferCost || 0) > 0 && r.gwNetPoints < avgNetPoints) {
      let streak = 0;
      let streakCost = 0;
      for (let g = gw; g >= 1; g--) {
        const hh = mgrHist.find((x) => x.gw === g);
        if (hh && (hh.transferCost || 0) > 0) {
          streak++;
          streakCost += hh.transferCost;
        } else break;
      }
      if (streak >= 2) {
        pushCrime(
          r,
          "compulsive_tinkering",
          "🔄",
          "Compulsive Tinkering",
          50 + streak * 8 + streakCost * 1.2,
          `Took hits in ${streak} straight gameweeks (-${streakCost} pts burned) and still finished below average`,
          [
            `Hit streak: ${streak} consecutive GWs with minus points (-${streakCost} total)`,
            `GW${gw} score: ${r.gwNetPoints} net pts vs ${Math.round(avgNetPoints)} league average`,
            `Total hits burned all season: -${mgrHist.reduce((s, h) => s + (h.transferCost || 0), 0)} pts`,
          ]
        );
      }
    }

    // 6. Armband Negligence
    if (starting.length > 0) {
      const capPick = starting.find((p) => p.isCaptain) || starting[0];
      const capPts = capPick?.pts ?? 0;
      const capName = playersMeta[capPick?.element]?.n || "Captain";
      const bestStarter = starting.reduce((b, p) => (!b || (p.pts ?? 0) > (b.pts ?? 0) ? p : b), null);
      const bestName = playersMeta[bestStarter?.element]?.n || "Starter";
      const capGap = (bestStarter?.pts ?? 0) - capPts;

      if (capPts <= 2 && capGap >= 12) {
        const mult = Math.max(1, (capPick?.multiplier || 2) - 1);
        pushCrime(
          r,
          "armband_negligence",
          "🪖",
          "Armband Negligence",
          52 + capGap * 1.8 * mult,
          `Captained ${capName} (${capPts} pts) while ${bestName} sat in the same XI with ${bestStarter.pts} pts`,
          [
            `Captain ${capName} delivered ${capPts} raw pt${capPts === 1 ? "" : "s"}`,
            `Own starter ${bestName} hauled ${bestStarter.pts} pts — leaving ${capGap * mult} armband pts on the table`,
            `Net score: ${r.gwNetPoints} pts (league average: ${Math.round(avgNetPoints)})`,
          ]
        );
      } else if (templateCapId != null && capPick?.element !== templateCapId && capPts <= 3 && templateCapPts >= 11) {
        const tplName = playersMeta[templateCapId]?.n || "Template Captain";
        pushCrime(
          r,
          "armband_negligence",
          "🪖",
          "Contrarian Armband Hubris",
          48 + (templateCapPts - capPts) * 1.8,
          `Tried to outsmart the room by captaining ${capName} (${capPts}) while ${tplName} hauled ${templateCapPts}`,
          [
            `Ignored ${tplName} (${templateCapPts} pts, captained by ${topCapEntry[1]} managers)`,
            `Handed the armband to ${capName} for a heroic ${capPts} raw pts`,
            `Finished GW${gw} on ${r.gwNetPoints} net pts (rank #${gwRank}/${nManagers})`,
          ]
        );
      }
    }

    // 7. Bench Imprisonment (true formation-legal optimal bench gain >= 10, skips Bench Boost)
    if (sq && chip !== "bboost") {
      const optGain = computeOptimalBenchGain(starting, bench, players, (p) => p.pts ?? 0, chip);
      if (optGain >= 10) {
        const bestBench = [...bench].sort((a, b) => (b.pts ?? 0) - (a.pts ?? 0))[0];
        const bbName = playersMeta[bestBench?.element]?.n || "Bench player";
        pushCrime(
          r,
          "bench_imprisonment",
          "🪑",
          "Bench Imprisonment",
          48 + optGain * 2.1,
          `Left ${optGain} formation-legal points rotting on the bench (led by ${bbName}'s ${bestBench?.pts ?? 0} pts)`,
          [
            `Optimal XI would have added +${optGain} net points without breaking FPL formation rules`,
            `Star inmate: ${bbName} scored ${bestBench?.pts ?? 0} pts watching from the bench`,
            `Actual score: ${r.gwNetPoints} net pts (could have been ${r.gwNetPoints + optGain})`,
          ]
        );
      }
    }

    // 8. Bench-Order Malpractice (auto-sub brought in <=2 pts while Bench #2/#3 had 8+)
    if (sq && chip !== "bboost" && bench.length >= 2) {
      const subbedIn = starting.find((p) => p.autoSubIn && (p.pts ?? 0) <= 2);
      const strandedBig = bench.find((p) => !p.autoSubOut && (p.pts ?? 0) >= 8);
      if (subbedIn && strandedBig) {
        const inN = playersMeta[subbedIn.element]?.n || "Sub";
        const strN = playersMeta[strandedBig.element]?.n || "Bench";
        pushCrime(
          r,
          "bench_order_malpractice",
          "📋",
          "Bench-Order Malpractice",
          54 + ((strandedBig.pts ?? 0) - (subbedIn.pts ?? 0)) * 2.2,
          `Ordered ${inN} (${subbedIn.pts} pts) ahead of ${strN} (${strandedBig.pts} pts) on the bench`,
          [
            `Auto-sub pulled in ${inN} for ${subbedIn.pts} pt${subbedIn.pts === 1 ? "" : "s"}`,
            `${strN} sat right behind on the bench with ${strandedBig.pts} pts`,
            `Wrong bench order cost ${(strandedBig.pts ?? 0) - (subbedIn.pts ?? 0)} free points`,
          ]
        );
      }
    }

    // 9. Goalkeeper Roulette Failure (benched GKP outscored starting GKP by 7+ pts)
    if (sq && chip !== "bboost") {
      const startGk = starting.find((p) => players.get(p.element)?.element_type === 1);
      const benchGk = bench.find((p) => players.get(p.element)?.element_type === 1);
      if (startGk && benchGk && (benchGk.pts ?? 0) - (startGk.pts ?? 0) >= 7) {
        const diff = (benchGk.pts ?? 0) - (startGk.pts ?? 0);
        pushCrime(
          r,
          "goalkeeper_roulette",
          "🧤",
          "Goalkeeper Roulette Failure",
          50 + diff * 2.5,
          `Started ${playersMeta[startGk.element]?.n} (${startGk.pts}) over benched ${playersMeta[benchGk.element]?.n} (${benchGk.pts})`,
          [
            `Starting keeper ${playersMeta[startGk.element]?.n}: ${startGk.pts} pts`,
            `Benched keeper ${playersMeta[benchGk.element]?.n}: ${benchGk.pts} pts (+${diff} swing)`,
            `Finished GW${gw} on ${r.gwNetPoints} net pts`,
          ]
        );
      }
    }

    // 10. Zombie Management (2+ zero-min finished starters + 0 transfers for 2+ straight GWs)
    if (gw >= 2 && r.transfers === 0 && (prevH?.transfers ?? 1) === 0 && starting.length > 0) {
      const deadStarters = starting.filter((p) => {
        const teamCode = playersMeta[p.element]?.team;
        return clubFinished[teamCode] && (liveStatsByElement[p.element]?.minutes ?? 0) === 0;
      });
      if (deadStarters.length >= 2) {
        const names = deadStarters.slice(0, 3).map((p) => playersMeta[p.element]?.n || "Unknown").join(", ");
        pushCrime(
          r,
          "zombie_management",
          "🚑",
          "Zombie Management",
          52 + deadStarters.length * 10,
          `Fielded ${deadStarters.length} non-playing starters (${names}) while making 0 transfers for 2+ straight weeks`,
          [
            `Zero transfers made in GW${gw - 1} and GW${gw}`,
            `${deadStarters.length} starters logged 0 minutes: ${names}`,
            `Net score: ${r.gwNetPoints} pts (league average: ${Math.round(avgNetPoints)})`,
          ]
        );
      }
    }

    // 11. Chip Arson
    if (chip && sq) {
      if (chip === "3xc") {
        const capPick = starting.find((p) => p.isCaptain) || starting[0];
        const rawPts = capPick?.pts ?? 0;
        if (rawPts <= 3) {
          pushCrime(
            r,
            "chip_arson",
            "🔥",
            "Chip Arson (Triple Captain)",
            78 + (4 - rawPts) * 6,
            `Burned Triple Captain on ${playersMeta[capPick?.element]?.n || "Captain"} for ${rawPts} raw pts (${rawPts * 3} total)`,
            [
              `Activated Triple Captain on ${playersMeta[capPick?.element]?.n || "Captain"}`,
              `Return: ${rawPts} raw pts — the chip itself added a grand total of +${rawPts} extra pts`,
              `Finished GW${gw} on ${r.gwNetPoints} net pts`,
            ]
          );
        }
      } else if (chip === "bboost") {
        const bbSum = bench.reduce((s, p) => s + (p.pts ?? 0), 0);
        if (bbSum <= 5) {
          pushCrime(
            r,
            "chip_arson",
            "🔥",
            "Chip Arson (Bench Boost)",
            76 + (6 - bbSum) * 4,
            `Popped Bench Boost for a combined ${bbSum} points across all 4 bench players`,
            [
              `Activated Bench Boost in GW${gw}`,
              `All 4 bench players combined for ${bbSum} pts total`,
              `Finished GW${gw} on ${r.gwNetPoints} net pts (avg: ${Math.round(avgNetPoints)})`,
            ]
          );
        }
      } else if ((chip === "wildcard" || chip === "freehit") && r.gwNetPoints <= avgNetPoints - 8) {
        const deficit = Math.round((avgNetPoints - r.gwNetPoints) * 10) / 10;
        const label = chip === "wildcard" ? "Wildcard" : "Free Hit";
        pushCrime(
          r,
          "chip_arson",
          "🔥",
          `Chip Arson (${label})`,
          68 + deficit * 1.6,
          `Hand-picked a brand new ${label} squad only to finish ${deficit} pts below the league average`,
          [
            `Played ${label} with complete freedom over all 15 slots`,
            `Scored ${r.gwNetPoints} net pts vs ${Math.round(avgNetPoints)} league average (GW rank #${gwRank}/${nManagers})`,
            `Outscored by managers who didn't even make a transfer`,
          ]
        );
      }
    }

    // 12. Triple-Up Demolition (3 starters from same club that conceded 3+ goals & returned < 6 combined pts)
    if (starting.length > 0) {
      const byClub = {};
      starting.forEach((p) => {
        const c = playersMeta[p.element]?.team;
        if (c) (byClub[c] = byClub[c] || []).push(p);
      });
      for (const [clubCode, list] of Object.entries(byClub)) {
        const combinedPts = list.reduce((s, p) => s + (p.pts ?? 0), 0);
        if (list.length >= 3 && (clubConceded[clubCode] || 0) >= 3 && combinedPts < 6) {
          const names = list.map((p) => `${playersMeta[p.element]?.n} (${p.pts})`).join(", ");
          pushCrime(
            r,
            "triple_up_demolition",
            "💥",
            "Triple-Up Demolition",
            58 + (6 - combinedPts) * 4 + (clubConceded[clubCode] || 0) * 2,
            `Tripled up on ${clubCode} (${clubConceded[clubCode]} conceded) for ${combinedPts} combined pts`,
            [
              `Started 3 ${clubCode} players: ${names}`,
              `${clubCode} shipped ${clubConceded[clubCode]} goals in GW${gw}`,
              `Total return across 3 starting spots: ${combinedPts} raw pts`,
            ]
          );
          break;
        }
      }
    }

    // 13. Blind Club Loyalty / Homering (using managerClubs)
    const favClub = managerClubsMap[String(id)];
    if (favClub && starting.length > 0) {
      const favStarters = starting.filter((p) => playersMeta[p.element]?.team === favClub);
      const capPick = starting.find((p) => p.isCaptain);
      const capIsFav = capPick && playersMeta[capPick.element]?.team === favClub;
      if (capIsFav && (capPick.pts ?? 0) <= 3 && r.gwNetPoints < avgNetPoints) {
        pushCrime(
          r,
          "blind_club_loyalty",
          "❤️",
          "Blind Club Loyalty (Homering)",
          56 + (avgNetPoints - r.gwNetPoints) * 1.1,
          `Let heart overrule head — captained ${playersMeta[capPick.element]?.n} from their own beloved ${favClub} for ${capPick.pts} pts`,
          [
            `Favourite club on profile: ${favClub}`,
            `Captained ${favClub}'s ${playersMeta[capPick.element]?.n} for ${capPick.pts} raw pts`,
            `Finished on ${r.gwNetPoints} net pts (below ${Math.round(avgNetPoints)} league avg)`,
          ]
        );
      } else if (favStarters.length >= 2 && clubLost[favClub]) {
        const avgFav = favStarters.reduce((s, p) => s + (p.pts ?? 0), 0) / favStarters.length;
        if (avgFav <= 2.5 && r.gwNetPoints < avgNetPoints) {
          const names = favStarters.map((p) => `${playersMeta[p.element]?.n} (${p.pts})`).join(", ");
          pushCrime(
            r,
            "blind_club_loyalty",
            "❤️",
            "Blind Club Loyalty (Homering)",
            50 + favStarters.length * 6 + (avgNetPoints - r.gwNetPoints) * 0.7,
            `Stacked ${favStarters.length} ${favClub} players out of pure fandom as ${favClub} lost`,
            [
              `Favourite club on profile: ${favClub}`,
              `Started ${names} — averaging ${avgFav.toFixed(1)} pts each`,
              `Finished GW${gw} on ${r.gwNetPoints} net pts`,
            ]
          );
        }
      }
    }

    // 14. Harbouring a Fugitive (started or captained a negative-point player)
    if (starting.length > 0) {
      const fugitive = [...starting].sort((a, b) => (a.pts ?? 0) - (b.pts ?? 0))[0];
      if (fugitive && (fugitive.pts ?? 0) < 0) {
        const fName = playersMeta[fugitive.element]?.n || "Player";
        const fStats = liveStatsByElement[fugitive.element] || {};
        const reasons = [
          fStats.redCards ? "red card" : null,
          fStats.ownGoals ? "own goal" : null,
          fStats.penMissed ? "missed penalty" : null,
          fStats.goalsConceded >= 4 ? `${fStats.goalsConceded} goals conceded` : null,
        ].filter(Boolean);
        const mult = fugitive.isCaptain ? (fugitive.multiplier || 2) : 1;
        pushCrime(
          r,
          "harbouring_fugitive",
          "🟥",
          "Harbouring a Fugitive",
          54 + Math.abs(fugitive.pts * mult) * 9 + (fugitive.isCaptain ? 20 : 0),
          `${fugitive.isCaptain ? "Captained" : "Started"} ${fName} for ${fugitive.pts * mult} points${reasons.length ? ` (${reasons.join(", ")})` : ""}`,
          [
            `${fName} actively subtracted ${Math.abs(fugitive.pts * mult)} pts from their score${reasons.length ? ` via ${reasons.join(" + ")}` : ""}`,
            fugitive.isCaptain ? `Handed the armband to a negative scorer (${mult}x damage)` : `Started ahead of bench options who stayed positive`,
            `Finished GW${gw} on ${r.gwNetPoints} net pts`,
          ]
        );
      }
    }

    // 15. Public Bottling / Winner's Hangover
    if (prevH?.leagueRank != null && curH.leagueRank != null) {
      const rankDrop = curH.leagueRank - prevH.leagueRank;
      const lostFirst = prevOverallLeader === id && curH.leagueRank > 1;
      const hangover = prevGwTop3.has(id) && gwRank > Math.max(5, nManagers - 5);
      if (lostFirst) {
        pushCrime(
          r,
          "public_bottling",
          "📉",
          "Surrendering the Throne",
          66 + rankDrop * 4,
          `Bottled #1 overall with a ${r.gwNetPoints}-point showing (dropped to #${curH.leagueRank})`,
          [
            `Entered GW${gw} sitting #1 overall`,
            `Scored ${r.gwNetPoints} net pts (league average: ${Math.round(avgNetPoints)})`,
            `Slipped from #1 to #${curH.leagueRank} in the standings`,
          ]
        );
      } else if (hangover) {
        pushCrime(
          r,
          "public_bottling",
          "📉",
          "Winner's Hangover",
          60 + (avgNetPoints - r.gwNetPoints),
          `Went from GW${gw - 1} Top 3 (${prevH.netPoints ?? prevH.points} pts) straight to #${gwRank}/${nManagers} (${r.gwNetPoints} pts)`,
          [
            `GW${gw - 1}: Top-3 league score (${prevH.netPoints ?? prevH.points} net pts)`,
            `GW${gw}: Crashed to #${gwRank}/${nManagers} with ${r.gwNetPoints} net pts`,
            `Table shift: #${prevH.leagueRank} → #${curH.leagueRank}`,
          ]
        );
      } else if (rankDrop >= 5) {
        pushCrime(
          r,
          "public_bottling",
          "📉",
          "Public Freefall",
          50 + rankDrop * 4,
          `Plummeted ${rankDrop} table places in a single gameweek (#${prevH.leagueRank} → #${curH.leagueRank})`,
          [
            `Dropped from #${prevH.leagueRank} to #${curH.leagueRank} (-${rankDrop} places)`,
            `GW${gw} score: ${r.gwNetPoints} net pts (avg: ${Math.round(avgNetPoints)})`,
            r.transferCost > 0 ? `Paid a -${r.transferCost} hit on top of the collapse` : `GW${gw} rank: #${gwRank}/${nManagers}`,
          ]
        );
      }
    }

    // 16. Humiliation by Machine (Madman Bot) OR Plagiarism Backfire
    const madmanPts = ghostGwData?.madman?.points ?? null;
    if (madmanPts != null && r.gwNetPoints < madmanPts && r.gwNetPoints < avgNetPoints - 5) {
      pushCrime(
        r,
        "machine_humiliation",
        "🤖",
        "Humiliation by the Madman Bot",
        48 + (madmanPts - r.gwNetPoints) * 1.5,
        `Outscored by the blind Madman bot (${madmanPts} pts) using the league's least-owned XI`,
        [
          `Madman bot (literally picks the least-owned players in the league): ${madmanPts} pts`,
          `${r.teamName} (an actual human): ${r.gwNetPoints} net pts`,
          `Finished #${gwRank}/${nManagers} in GW${gw}`,
        ]
      );
    } else if (sqRoll?.starting?.length === 11) {
      const mySet = new Set(sqRoll.starting);
      for (const other of gwResults) {
        if (other.entryId === id || other.gwNetPoints - r.gwNetPoints < 15) continue;
        const oRoll = gwSquadsRollup[other.entryId];
        if (!oRoll?.starting) continue;
        const shared = oRoll.starting.filter((el) => mySet.has(el)).length;
        if (shared >= 9) {
          const gap = other.gwNetPoints - r.gwNetPoints;
          pushCrime(
            r,
            "plagiarism_backfire",
            "👯",
            "Failed Plagiarism",
            52 + gap * 1.3,
            `Copied ${shared}/11 starters from ${other.teamName} and still lost to them by ${gap} pts`,
            [
              `Shared ${shared} of 11 starters with ${other.teamName}`,
              `${other.teamName} scored ${other.gwNetPoints} net pts vs ${r.teamName}'s ${r.gwNetPoints} net pts`,
              `Lost a ${gap}-point swing purely on captaincy, hits, or the last ${11 - shared} slots`,
            ]
          );
          break;
        }
      }
    }
  }

  // Fallback if an ultra-early matchday had no major triggers yet
  if (candidates.length === 0) {
    const lowest = byNet[byNet.length - 1];
    if (!lowest) return null;
    pushCrime(
      lowest,
      "weekly_disaster",
      "💀",
      "Matchday Malpractice",
      30,
      `Anchored the bottom of GW${gw} with ${lowest.gwNetPoints} net points`,
      [
        `Scored ${lowest.gwNetPoints} net pts vs ${Math.round(avgNetPoints)} league average`,
        lowest.benchPoints > 0 ? `Left ${lowest.benchPoints} pts on the bench` : `No bench rescue available`,
      ]
    );
  }

  candidates.sort((a, b) => b.severity - a.severity);
  const primary = candidates[0];
  const runnerUp = candidates.find((c) => c.entryId !== primary.entryId) || null;
  return { primary, runnerUp };
}

function buildWeeklyStorylineDossier({
  gw,
  gwResults,
  gwWinnersNet,
  gwLoser,
  biggestBench,
  mostHits,
  mostCaptained,
  avgNetPoints,
  topNetScore,
  gwSquadsRollup,
  gwSquadFullByEntry,
  gwTransfersRollup,
  managerHistoryMap,
  livePointsByElement,
  playersMeta,
  dnaMap,
  fplIQMap,
  prizeCfg,
  courtScan,
}) {
  const byNet = [...gwResults].sort((a, b) => b.gwNetPoints - a.gwNetPoints);
  const overallNow = Object.values(managerHistoryMap)
    .map((m) => ({
      ...m,
      curH: m.fullHistory.find((h) => h.gw === gw) || null,
      prevH: m.fullHistory.find((h) => h.gw === gw - 1) || null,
    }))
    .filter((m) => m.curH)
    .sort((a, b) => (a.curH.leagueRank || 999) - (b.curH.leagueRank || 999));

  const leaderNow = overallNow[0] || null;
  const secondNow = overallNow[1] || null;
  const deadLastNow = overallNow[overallNow.length - 1] || null;
  const midTargetRank = prizeCfg?.midTableRank || 17;
  const midSquatter = overallNow[midTargetRank - 1] || null;

  // 1. Money Drama
  const perMwPrize = prizeCfg?.perMW || 500;
  const cashHeartbreak = byNet.find((r) => r.gwNetPoints < topNetScore && topNetScore - r.gwNetPoints <= 3) || null;
  const hitCostCash =
    gwResults.find((r) => r.transferCost > 0 && r.gwPoints >= topNetScore && r.gwNetPoints < topNetScore) || null;

  // 2. Continuity from Last Week
  let prevLeader = null;
  let prevGwWinner = null;
  let prevGwLoser = null;
  let throneChanged = false;
  let heroToZero = null;
  if (gw > 1) {
    const withPrev = overallNow.filter((m) => m.prevH);
    prevLeader = [...withPrev].sort((a, b) => (a.prevH.leagueRank || 999) - (b.prevH.leagueRank || 999))[0] || null;
    throneChanged = !!(prevLeader && leaderNow && prevLeader.entryId !== leaderNow.entryId);
    const byPrevNet = [...withPrev].sort((a, b) => (b.prevH.netPoints ?? b.prevH.points) - (a.prevH.netPoints ?? a.prevH.points));
    prevGwWinner = byPrevNet[0] || null;
    prevGwLoser = byPrevNet[byPrevNet.length - 1] || null;
    if (prevGwWinner) {
      const curRank = byNet.findIndex((r) => r.entryId === prevGwWinner.entryId) + 1;
      if (curRank > Math.max(5, byNet.length - 8)) {
        heroToZero = {
          teamName: prevGwWinner.entry_name,
          prevPts: prevGwWinner.prevH.netPoints ?? prevGwWinner.prevH.points,
          curPts: prevGwWinner.curH.netPoints ?? prevGwWinner.curH.points,
          curGwRank: curRank,
        };
      }
    }
  }

  // 3. Overthinker vs Do-Nothing Contrast
  const zeroTransferTop = byNet.find((r) => r.transfers === 0) || null;
  const hitTakerWorst = [...byNet].reverse().find((r) => r.transferCost > 0) || null;
  const overthinkerContrast =
    zeroTransferTop && hitTakerWorst && zeroTransferTop.gwNetPoints - hitTakerWorst.gwNetPoints >= 10
      ? `${zeroTransferTop.teamName} made 0 transfers and scored ${zeroTransferTop.gwNetPoints} net pts, outscoring ${hitTakerWorst.teamName} (who paid -${hitTakerWorst.transferCost} to finish on ${hitTakerWorst.gwNetPoints}) by ${zeroTransferTop.gwNetPoints - hitTakerWorst.gwNetPoints} pts`
      : null;

  // 4. Reputation Irony (DNA & FPL IQ)
  const ironyLines = [];
  const bottom8Ids = new Set(byNet.slice(-8).map((r) => r.entryId));
  const top3Ids = new Set(byNet.slice(0, 3).map((r) => r.entryId));
  for (const r of byNet) {
    const iq = fplIQMap?.[r.entryId];
    const dna = dnaMap?.[r.entryId];
    if (bottom8Ids.has(r.entryId) && iq && iq.iq >= 72) {
      ironyLines.push(`${r.teamName} (FPL IQ ${iq.iq} "${iq.label}"${dna ? `, ${dna.archetype}` : ""}) posted a humbling ${r.gwNetPoints} net pts`);
      break;
    }
  }
  for (const r of byNet) {
    const iq = fplIQMap?.[r.entryId];
    const dna = dnaMap?.[r.entryId];
    if (top3Ids.has(r.entryId) && iq && iq.iq <= 48) {
      ironyLines.push(`${r.teamName} (FPL IQ ${iq.iq}${dna ? `, ${dna.archetype}` : ""}) defied all logic to finish Top 3 with ${r.gwNetPoints} net pts`);
      break;
    }
  }

  // 5. Streaks & Slumps (3+ GWs above/below avg)
  const gwAvgByG = {};
  for (let g = Math.max(1, gw - 4); g <= gw; g++) {
    const scores = Object.values(managerHistoryMap)
      .map((m) => m.fullHistory.find((h) => h.gw === g))
      .filter(Boolean)
      .map((h) => h.netPoints ?? h.points);
    if (scores.length) gwAvgByG[g] = scores.reduce((s, v) => s + v, 0) / scores.length;
  }
  let bestHeater = null;
  let worstSlump = null;
  if (gw >= 3) {
    for (const m of overallNow) {
      let hot = 0, cold = 0;
      for (let g = gw; g >= Math.max(1, gw - 4); g--) {
        const hh = m.fullHistory.find((x) => x.gw === g);
        if (!hh || gwAvgByG[g] == null) break;
        const net = hh.netPoints ?? hh.points;
        if (net >= gwAvgByG[g] + 2 && cold === 0) hot++;
        else if (net <= gwAvgByG[g] - 2 && hot === 0) cold++;
        else break;
      }
      if (hot >= 3 && (!bestHeater || hot > bestHeater.len)) bestHeater = { teamName: m.entry_name, len: hot };
      if (cold >= 3 && (!worstSlump || cold > worstSlump.len)) worstSlump = { teamName: m.entry_name, len: cold };
    }
  }

  // 6. Table Movers
  const movers = overallNow
    .filter((m) => m.prevH?.leagueRank != null && m.curH?.leagueRank != null)
    .map((m) => ({ teamName: m.entry_name, from: m.prevH.leagueRank, to: m.curH.leagueRank, delta: m.prevH.leagueRank - m.curH.leagueRank }));
  const biggestClimber = [...movers].sort((a, b) => b.delta - a.delta)[0] || null;
  const biggestDropper = [...movers].sort((a, b) => a.delta - b.delta)[0] || null;

  // 7. Chips Played This GW
  const chipsThisGw = gwResults
    .filter((r) => r.chip)
    .map((r) => ({
      teamName: r.teamName,
      chip: r.chip,
      net: r.gwNetPoints,
      vsAvg: Math.round((r.gwNetPoints - avgNetPoints) * 10) / 10,
    }));
  const worstChip = [...chipsThisGw].sort((a, b) => a.vsAvg - b.vsAvg)[0] || null;

  // 8. Captaincy Divide & Negative-Point Villains
  const capElCounts = {};
  Object.values(gwSquadsRollup).forEach((sq) => {
    if (sq.captain) capElCounts[sq.captain] = (capElCounts[sq.captain] || 0) + 1;
  });
  const topCap = Object.entries(capElCounts).sort((a, b) => b[1] - a[1])[0];
  const tplCapInfo = topCap
    ? { name: playersMeta[topCap[0]]?.n || "Unknown", count: topCap[1], pts: livePointsByElement[topCap[0]] || 0 }
    : null;

  let bestContrarianCap = null;
  Object.entries(gwSquadsRollup).forEach(([entryId, sq]) => {
    if (!sq.captain || (topCap && String(sq.captain) === String(topCap[0]))) return;
    const pts = livePointsByElement[sq.captain] || 0;
    const count = capElCounts[sq.captain] || 0;
    if (count <= 3 && pts >= 10 && (!bestContrarianCap || pts > bestContrarianCap.pts)) {
      bestContrarianCap = { teamName: sq.teamName, player: playersMeta[sq.captain]?.n || "?", pts, count };
    }
  });

  // 9. Lead Angle Selector (so Autopsy never repeats the same opening beat!)
  let leadAngle = "runaway_clinic";
  if (hitCostCash) leadAngle = "cash_robbery";
  else if (throneChanged) leadAngle = "throne_change";
  else if (gwWinnersNet.length > 1) leadAngle = "tight_split";
  else if (heroToZero) leadAngle = "hero_to_zero";
  else if (worstChip && worstChip.vsAvg <= -8) leadAngle = "chip_graveyard";
  else if (avgNetPoints < 40) leadAngle = "bloodbath";
  else if (overthinkerContrast) leadAngle = "overthinker_humiliation";

  // Helper to build a rich personal brief for Winner & Loser (for Press Conference)
  const personalReceipt = (r) => {
    if (!r) return null;
    const m = managerHistoryMap[r.entryId];
    const sq = gwSquadFullByEntry[r.entryId];
    const curH = m?.fullHistory?.find((h) => h.gw === gw);
    const prevH = m?.fullHistory?.find((h) => h.gw === gw - 1);
    const capName = sq?.captain ? playersMeta[sq.captain]?.n : r.captainName;
    const capPts = sq?.captain ? (livePointsByElement[sq.captain] || 0) : null;
    return {
      entryId: r.entryId,
      teamName: r.teamName,
      managerName: r.managerName,
      points: r.gwNetPoints,
      grossPoints: r.gwPoints,
      transfers: r.transfers,
      transferCost: r.transferCost,
      benchPoints: r.benchPoints,
      chip: r.chip,
      captain: capName ? `${capName} (${capPts} raw pts)` : null,
      rankMove: prevH?.leagueRank && curH?.leagueRank ? `#${prevH.leagueRank} → #${curH.leagueRank}` : curH?.leagueRank ? `#${curH.leagueRank}` : null,
      prevGwPts: prevH ? (prevH.netPoints ?? prevH.points) : null,
      dna: dnaMap?.[r.entryId]?.archetype || null,
      iq: fplIQMap?.[r.entryId]?.iq ?? null,
    };
  };

  // Assemble the crisp bullet dossier for Autopsy & Micro Banter
  const winnerText =
    gwWinnersNet.length > 1
      ? `Tied GW${gw} winners (${topNetScore} net pts, splitting ₹${perMwPrize} into ₹${Math.round(perMwPrize / gwWinnersNet.length)} each): ${gwWinnersNet.map((w) => w.teamName).join(" & ")}`
      : gwWinnersNet[0]
      ? `GW${gw} winner: ${gwWinnersNet[0].teamName} (${gwWinnersNet[0].managerName}) with ${topNetScore} net pts (pockets ₹${perMwPrize})`
      : null;

  const dossierBullets = [
    winnerText,
    cashHeartbreak ? `Cash heartbreak: ${cashHeartbreak.teamName} finished on ${cashHeartbreak.gwNetPoints} net pts, missing ₹${perMwPrize} by ${topNetScore - cashHeartbreak.gwNetPoints} pt${topNetScore - cashHeartbreak.gwNetPoints === 1 ? "" : "s"}` : null,
    hitCostCash ? `Cash self-sabotage: ${hitCostCash.teamName} scored ${hitCostCash.gwPoints} gross pts but took a -${hitCostCash.transferCost} hit that knocked them out of the ₹${perMwPrize} win` : null,
    gwLoser ? `Bottom of GW${gw}: ${gwLoser.teamName} (${gwLoser.managerName}) with ${gwLoser.gwNetPoints} net pts (league average: ${Math.round(avgNetPoints * 10) / 10})` : null,
    leaderNow && secondNow
      ? `Overall title race: ${leaderNow.entry_name} leads #2 ${secondNow.entry_name} by ${leaderNow.curH.totalPoints - secondNow.curH.totalPoints} pts${throneChanged ? ` (stole #1 from ${prevLeader.entry_name} this week!)` : ""}`
      : null,
    heroToZero ? `Winner's hangover: last week's GW${gw - 1} star ${heroToZero.teamName} (${heroToZero.prevPts} pts) crashed to ${heroToZero.curPts} pts (#${heroToZero.curGwRank} this week)` : null,
    overthinkerContrast ? `Overthinker vs Do-Nothing: ${overthinkerContrast}` : null,
    ...ironyLines.map((x) => `Reputation irony: ${x}`),
    biggestClimber && biggestClimber.delta >= 3 ? `Biggest climb: ${biggestClimber.teamName} jumped #${biggestClimber.from} → #${biggestClimber.to} (+${biggestClimber.delta})` : null,
    biggestDropper && biggestDropper.delta <= -3 ? `Nastiest drop: ${biggestDropper.teamName} fell #${biggestDropper.from} → #${biggestDropper.to} (${biggestDropper.delta})` : null,
    bestHeater ? `Hot streak: ${bestHeater.teamName} has beaten league average ${bestHeater.len} GWs in a row` : null,
    worstSlump ? `Cold slump: ${worstSlump.teamName} has finished below league average ${worstSlump.len} GWs running` : null,
    chipsThisGw.length ? `Chips played: ${chipsThisGw.map((c) => `${c.teamName} (${c.chip}: ${c.net} net, ${c.vsAvg >= 0 ? "+" : ""}${c.vsAvg} vs avg)`).join("; ")}` : null,
    tplCapInfo ? `Template captain: ${tplCapInfo.name} (${tplCapInfo.count} managers, ${tplCapInfo.pts} raw pts)` : null,
    bestContrarianCap ? `Contrarian armband win: ${bestContrarianCap.teamName} captained ${bestContrarianCap.player} (${bestContrarianCap.pts} raw pts, only ${bestContrarianCap.count} captainer${bestContrarianCap.count === 1 ? "" : "s"})` : null,
    midSquatter ? `Mid-table #${midTargetRank} prize seat: currently held by ${midSquatter.entry_name} (${midSquatter.curH.totalPoints} pts)` : null,
    deadLastNow ? `Overall basement anchor: ${deadLastNow.entry_name} sits dead last (#${overallNow.length}) on ${deadLastNow.curH.totalPoints} pts` : null,
    courtScan?.primary ? `FPL Court defendant this week (drop only a sly 1-line nod, DO NOT rehash the full trial): ${courtScan.primary.teamName} charged with ${courtScan.primary.chargeTitle}` : null,
  ].filter(Boolean);

  // Pick 4 contrasting micro-facts for Micro Banter
  const microFacts = [
    hitCostCash
      ? `${hitCostCash.teamName} took a -${hitCostCash.transferCost} hit that literally cost them the ₹${perMwPrize} GW${gw} win`
      : winnerText,
    overthinkerContrast || (biggestBench?.benchPoints >= 10 ? `${biggestBench.teamName} left ${biggestBench.benchPoints} points unused on the bench` : null),
    ironyLines[0] || (worstChip ? `${worstChip.teamName} played ${worstChip.chip} for ${worstChip.net} net pts (${worstChip.vsAvg >= 0 ? "+" : ""}${worstChip.vsAvg} vs avg)` : null),
    heroToZero
      ? `${heroToZero.teamName} went from ${heroToZero.prevPts} pts in GW${gw - 1} to ${heroToZero.curPts} pts in GW${gw}`
      : biggestDropper && biggestDropper.delta <= -3
      ? `${biggestDropper.teamName} dropped ${Math.abs(biggestDropper.delta)} places in one week (#${biggestDropper.from} → #${biggestDropper.to})`
      : gwLoser
      ? `${gwLoser.teamName} sits bottom of GW${gw} on ${gwLoser.gwNetPoints} net pts`
      : null,
  ].filter(Boolean);

  return {
    gw,
    avgNetPoints: Math.round(avgNetPoints * 10) / 10,
    leadAngle,
    dossierBullets,
    microFacts,
    winnerBrief: personalReceipt(gwWinnersNet[0] || byNet[0]),
    loserBrief: personalReceipt(gwLoser),
  };
}

// ---------- AI Narrative Features (Upgraded) ----------
async function generateAutopsyIfNeeded(gw, dossier, forceRegen = false) {
  const ref = db.doc(`autopsyReports/gw${gw}`);
  const existing = await ref.get();
  if (existing.exists && !forceRegen) return false;
  if (!dossier || !dossier.dossierBullets?.length) return false;

  const angleGuidance = {
    cash_robbery: "Open with the brutal irony of someone taking a transfer hit that literally cost them the ₹500 cash prize.",
    throne_change: "Open with the shake-up at #1 overall and the fall of the previous leader.",
    tight_split: "Open with the razor-thin tied finish splitting the ₹500 pot.",
    hero_to_zero: "Open with the brutal regression-to-the-mean collapse of last week's star.",
    chip_graveyard: "Open with the chip carnage and how expensive optimism proved this week.",
    bloodbath: "Open with how bleak and low-scoring this gameweek was across the office.",
    overthinker_humiliation: "Open with the contrast between managers who did nothing and managers who paid minus points to do worse.",
    runaway_clinic: "Open with the GW winner's dominant showing and who got left in the dust.",
  };

  const prompt = `You are the deadpan, razor-sharp columnist writing "The Autopsy" for K&A Paid FPL (a 35-person office Fantasy Premier League mini-league) after Gameweek ${gw}.

${SAVAGE_VOICE_GUIDE}

LEAD HOOK FOR THIS WEEK: ${angleGuidance[dossier.leadAngle] || angleGuidance.runaway_clinic}

Structure your output as JSON with:
1. "headline": One punchy, wry broadsheet/tabloid headline (6–12 words, no emojis).
2. "paragraphs": Exactly 3 tight, distinct paragraphs (each 2–3 sentences).
   - Paragraph 1: Lead with the week's main hook and money/title drama.
   - Paragraph 2: Subtle, savage contrasts (overthinkers vs do-nothings, DNA/IQ irony, chip disasters, or streaks). Drop at most a sly 1-line nod to the FPL Court defendant without retelling their trial.
   - Paragraph 3: Overall table stakes, mid-table #17 prize or basement anchor, and a dry closing sting.
3. "statThatHurts": One brutal, deadpan single-sentence stat from the dossier that summarizes the week's cruelest reality (under 24 words).

Real GW${gw} Dossier (use ONLY these facts):
- ${dossier.dossierBullets.join("\n- ")}

Return ONLY valid JSON:
{ "headline": "...", "paragraphs": ["...", "...", "..."], "statThatHurts": "..." }`;

  const rawText = await callOpenRouter(prompt, 750, "autopsy", forceRegen);
  if (!rawText) return false;

  const parsed = parseJsonFromAi(rawText);
  let headline = null;
  let text = "";
  let statThatHurts = null;

  if (parsed && Array.isArray(parsed.paragraphs) && parsed.paragraphs.length > 0) {
    headline = parsed.headline ? String(parsed.headline).trim() : null;
    text = parsed.paragraphs.map((p) => String(p).trim()).filter(Boolean).join("\n\n");
    statThatHurts = parsed.statThatHurts ? String(parsed.statThatHurts).trim() : null;
  } else {
    // Graceful fallback if model returned plain prose
    text = rawText.replace(/```json|```/gi, "").trim();
  }
  if (!text) return false;

  await ref.set({
    gw,
    headline,
    text,
    statThatHurts,
    leadAngle: dossier.leadAngle,
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log(`Autopsy ${existing.exists ? "regenerated" : "generated"} for GW${gw} (angle: ${dossier.leadAngle})`);
  return true;
}

async function generateFplCourtIfNeeded(gw, fixtures, courtScan, dossier, forceRegen = false) {
  const ref = db.doc(`fplCourt/gw${gw}`);
  const existing = await ref.get();
  const existingData = existing.exists ? existing.data() : null;
  const latestReady = findLatestReadyMatchdayFromFixtures(fixtures);
  if (!latestReady && !forceRegen) return false;
  const targetDate = latestReady || todayNPTServer();
  if (!forceRegen && existingData?.lastGeneratedForDate === targetDate) return false;
  if (!courtScan?.primary) return false;

  const p = courtScan.primary;
  const repeatNote =
    p.priorIndictments > 0
      ? `REPEAT OFFENDER: This is indictment #${p.priorIndictments + 1} this season for ${p.teamName}. The prosecutor should ruthlessly point out this pattern.`
      : `First-time offender this season.`;

  const prompt = `You are presiding over "FPL Court", a mock tribunal for the office mini-league "K&A Paid FPL" in Gameweek ${gw}.

${SAVAGE_VOICE_GUIDE}

CASE FILE:
- Defendant: ${p.teamName} (managed by ${p.managerName})
- Charge: ${p.chargeTitle}
- Summary: ${p.crime}
- ${repeatNote}
${p.dna ? `- Season DNA: ${p.dna}` : ""}${p.iq != null ? ` · FPL IQ: ${p.iq}` : ""}
- Exhibits:
${p.exhibits.map((ex, i) => `  Exhibit ${String.fromCharCode(65 + i)}: ${ex}`).join("\n")}

Write 4 short, razor-sharp parts:
1. "prosecution": 2–3 sentences. Cold, courtroom-drama indictment tearing apart their FPL logic using the exhibits.
2. "defence": 2–3 sentences. Desperate, absurdly sympathetic courtroom excuse from their defence attorney (still funny, referencing the real exhibits).
3. "proposedSentence": 1 punchy sentence. A funny, office-safe FPL punishment if found Guilty (e.g., transfer embargo, forced captain pick, public apology to a benched player).
4. "acquittalNote": 1 dry, sarcastic sentence if the jury lets them off Not Guilty.

Return ONLY valid JSON:
{ "prosecution": "...", "defence": "...", "proposedSentence": "...", "acquittalNote": "..." }`;

  const text = await callOpenRouter(prompt, 550, "fplCourt", forceRegen);
  const parsed = parseJsonFromAi(text);
  if (!parsed?.prosecution || !parsed?.defence) return false;

  const alsoCited = courtScan.runnerUp
    ? {
        entryId: courtScan.runnerUp.entryId,
        teamName: courtScan.runnerUp.teamName,
        chargeTitle: courtScan.runnerUp.chargeTitle,
        chargeEmoji: courtScan.runnerUp.chargeEmoji,
        crime: courtScan.runnerUp.crime,
      }
    : null;

  await ref.set({
    gw,
    lastGeneratedForDate: targetDate,
    chargeId: p.chargeId,
    chargeEmoji: p.chargeEmoji,
    chargeTitle: p.chargeTitle,
    priorIndictments: p.priorIndictments,
    exhibits: p.exhibits,
    defendant: {
      entryId: p.entryId,
      teamName: p.teamName,
      managerName: p.managerName,
      crime: p.crime,
    },
    prosecution: String(parsed.prosecution).trim(),
    defence: String(parsed.defence).trim(),
    proposedSentence: parsed.proposedSentence ? String(parsed.proposedSentence).trim() : null,
    acquittalNote: parsed.acquittalNote ? String(parsed.acquittalNote).trim() : null,
    alsoCited,
    verdict: existingData?.verdict ?? null,
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log(`FPL Court GW${gw} generated — ${p.teamName} charged with ${p.chargeTitle}`);
  return true;
}

async function generatePressConferenceIfNeeded(gw, fixtures, dossier, forceRegen = false) {
  const ref = db.doc(`pressConference/gw${gw}`);
  const existing = await ref.get();
  const existingData = existing.exists ? existing.data() : null;
  const latestReady = findLatestReadyMatchdayFromFixtures(fixtures);
  if (!latestReady && !forceRegen) return false;
  const targetDate = latestReady || todayNPTServer();
  if (!forceRegen && existingData?.lastGeneratedForDate === targetDate) return false;

  const w = dossier?.winnerBrief;
  const l = dossier?.loserBrief;
  if (!w || !l) return false;

  const fmtBrief = (b) =>
    [
      `${b.teamName} (${b.managerName}): ${b.points} net pts (gross ${b.grossPoints}, league avg ${dossier.avgNetPoints})`,
      `Transfers: ${b.transfers}${b.transferCost > 0 ? ` (-${b.transferCost} hit)` : ""}`,
      b.chip ? `Chip played: ${b.chip}` : null,
      b.captain ? `Captain: ${b.captain}` : null,
      `Bench left unused: ${b.benchPoints} pts`,
      b.rankMove ? `Table move: ${b.rankMove}` : null,
      b.prevGwPts != null ? `Last week (GW${gw - 1}): ${b.prevGwPts} net pts` : null,
      b.dna || b.iq != null ? `Reputation: ${b.dna || ""}${b.iq != null ? ` (FPL IQ ${b.iq})` : ""}` : null,
    ]
      .filter(Boolean)
      .join(" | ");

  const prompt = `You are a sharp football journalist conducting the post-match Press Conference for "K&A Paid FPL" after Gameweek ${gw}.

${SAVAGE_VOICE_GUIDE}

Interview TWO managers using their SPECIFIC receipts below (grill the winner on any lucky/lazy detail like 0 transfers or a lucky captain; grill the loser on their actual hits, bench, or IQ/DNA contradiction):
1. WINNER: ${fmtBrief(w)}
2. LOSER: ${fmtBrief(l)}

Each segment needs:
- "question": 1 sharp, probing journalist question referencing their real receipt.
- "answer": 2–3 sentences in classic delusional/smug football manager press-conference style (like Mourinho, Pep, or Ten Hag defending an indefensible FPL decision).

Return ONLY valid JSON:
{ "winner": { "question": "...", "answer": "..." }, "loser": { "question": "...", "answer": "..." } }`;

  const text = await callOpenRouter(prompt, 520, "pressConference", forceRegen);
  const parsed = parseJsonFromAi(text);
  if (!parsed?.winner || !parsed?.loser) return false;

  await ref.set({
    gw,
    lastGeneratedForDate: targetDate,
    winner: {
      entryId: w.entryId,
      teamName: w.teamName,
      points: w.points,
      question: String(parsed.winner.question || "").trim(),
      answer: String(parsed.winner.answer || "").trim(),
    },
    loser: {
      entryId: l.entryId,
      teamName: l.teamName,
      points: l.points,
      question: String(parsed.loser.question || "").trim(),
      answer: String(parsed.loser.answer || "").trim(),
    },
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log(`Press Conference GW${gw} generated`);
  return true;
}

async function generateMicroBanterIfNeeded(gw, fixtures, dossier, forceRegen = false) {
  const ref = db.doc(`microBanter/gw${gw}`);
  const existing = await ref.get();
  const existingData = existing.exists ? existing.data() : null;
  const latestReady = findLatestReadyMatchdayFromFixtures(fixtures);
  if (!latestReady && !forceRegen) return false;
  const targetDate = latestReady || todayNPTServer();
  if (!forceRegen && existingData?.lastGeneratedForDate === targetDate) return false;

  const facts = dossier?.microFacts || [];
  if (facts.length === 0) return false;

  const prompt = `Write ${facts.length} razor-sharp, deadpan office-banter one-liners (one per fact, under 22 words each) for "K&A Paid FPL" in Gameweek ${gw}.

${SAVAGE_VOICE_GUIDE}

Plain text only — one line per item, no numbering, no bullet symbols, no markdown.

Facts:
${facts.map((f) => `- ${f}`).join("\n")}`;

  const text = await callOpenRouter(prompt, 280, "microBanter", forceRegen);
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
  console.log(`Micro Banter GW${gw} generated (${lines.length} lines)`);
  return true;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
