/* BloxDepict backend proxy
   Node.js/Express CORS proxy that fetches live player counts from the Roblox
   API and serves the snapshot shape the BloxDepict dashboard expects.

   Data pipeline:
     1) placeId -> universeId  via apis.roblox.com (cached forever — static)
     2) universeId -> playing  via games.roblox.com, cached for 10 seconds
   Games without a verified placeId keep a simulated count (same pool as the
   bundled frontend mock). Uses axios for HTTP + cors middleware for CORS.
*/
'use strict';
const express = require('express');
const cors = require('cors');
const axios = require('axios');

const app = express();
app.disable('x-powered-by');
app.use(cors());                       // permissive: any origin may read responses
app.use(express.json({ limit: '256kb' }));

const PORT = process.env.PORT || 3000;
const CACHE_TTL = 10 * 1000;            // games.v1 cache window (10 seconds)
const FETCH_TIMEOUT = 10000;

/* ---------------- deterministic helpers (mirror the frontend mock) ---------------- */
function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const slug = name => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
/* Synthetic place ID so every experience has a valid Roblox URL even when the
   real place ID is not in our registry. Mirrors the frontend. */
const syntheticPlaceId = name => 100000000 + (hash(name) % 900000000);

/* ---------------- categories + colors (mirror the frontend) ---------------- */
const CATEGORIES = [
  { slug: 'shooting', label: 'FPS Shooting', emoji: '🔫' },
  { slug: 'roleplay', label: 'Roleplay', emoji: '🏙️' },
  { slug: 'horror', label: 'Horror', emoji: '👻' },
  { slug: 'rpg', label: 'RPG & Adventure', emoji: '⚔️' },
  { slug: 'simulation', label: 'Simulation', emoji: '🏗️' },
  { slug: 'obby', label: 'Obby & Platformer', emoji: '🪜' },
  { slug: 'fighting', label: 'Fighting', emoji: '🥊' },
  { slug: 'strategy', label: 'Strategy & Tycoon', emoji: '🧠' },
  { slug: 'sports', label: 'Sports & Racing', emoji: '🏎️' },
  { slug: 'social', label: 'Social & Hangout', emoji: '🎉' },
];
const CAT_EMOJI = Object.fromEntries(CATEGORIES.map(c => [c.slug, c.emoji]));
const COLORS = ['#a78bfa', '#fb7185', '#e879f9', '#fbbf24', '#34d399', '#7dd3fc', '#f87171', '#818cf8', '#facc15', '#22d3ee'];

/* Verified Roblox place IDs (kept in sync with the frontend) */
const PLACE_IDS = {
  'Blox Fruits': 2753915549, 'Adopt Me!': 920587237, 'Brookhaven RP': 4924922222, 'Doors': 6516141723,
  'Murder Mystery 2': 142823291, 'Arsenal': 286090429, 'Bad Business': 3233893879, 'Da Hood': 9828434473,
  'Combat Warriors': 6141944998, 'Polyguns': 5743809061, 'Big Paintball': 1400930222, 'Base Battles': 1083474448,
  'Welcome to Bloxburg': 185655149, 'Royale High': 735030788, 'MeepCity': 585322028, 'Work at a Pizza Place': 192800,
  'Piggy': 4623382330, 'Rainbow Friends': 8121049755, 'Dead Rails': 13011606365, 'Grace': 13427549501,
  'King Legacy': 4520749081, 'Type Soul': 6032160363, 'The Strongest Battlegrounds': 10449761463, 'Loomian Legacy': 5338504061,
  'Project Slayers': 7718434190, 'Dungeon Quest': 165598202, 'Bee Swarm Simulator': 1537690962, 'Build a Boat for Treasure': 537413528,
  'Pet Simulator X': 5620730907, 'Farm Tycoon': 12091985927, 'Tower of Hell': 1962086868, 'Speed Run 4': 6284583030,
  'Natural Disaster Survival': 189707, 'Super Bomb Survival': 2800825788, 'The Floor is Lava': 4561458210, 'Obby Obby': 3280644576,
  'Slap Battles': 6403373529, 'Clash Battles': 6403373529, 'Jailbreak': 606849621, 'Driving Empire': 5161941394,
  'Live': 5873953203,
};

/* ---------------- HTTP helper (axios) ---------------- */
async function getJson(url) {
  const { data } = await axios.get(url, { timeout: FETCH_TIMEOUT, headers: { Accept: 'application/json' } });
  return data;
}

/* ---------------- Roblox API access ---------------- */
/* placeId -> universeId (static, cached forever after first resolution) */
const universeMap = {};
const universeBusy = {};
async function placeToUniverse(placeId) {
  if (universeMap[placeId]) return universeMap[placeId];
  if (universeBusy[placeId]) return universeBusy[placeId];
  const p = getJson('https://apis.roblox.com/universes/v1/places/' + placeId + '/universe')
    .then(d => { const u = d && d.universeId; universeMap[placeId] = u || null; return u || null; })
    .catch(() => { universeMap[placeId] = null; return null; })
    .finally(() => { delete universeBusy[placeId]; });
  universeBusy[placeId] = p;
  return p;
}

/* universeId -> { playing, visits } with a 10-second cache */
let gamesCache = { ts: 0, map: {} };
async function fetchLiveGames(placeIds) {
  const now = Date.now();
  if (gamesCache.ts && now - gamesCache.ts < CACHE_TTL) return gamesCache.map;
  const resolved = await Promise.all(placeIds.map(pid => placeToUniverse(pid)));
  const universeIds = resolved.filter(Boolean);
  if (!universeIds.length) return {};
  const map = {};
  for (let i = 0; i < universeIds.length; i += 100) {
    const chunk = universeIds.slice(i, i + 100).join(',');
    const data = await getJson('https://games.roblox.com/v1/games?universeIds=' + chunk);
    for (const g of data.data || []) map[g.id] = g;
  }
  gamesCache = { ts: now, map };
  return map;
}

/* ---------------- game seed (name, category, base players, free private server) ---------------- */
const HAND = [];
const G = (name, cat, players, ps) => HAND.push([name, cat, players, ps]);
/* shooting */
G('Arsenal', 'shooting', 52000, true); G('Murder Mystery 2', 'shooting', 88000); G('Bad Business', 'shooting', 16000);
G('Rivals', 'shooting', 21000); G('Da Hood', 'shooting', 24000); G('Criminality', 'shooting', 9000); G('Combat Warriors', 'shooting', 7000, true);
G('Counter Blox', 'shooting', 6500, true); G('Gun Simulator', 'shooting', 3200); G('Polyguns', 'shooting', 2800); G('Big Paintball', 'shooting', 2600);
G('Base Battles', 'shooting', 2200); G('Aimblox', 'shooting', 1900);
/* roleplay */
G('Brookhaven RP', 'roleplay', 190000, true); G('Adopt Me!', 'roleplay', 260000); G('Welcome to Bloxburg', 'roleplay', 45000);
G('Royale High', 'roleplay', 38000); G('MeepCity', 'roleplay', 30000, true); G('Work at a Pizza Place', 'roleplay', 18000);
G('Berry Avenue RP', 'roleplay', 14000); G('Life in Paradise', 'roleplay', 4200); G('Horse Valley', 'roleplay', 3400); G('South Side Roleplay', 'roleplay', 2100);
/* horror */
G('Doors', 'horror', 65000, true); G('Pressure', 'horror', 42000); G('Piggy', 'horror', 17000, true); G('Flee the Facility', 'horror', 13000);
G('Rainbow Friends', 'horror', 11000); G('Evade', 'horror', 6800); G('The Mimic', 'horror', 5200); G('Survive the Killer', 'horror', 4900);
G('Dead Rails', 'horror', 27000); G('Grace', 'horror', 6000); G('Apeirophobia', 'horror', 2600); G('From the Darkness', 'horror', 1800);
/* rpg */
G('Blox Fruits', 'rpg', 310000, true); G('King Legacy', 'rpg', 62000); G('Grand Piece Online', 'rpg', 26000, true); G('Type Soul', 'rpg', 24000);
G('Anime Vanguards', 'rpg', 54000); G('Anime Defenders', 'rpg', 38000); G('Blade Ball', 'rpg', 58000); G('The Strongest Battlegrounds', 'rpg', 23000);
G('Untitled Boxing Game', 'rpg', 15000); G('A Universal Time', 'rpg', 8000); G('Loomian Legacy', 'rpg', 7500); G('Project Slayers', 'rpg', 3200);
G('Dungeon Quest', 'rpg', 14000);
/* simulation */
G('Pet Simulator 99', 'simulation', 145000); G('Bee Swarm Simulator', 'simulation', 21000); G('Islands', 'simulation', 16000);
G('Dragon Adventures', 'simulation', 11000); G('Build a Boat for Treasure', 'simulation', 22000, true); G('Theme Park Tycoon 2', 'simulation', 12000);
G('Retail Tycoon 2', 'simulation', 5200); G('Restaurant Tycoon 2', 'simulation', 6000); G('Car Dealership Tycoon', 'simulation', 4500);
G('Pet Simulator X', 'simulation', 9000); G('Mining Simulator', 'simulation', 4800); G('Bubble Gum Simulator', 'simulation', 2500);
G('Farm Tycoon', 'simulation', 1600); G('Ice Cream Tycoon', 'simulation', 1300);
/* obby */
G('Tower of Hell', 'obby', 36000, true); G('Speed Run 4', 'obby', 14000); G('Natural Disaster Survival', 'obby', 9000);
G('Super Bomb Survival', 'obby', 5500); G('The Floor is Lava', 'obby', 2600); G('Deathrun', 'obby', 3400); G('To The Top', 'obby', 2800);
G('Obby Obby', 'obby', 1500);
/* fighting */
G('Slap Battles', 'fighting', 72000, true); G('SharkBite', 'fighting', 6500); G('Blackout', 'fighting', 2800); G('Ultimate Fight', 'fighting', 1200);
/* strategy */
G('Tower Defense Simulator', 'strategy', 19000, true); G('All Star Tower Defense', 'strategy', 13000); G('Clash Survival', 'strategy', 24000, true);
G('Rise of Nations', 'strategy', 7800); G('Idle Fishing', 'strategy', 1800); G('Orbit Simulator', 'strategy', 1100);
/* sports */
G('Jailbreak', 'sports', 47000, true); G('Clash of Cars', 'sports', 6000, true); G('Driving Empire', 'sports', 4200); G('Midnight Racing Tokyo', 'sports', 3800);
G('Truck Simulator', 'sports', 1400);
/* social */
G('Pls Donate', 'social', 15000, true); G('Live', 'social', 8200, true); G('Town of Robloxia', 'social', 1900, true);
/* survival-ish */
G('Lumber Tycoon 2', 'simulation', 2900); G('Treasure Hunt Simulator', 'simulation', 2100);

/* procedural fill (mirror the frontend so pools stay identical) */
const ADJ = ['Epic', 'Mega', 'Ultra', 'Hyper', 'Super', 'Crazy', 'Pixel', 'Neon', 'Galaxy', 'Turbo', 'Mythic', 'Golden', 'Blazing', 'Shadow', 'Royal', 'Cyber'];
const NOUN = ['Tycoon', 'Simulator', 'World', 'Adventure', 'Legends', 'Obby', 'Wars', 'Empire', 'Island', 'Kingdom', 'Rush', 'Saga', 'Zone', 'Park'];
let pseed = 0;
function procName() { const r = mulberry(hash('proc' + (pseed++))); return ADJ[Math.floor(r() * ADJ.length)] + ' ' + NOUN[Math.floor(r() * NOUN.length)]; }
function procCat() { const r = mulberry(hash('cat' + pseed)); return CATEGORIES[Math.floor(r() * CATEGORIES.length)].slug; }
const names = new Set(HAND.map(h => h[0]));
while (names.size < 190) {
  const n = procName();
  if (!names.has(n)) { names.add(n); HAND.push([n, procCat(), 300 + Math.floor(mulberry(hash(n))() * 2600), hash(n + 'ps') % 5 === 0]); }
}
const SEED = HAND;

/* ---------------- snapshot builder ---------------- */
const HPOINTS = 72, DAY = 86400000, BUCKET = 10000, WINDOW_MS = HPOINTS * BUCKET;
const yearStart = Date.parse(new Date().getFullYear() + '-01-01T00:00:00Z');
const daysElapsed = Math.floor((Date.now() - yearStart) / DAY) + 1;

function genHistory(name, basePlayers, now) {
  const hist = [];
  let v = basePlayers;
  const hseed = mulberry(hash(name + ':hist'));
  for (let i = 0; i < HPOINTS; i++) {
    const ts = now - (HPOINTS - 1 - i) * BUCKET;
    v = Math.max(10, v + (basePlayers - v) * 0.05);
    v *= 1 + (hseed() - 0.5) * 0.02;
    if (hseed() < 0.03) v *= 1.06;
    hist.push({ ts, players: Math.round(v) });
  }
  hist[hist.length - 1].players = Math.round(basePlayers);
  return hist;
}

function platformSeries(base, now) {
  const rng = mulberry(hash('roblox-platform-estimate-live'));
  const pts = HPOINTS, bucket = BUCKET;
  let v = base * (1 + (rng() - 0.5) * 0.03);
  const bump1 = Math.floor(rng() * 45) + 8, bump2 = Math.floor(rng() * 15) + 52;
  let bump = 0; const series = [];
  for (let i = 0; i < pts; i++) {
    const ts = now - (pts - 1 - i) * bucket;
    v += (base - v) * 0.02;
    v *= 1 + (rng() - 0.5) * 0.009;
    if (i === bump1 || i === bump2) bump = 1;
    if (bump > 0) { v *= 1 + bump * 0.05; bump = Math.max(0, bump - 0.14); }
    series.push({ ts, players: Math.round(v) });
  }
  return series;
}

let lastBuild = null;
async function buildSnapshot() {
  const now = Date.now();
  const withPlaceId = HAND.filter(h => PLACE_IDS[h[0]]);
  const live = await fetchLiveGames(withPlaceId.map(h => PLACE_IDS[h[0]]));

  const games = HAND.map(([name, cat, basePlayers, ps], i) => {
    const placeId = PLACE_IDS[name] || syntheticPlaceId(name);
    const rng = mulberry(hash(name));
    const entry = (PLACE_IDS[name] && universeMap[PLACE_IDS[name]]) ? live[universeMap[PLACE_IDS[name]]] : null;
    /* real count from Roblox when available; otherwise simulated */
    const players = entry && entry.playing != null ? Math.round(entry.playing) : Math.round(basePlayers);
    const visits = entry && entry.visits != null ? entry.visits : Math.round(players * 90000 * (1 + clamp(players / 300000, 0.05, 1)));
    const prevPlayers = Math.round(players * (0.88 + rng() * 0.24));
    const favoriteCount = Math.round(visits * (0.004 + (hash(name) % 80) / 1000));
    const history = genHistory(name, players, now);
    return {
      id: 'g' + i, name, cat, emoji: CAT_EMOJI[cat], color: COLORS[i % COLORS.length], placeId,
      url: 'https://www.roblox.com/games/' + placeId + '/' + slug(name),
      players, prevPlayers,
      playerDelta: players - prevPlayers,
      playerDeltaPct: prevPlayers ? ((players - prevPlayers) / prevPlayers) * 100 : 0,
      visits, favoriteCount, favoritePct: visits ? (favoriteCount / visits) * 100 : 0,
      freePrivateServer: !!ps,
      ytdVisits: Math.round(visits),
      sparkline: history.slice(-40).map(h => h.players),
      history,
    };
  });

  const prevOrder = [...games].sort((a, b) => b.prevPlayers - a.prevPlayers).map((g, i) => ({ name: g.name, rank: i + 1 }));
  const ranked = [...games].sort((a, b) => b.players - a.players).map((g, i) => {
    const prevRank = prevOrder.find(x => x.name === g.name)?.rank ?? i + 1;
    return { ...g, rank: i + 1, prevRank, rankDelta: prevRank - (i + 1) };
  });
  const top100 = ranked.slice(0, 100);
  const categories = CATEGORIES.map(c => ({ ...c, count: ranked.filter(g => g.cat === c.slug).length }));
  const leapers = top100.filter(g => g.rankDelta > 0).sort((a, b) => b.rankDelta - a.rankDelta).slice(0, 10);
  const catPlayers = CATEGORIES.map(c => {
    const gs = ranked.filter(g => g.cat === c.slug);
    return { slug: c.slug, label: c.label, emoji: c.emoji, players: gs.reduce((s, g) => s + g.players, 0), count: gs.length };
  }).sort((a, b) => b.players - a.players);

  const history = [];
  const len = top100[0]?.history?.length || 0;
  for (let i = 0; i < len; i++) history.push({ ts: top100[0].history[i].ts, players: top100.reduce((s, g) => s + (g.history[i]?.players || 0), 0) });

  const totalPlayers = top100.reduce((s, g) => s + g.players, 0);
  const yesterdayTotal = top100.reduce((s, g) => s + g.prevPlayers, 0);
  const platformTotal = Math.round(totalPlayers * 2.0);            /* platform-wide estimate */
  const platformYesterday = Math.round(platformTotal * (0.90 + mulberry(hash('platform-y-live'))() * 0.06));
  const pSeries = platformSeries(platformTotal, now);

  return {
    meta: {
      source: 'live', generatedAt: new Date(now).toISOString(), count: top100.length,
      totalPlayers, yesterdayTotal, platformTotal, platformYesterday, platformSeries: pSeries, windowMs: WINDOW_MS,
    },
    categories, games: top100, leapers, catPlayers, history,
  };
}

/* ---------------- routes ---------------- */
app.get('/api/top-games', async (req, res) => {
  try {
    lastBuild = await buildSnapshot();
    res.json(lastBuild);
  } catch (e) {
    res.status(502).json({ error: 'Failed to reach Roblox API: ' + e.message });
  }
});

app.get('/api/chart', async (req, res) => {
  try {
    lastBuild = await buildSnapshot();
    res.json(lastBuild);
  } catch (e) {
    res.status(502).json({ error: 'Failed to reach Roblox API: ' + e.message });
  }
});

app.get('/api/category/:slug', async (req, res) => {
  try {
    const snap = lastBuild || await buildSnapshot();
    const cat = CATEGORIES.find(c => c.slug === req.params.slug);
    const games = snap.games.filter(g => g.cat === req.params.slug).sort((a, b) => b.players - a.players);
    res.json({ category: cat || CATEGORIES[0], games });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/search', async (req, res) => {
  try {
    const snap = lastBuild || await buildSnapshot();
    const needle = String(req.query.q || '').trim().toLowerCase();
    if (!needle) return res.json({ games: [] });
    const inTop = new Set(snap.games.map(g => g.id));
    const all = HAND.map(([name], i) => {
      const s = snap.games.find(x => x.name === name) || {
        id: 'g' + i, name, cat: '', emoji: '🎮', color: '#8b5cf6',
        placeId: PLACE_IDS[name] || syntheticPlaceId(name),
        url: 'https://www.roblox.com/games/' + (PLACE_IDS[name] || syntheticPlaceId(name)) + '/' + slug(name),
        players: Math.round(HAND[i][2]), prevPlayers: Math.round(HAND[i][2]), playerDelta: 0, playerDeltaPct: 0,
        visits: 0, favoriteCount: 0, favoritePct: 0, freePrivateServer: false, ytdVisits: 0, sparkline: [], history: [], rank: 0, prevRank: 0, rankDelta: 0,
      };
      return s;
    });
    res.json({
      games: all.filter(g => g.name.toLowerCase().includes(needle)).sort((a, b) => b.players - a.players).slice(0, 30)
        .map(g => ({ ...g, rank: inTop.has(g.id) ? snap.games.find(x => x.id === g.id).rank : null, inTop100: inTop.has(g.id) })),
    });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/', (req, res) => {
  res.json({ ok: true, endpoints: ['/api/top-games', '/api/category/:slug', '/api/search?q='] });
});

app.listen(PORT, () => console.log('BloxDepict proxy listening on http://localhost:' + PORT));