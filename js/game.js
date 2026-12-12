// Game state: players, economy, shop, shared pool, rounds and bot opponents.
// The Game is authoritative and runs only on the host (or in solo play).
// Clients receive per-player snapshots from viewFor() and send actions to dispatch().

import {
  UNITS, POOL_SIZE, SHOP_ODDS, MYTHIC_SHOP, mythicScale, XP_TO_LEVEL, MAX_LEVEL, isPveRound, creepWave,
} from './data.js';
import { Combat, countTraits, activeTiers, randomSeed } from './combat.js';
import {
  AUGMENTS, AUGMENT_ROUNDS, AUGMENT_EXTRA_TIME, has, combatMods, mergeMods, traitBonus, rollChoices,
} from './augments.js';
import {
  rollRule, ruleName, ruleIcon, ruleEcon, ruleMods, ruleTraitBonus, terrainTiles, terrainShiftEvery,
} from './rules.js';
import { makeTerrain, terrainAt } from './terrain.js';
import { scoreBoard, randomChange, bestLineup } from './bottune.js';

export const BOARD_W = 7;
export const BOARD_H = 4;
export const BENCH_SIZE = 9;
export const SHOP_SIZE = 5;
export const REROLL_COST = 2;
export const XP_COST = 4;
export const MAX_PLAYERS = 8;
const PLANNING_TIME = 30;
const POST_COMBAT = 1.2;
const RESULTS_TIME = 2.5;

// Bot economy (see aiTurn). Tuned in bot A/B games: one bot playing this way won 53% of games
// against seven of the old bots (even is 12.5%).
export const BOT_ECON = {
  levelPace: 3,      // aim for a level every this many rounds (faster is clearly worse)
  planOwned: 1.5,    // how strongly plans stick to units already owned (see aiPlan)
  econAugment: 0.05, // how good an economy augment is early on, as a scoreBoard gain
  bankFrom: 4,       // start protecting interest from this round
  spikeRound: 16,    // spend the bank from this round, plus 0 to spikeSpread - 1 per bot (earlier is much worse)
  spikeSpread: 3,
  lateReserve: 20,   // gold kept for interest after the spike
  panicHp: 20,       // at or below this HP, spend everything
  pairDip: 0.85,     // copies of owned units may dip to this share of the reserve
  rolls: 15,         // most rerolls per turn while spending
  fast8Chance: 1 / 3, // share of bots that skip early levels, then rush level 8 at their spike
};

// Bot board tuning (see aiTune): changes to try per turn, fights each change is judged on,
// the time it may take per planning frame, and the most it may
// take at once when combat starts before it's done. A fight costs ~0.25 ms.
export const BOT_TUNE = { tries: 40, fights: 8, frameMs: 5, flushMs: 300 };

const BOT_NAMES = ['Ember Bot', 'Tidal Bot', 'Grove Bot', 'Storm Bot', 'Void Bot', 'Iron Bot', 'Arcane Bot', 'Rune Bot'];

let UID = 1;
const makeInst = (key, star = 1) => ({ uid: UID++, key, star });
const rand = (n) => Math.floor(Math.random() * n);

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ------------------------------------------------------------ matchmaking helpers
const BYE = -1; // stands in for "fights a ghost" when the player count is odd
const pairKey = (i, j) => (i < j ? `${i}:${j}` : `${j}:${i}`);

// Every way to split ids into pairs (105 for 8 players).
function perfectMatchings(ids) {
  if (!ids.length) return [[]];
  const [first, ...rest] = ids;
  const out = [];
  rest.forEach((partner, k) => {
    const remaining = rest.filter((_, x) => x !== k);
    for (const m of perfectMatchings(remaining)) out.push([[first, partner], ...m]);
  });
  return out;
}

// Can the remaining unmet pairs be split into rounds with no repeats?
function canFinish(options, met, allPairs, memo) {
  if (allPairs.every((k) => met.has(k))) return true;
  const key = [...met].sort().join(',');
  if (memo.has(key)) return memo.get(key);
  let ok = false;
  for (const m of options) {
    const keys = m.map(([i, j]) => pairKey(i, j));
    if (keys.some((k) => met.has(k))) continue;
    if (canFinish(options, new Set([...met, ...keys]), allPairs, memo)) { ok = true; break; }
  }
  memo.set(key, ok);
  return ok;
}

// ------------------------------------------------------------ pure helpers
// These work on a plain player object, so clients can use them on snapshots.

export const emptyBoard = () => Array.from({ length: BOARD_H }, () => Array(BOARD_W).fill(null));

export function sellValue(u) {
  return UNITS[u.key].cost * Math.pow(3, u.star - 1);
}

export function validLoc(loc) {
  if (!loc || typeof loc !== 'object') return false;
  if (loc.area === 'bench') return Number.isInteger(loc.i) && loc.i >= 0 && loc.i < BENCH_SIZE;
  if (loc.area === 'board') {
    return Number.isInteger(loc.x) && Number.isInteger(loc.y)
      && loc.x >= 0 && loc.x < BOARD_W && loc.y >= 0 && loc.y < BOARD_H;
  }
  return false;
}

export function getAt(p, loc) {
  return loc.area === 'board' ? p.board[loc.y][loc.x] : p.bench[loc.i];
}

export function setAt(p, loc, u) {
  if (loc.area === 'board') p.board[loc.y][loc.x] = u;
  else p.bench[loc.i] = u;
}

export function boardUnits(p) {
  const out = [];
  for (let y = 0; y < BOARD_H; y++) {
    for (let x = 0; x < BOARD_W; x++) if (p.board[y][x]) out.push({ unit: p.board[y][x], x, y });
  }
  return out;
}

export const boardCount = (p) => boardUnits(p).length;

export function allUnits(p) {
  const out = boardUnits(p).map((b) => ({ unit: b.unit, loc: { area: 'board', x: b.x, y: b.y } }));
  p.bench.forEach((u, i) => { if (u) out.push({ unit: u, loc: { area: 'bench', i } }); });
  return out;
}

export function findCopies(p, key, star, includeBoard) {
  return allUnits(p).filter((l) => l.unit.key === key && l.unit.star === star
    && (includeBoard || l.loc.area === 'bench'));
}

// Would buying this unit fit (free slot, or it completes a 3-of-a-kind)?
export function canBuy(p, key, boardLocked) {
  if (!key || p.gold < UNITS[key].cost) return false;
  if (p.bench.includes(null)) return true;
  return findCopies(p, key, 1, !boardLocked).length >= 2;
}

// Swap/move a unit. Pure so clients can apply it optimistically while dragging.
export function moveUnit(p, from, to, boardLocked) {
  if (!validLoc(from) || !validLoc(to)) return false;
  if (from.area === to.area && from.x === to.x && from.y === to.y && from.i === to.i) return false;
  if (boardLocked && (from.area === 'board' || to.area === 'board')) return false;
  const a = getAt(p, from);
  const b = getAt(p, to);
  if (!a) return false;
  if (to.area === 'board' && from.area === 'bench' && !b && boardCount(p) >= p.level) return false;
  setAt(p, to, a);
  setAt(p, from, b);
  return true;
}

function newPlayer(id, name, isHuman) {
  return {
    id, name, isHuman,
    hp: 100, gold: 0, level: 1, xp: 0,
    board: emptyBoard(),
    bench: Array(BENCH_SIZE).fill(null),
    shop: [], locked: false, ready: false,
    streak: 0, alive: true, placement: 0,
    augments: [], augChoices: [], freeReroll: false,
    spikeRound: BOT_ECON.spikeRound + rand(BOT_ECON.spikeSpread), // this and fast8 are only used while a bot plays this seat
    fast8: Math.random() < BOT_ECON.fast8Chance,
    scouted: null, // the team this player last fought with; bots test their boards against it
  };
}

// ------------------------------------------------------------ game
export class Game {
  // humans: [{ name }] in player-id order (host first). Empty = bot-only sim.
  // rule: { id, trait? } from rules.js; rolled at random when not given.
  constructor({ humans = [{ name: 'You' }], rule = null } = {}) {
    this.rule = rule || rollRule();
    this.terrainSeed = randomSeed();
    this.terrainEpoch = -1;
    this.terrain = [];
    this.pool = {};
    for (const k in UNITS) this.pool[k] = POOL_SIZE[UNITS[k].cost];
    this.players = humans.slice(0, MAX_PLAYERS).map((h, i) => newPlayer(i, h.name, true));
    let b = 0;
    while (this.players.length < MAX_PLAYERS) {
      this.players.push(newPlayer(this.players.length, BOT_NAMES[b++], false));
    }
    this.round = 0;
    this.phase = 'planning'; // planning | combat | results | gameover
    this.timer = 0;
    this.speed = 1;
    this.matches = [];
    this.cycleMet = new Set(); // pairKeys already played in the current rotation
    this.botWork = []; // board tuning left to do this planning phase (generators)
    this.lastMet = {}; // pairKey -> round they last fought
    this.combatClock = 0;
    this.combatDur = 0;
    this.postCombat = 0;
    this.onChange = () => {};
    this.onBanner = (_pid, _text, _kind) => {};
  }

  // ------------------------------------------------------------ helpers
  get boardLocked() { return this.phase !== 'planning'; }

  alivePlayers() { return this.players.filter((p) => p.alive); }
  aliveHumans() { return this.players.filter((p) => p.alive && p.isHuman); }

  getAt(p, loc) { return getAt(p, loc); }
  setAt(p, loc, u) { setAt(p, loc, u); }
  boardUnits(p) { return boardUnits(p); }
  boardCount(p) { return boardCount(p); }
  allUnits(p) { return allUnits(p); }
  findCopies(p, key, star, includeBoard) { return findCopies(p, key, star, includeBoard); }
  canBuy(p, key) { return canBuy(p, key, this.boardLocked); }

  rerollCost() { return ruleEcon(this.rule, 'rerollCost', REROLL_COST); }

  xpNeeded(p) { return p.level >= MAX_LEVEL ? 0 : XP_TO_LEVEL[p.level]; }

  changed() { this.onChange(); }

  banner(p, text, kind) {
    if (p.isHuman) this.onBanner(p.id, text, kind);
  }

  // ------------------------------------------------------------ actions
  // Entry point for player input, local or remote. Returns true if state changed.
  dispatch(pid, a) {
    const p = this.players[pid];
    if (!p || !p.isHuman || !p.alive || !a || this.phase === 'gameover') return false;
    switch (a.type) {
      case 'buy': return Number.isInteger(a.i) && a.i >= 0 && a.i < p.shop.length && this.buy(p, a.i);
      case 'augment': return Number.isInteger(a.i) && this.pickAugment(p, a.i);
      case 'reroll': return this.reroll(p);
      case 'xp': return this.buyXp(p);
      case 'sell': return validLoc(a.loc) && this.sell(p, a.loc);
      case 'move': {
        const ok = moveUnit(p, a.from, a.to, this.boardLocked);
        if (ok) this.changed();
        return ok;
      }
      case 'lock': this.toggleLock(p); return true;
      case 'ready': return this.setReady(p, a.ready !== false);
      default: return false;
    }
  }

  setReady(p, ready) {
    if (this.phase !== 'planning') return false;
    if (ready && p.augChoices.length) return false; // pick an augment first
    p.ready = ready;
    this.changed();
    return true;
  }

  // A remote player left: a bot takes over their seat.
  dropPlayer(pid) {
    const p = this.players[pid];
    if (!p || !p.isHuman) return;
    p.isHuman = false;
    p.ready = false;
    p.name = `${p.name} (left)`;
    if (this.phase === 'planning' && p.alive) this.aiTurn(p);
    this.checkGameOver();
    this.changed();
  }

  // ------------------------------------------------------------ shop & pool
  // skip: unit keys this player shouldn't be offered (see maxedKeys).
  pickFromPool(level, skip = null) {
    const odds = SHOP_ODDS[level];
    let roll = Math.random() * 100;
    let cost = 1;
    for (let i = 0; i < 5; i++) {
      if (roll < odds[i]) { cost = i + 1; break; }
      roll -= odds[i];
    }
    // If the rolled cost is sold out, use the nearest cost this level can roll (cheaper on a
    // tie). Never a cost the level can't roll: if all of those are sold out, the slot is empty.
    const allowed = [1, 2, 3, 4, 5].filter((c) => odds[c - 1] > 0)
      .sort((a, b) => (Math.abs(a - cost) - Math.abs(b - cost)) || (a - b));
    for (const c of allowed) {
      const keys = Object.keys(UNITS).filter((k) => UNITS[k].cost === c && !UNITS[k].mythic && this.pool[k] > 0
        && !(skip && skip.has(k)));
      const total = keys.reduce((s, k) => s + this.pool[k], 0);
      if (!total) continue;
      let r = Math.random() * total;
      for (const k of keys) {
        r -= this.pool[k];
        if (r < 0) return k;
      }
      return keys[keys.length - 1];
    }
    return null;
  }

  // Shop cards reserve their unit from the pool, so two players can never both
  // buy the last copy. Unbought cards go back when the shop is replaced.
  rollShop(p) {
    this.releaseShop(p);
    const skip = this.maxedKeys(p);
    p.shop = Array.from({ length: this.shopSize(p) }, () => {
      const key = this.pickFromPool(p.level, skip);
      if (key) this.pool[key]--;
      return key;
    });
  }

  // Units a player already has at 3★. They can't upgrade further, so that player's shop
  // and loot stop offering them (other players still can).
  maxedKeys(p) {
    return new Set(allUnits(p).filter((l) => l.unit.star === 3).map((l) => l.unit.key));
  }

  // A unit just reached 3★: swap any copies of it still in this player's shop for fresh cards.
  replaceMaxedCards(p, key) {
    const skip = this.maxedKeys(p);
    p.shop.forEach((k, i) => {
      if (k !== key) return;
      this.pool[k]++;
      const next = this.pickFromPool(p.level, skip);
      if (next) this.pool[next]--;
      p.shop[i] = next;
    });
  }

  // One roll per round for the whole lobby: maybe put a mythic that's still in the pool
  // into one random player's shop, replacing a card (which goes back to the pool).
  offerMythic() {
    if (this.round < MYTHIC_SHOP.fromRound || Math.random() * 100 >= MYTHIC_SHOP.chance) return;
    const keys = Object.keys(UNITS).filter((k) => UNITS[k].mythic && this.pool[k] > 0);
    const alive = this.alivePlayers().filter((p) => p.shop.length);
    if (!keys.length || !alive.length) return;
    const key = keys[rand(keys.length)];
    const p = alive[rand(alive.length)];
    const i = rand(p.shop.length);
    if (p.shop[i]) this.pool[p.shop[i]]++;
    p.shop[i] = key;
    this.pool[key]--;
    this.banner(p, `${UNITS[key].icon} A Mythic appears in your shop!`, 'star');
  }

  releaseShop(p) {
    for (const key of p.shop) if (key) this.pool[key]++;
    p.shop = [];
  }

  returnToPool(u) {
    this.pool[u.key] += Math.pow(3, u.star - 1);
  }

  combine(p, key) {
    let upgraded = false;
    let maxed = false;
    for (let star = 1; star <= 2; star++) {
      let copies = findCopies(p, key, star, !this.boardLocked);
      while (copies.length >= 3) {
        const [keep, a, b] = copies;
        setAt(p, a.loc, null);
        setAt(p, b.loc, null);
        setAt(p, keep.loc, makeInst(key, star + 1));
        upgraded = true;
        if (star + 1 === 3) maxed = true;
        copies = findCopies(p, key, star, !this.boardLocked);
      }
    }
    if (maxed) this.replaceMaxedCards(p, key);
    return upgraded;
  }

  combineAll(p) {
    for (const k of new Set(allUnits(p).map((l) => l.unit.key))) this.combine(p, k);
  }

  buy(p, i) {
    const key = p.shop[i];
    if (!this.canBuy(p, key)) return false;
    p.gold -= UNITS[key].cost;
    p.shop[i] = null; // already taken from the pool when the shop rolled
    const unit = makeInst(key);
    const slot = p.bench.indexOf(null);
    if (slot >= 0) p.bench[slot] = unit;
    else p.bench.push(unit); // temporary 10th slot, consumed by the combine below
    const up = this.combine(p, key);
    while (p.bench.length > BENCH_SIZE) {
      const extra = p.bench.pop();
      if (extra) {
        const idx = p.bench.indexOf(null);
        if (idx >= 0) p.bench[idx] = extra;
        else { this.returnToPool(extra); p.gold += sellValue(extra); }
      }
    }
    if (up) this.banner(p, '★ Star up!', 'star');
    this.changed();
    return true;
  }

  shopSize(p) {
    return SHOP_SIZE + (has(p.augments, 'recruiter') ? 1 : 0) + ruleEcon(this.rule, 'shopBonus', 0);
  }

  reroll(p) {
    if (p.freeReroll) p.freeReroll = false;
    else if (p.gold < this.rerollCost()) return false;
    else p.gold -= this.rerollCost();
    this.rollShop(p);
    this.changed();
    return true;
  }

  // ------------------------------------------------------------ augments
  pickAugment(p, i) {
    const id = p.augChoices[i];
    if (!id) return false;
    p.augChoices = [];
    p.augments.push(id);
    if (id === 'windfall') p.gold += 12;
    if (id === 'secondwind') p.hp = Math.min(100, p.hp + 25);
    if (id === 'bargain') p.freeReroll = true;
    if (id === 'recruiter') this.rollShop(p);
    if (id === 'luckyfind') {
      for (let n = 0; n < 2; n++) {
        const keys = Object.keys(UNITS).filter((k) => UNITS[k].cost === 2 && this.pool[k] > 0);
        const slot = p.bench.indexOf(null);
        if (!keys.length) break;
        if (slot < 0) { p.gold += 2; continue; }
        const key = keys[rand(keys.length)];
        this.pool[key]--;
        p.bench[slot] = makeInst(key);
        this.combine(p, key);
      }
    }
    this.banner(p, `${AUGMENTS[id].icon} ${AUGMENTS[id].name}`, 'star');
    this.changed();
    return true;
  }

  offerAugments(p) {
    const traits = new Set(allUnits(p).flatMap((l) => UNITS[l.unit.key].traits));
    p.augChoices = rollChoices(p.augments, traits);
  }

  // Bots test augments in simulated fights. With no one scouted yet: a crest for a trait
  // they're building, else a combat augment, else anything.
  aiPickAugment(p) {
    if (!p.augChoices.length) return;
    if (this.aiTestAugments(p)) return;
    const counts = countTraits(allUnits(p).map((l) => l.unit));
    const score = (id) => {
      const a = AUGMENTS[id];
      if (a.kind === 'crest') return 2 + (counts[a.crest] || 0);
      if (a.kind === 'combat') return 2.5;
      return 1 + Math.random();
    };
    let best = 0;
    p.augChoices.forEach((id, i) => { if (score(id) > score(p.augChoices[best])) best = i; });
    this.pickAugment(p, best);
  }

  // Fights with each combat choice against what opponents last fielded; economy picks
  // compete with a flat score that shrinks as the game goes on.
  aiTestAugments(p) {
    this.aiArrange(p);
    const foes = this.aiFoes(p, 14);
    if (!foes.length || !boardCount(p)) return false;
    const base = scoreBoard(this.fighter(p), foes, this.terrain);
    let best = 0;
    let bv = -Infinity;
    p.augChoices.forEach((id, i) => {
      let v = BOT_ECON.econAugment * Math.max(0, 1 - this.round / 24) + Math.random() * 0.02;
      if (AUGMENTS[id].kind !== 'econ') {
        p.augments.push(id);
        v = scoreBoard(this.fighter(p), foes, this.terrain) - base;
        p.augments.pop();
      }
      if (v > bv) { bv = v; best = i; }
    });
    this.pickAugment(p, best);
    return true;
  }

  aiBonus(p) { return traitBonus(p.augments, ruleTraitBonus(this.rule)); }

  // The line-up a bot is building towards: what it owns counts for more, and it only plans
  // for costs its level can find.
  aiPlan(p) {
    const size = Math.min(MAX_LEVEL, Math.max(7, p.level + 1));
    const odds = SHOP_ODDS[Math.min(MAX_LEVEL, p.level + 1)];
    const owned = {};
    for (const { unit } of allUnits(p)) owned[unit.key] = (owned[unit.key] || 0) + Math.pow(3, unit.star - 1);
    const cands = Object.keys(UNITS).filter((k) => owned[k] || (!UNITS[k].mythic && odds[UNITS[k].cost - 1] >= 8 && this.pool[k] > 2))
      .map((key) => {
        const n = owned[key] || 0;
        const c = UNITS[key].cost;
        const base = c * (c <= 3 ? 3 : 2);
        return { key, value: Math.max(base, n >= 9 ? 9 * c : 0) * (1 + BOT_ECON.planOwned * Math.min(1, n / 3)) };
      });
    return new Set(bestLineup(cands, size, this.aiBonus(p)).map((c) => c.key));
  }

  // Active traits for a player's team, including crests and the arena rule.
  tiersFor(p, team) {
    return activeTiers(team.map((s) => s.unit), traitBonus(p.augments, ruleTraitBonus(this.rule)));
  }

  // A player's combat modifiers: their augments plus the arena rule.
  modsFor(p) {
    return mergeMods(combatMods(p.augments), ruleMods(this.rule));
  }

  buyXp(p) {
    if (p.gold < XP_COST || p.level >= MAX_LEVEL) return false;
    p.gold -= XP_COST;
    this.addXp(p, 4);
    this.changed();
    return true;
  }

  addXp(p, n) {
    if (p.level >= MAX_LEVEL) return;
    p.xp += n;
    while (p.level < MAX_LEVEL && p.xp >= XP_TO_LEVEL[p.level]) {
      p.xp -= XP_TO_LEVEL[p.level];
      p.level++;
    }
    if (p.level >= MAX_LEVEL) p.xp = 0;
  }

  sell(p, loc) {
    const u = getAt(p, loc);
    if (!u) return false;
    if (loc.area === 'board' && this.boardLocked) return false;
    p.gold += sellValue(u);
    this.returnToPool(u);
    setAt(p, loc, null);
    this.changed();
    return true;
  }

  moveUnit(p, from, to) {
    const ok = moveUnit(p, from, to, this.boardLocked);
    if (ok) this.changed();
    return ok;
  }

  toggleLock(p) {
    p.locked = !p.locked;
    this.changed();
  }

  // Fill empty board slots from the bench (used when the timer expires).
  autoFill(p) {
    const order = [3, 2, 4, 1, 5, 0, 6];
    while (boardCount(p) < p.level) {
      let best = -1;
      p.bench.forEach((u, i) => {
        if (u && (best < 0 || sellValue(u) > sellValue(p.bench[best]))) best = i;
      });
      if (best < 0) return;
      const u = p.bench[best];
      const ranged = UNITS[u.key].range > 1;
      const rows = ranged ? [3, 2, 1, 0] : [0, 1, 2, 3];
      let placed = false;
      for (const y of rows) {
        for (const x of order) {
          if (!p.board[y][x]) { p.board[y][x] = u; p.bench[best] = null; placed = true; break; }
        }
        if (placed) break;
      }
      if (!placed) return;
    }
  }

  // ------------------------------------------------------------ flow
  start() {
    for (const p of this.players) this.banner(p, `${ruleIcon(this.rule)} Arena rule: ${ruleName(this.rule)}`, 'star');
    for (const p of this.players) {
      p.gold = 4;
      const key = this.pickFromPool(1);
      this.pool[key]--;
      p.bench[0] = makeInst(key);
    }
    this.secretStart();
    this.nextRound();
  }

  // Easter egg: a human named "crimson" starts with the Crimson Phoenix (while it's still in the pool).
  secretStart() {
    const p = this.players.find((q) => q.isHuman && q.name.trim().toLowerCase() === 'crimson');
    if (!p || this.pool.phoenix <= 0) return;
    this.pool.phoenix--;
    p.bench[p.bench.indexOf(null)] = makeInst('phoenix');
    this.banner(p, '🦅 The Crimson Phoenix answers your call!', 'star');
  }

  interestCap(p) {
    return ruleEcon(this.rule, 'interestCap', 5) + (has(p.augments, 'richer') ? 2 : 0);
  }

  income(p) {
    const interest = Math.min(this.interestCap(p), Math.floor(p.gold / 10));
    const s = Math.abs(p.streak);
    const streak = s >= 5 ? 3 : s >= 4 ? 2 : s >= 2 ? 1 : 0;
    return 5 + interest + streak + (has(p.augments, 'salary') ? 2 : 0) + ruleEcon(this.rule, 'goldBonus', 0);
  }

  nextRound() {
    this.round++;
    this.phase = 'planning';
    this.matches = [];
    this.botWork = [];
    const augRound = AUGMENT_ROUNDS.includes(this.round);
    this.updateTerrain();
    for (const p of this.alivePlayers()) {
      if (this.round > 1) {
        p.gold += this.income(p);
        this.addXp(p, (has(p.augments, 'learner') ? 4 : 2) + ruleEcon(this.rule, 'xpBonus', 0));
      }
      if (!p.locked || !p.shop.length) this.rollShop(p);
      p.ready = false;
      p.freeReroll = has(p.augments, 'bargain');
      this.combineAll(p);
      if (augRound) this.offerAugments(p);
    }
    this.offerMythic(); // before the bots shop, so a bot can be the one offered it
    for (const p of this.alivePlayers()) {
      if (!p.isHuman) { this.aiPickAugment(p); this.aiTurn(p); }
    }
    this.timer = PLANNING_TIME + (augRound ? AUGMENT_EXTRA_TIME : 0);
    this.changed();
  }

  // A new terrain layout every few rounds (every round under Shifting Sands).
  updateTerrain() {
    const epoch = Math.floor((this.round - 1) / terrainShiftEvery(this.rule));
    if (epoch === this.terrainEpoch) return;
    this.terrainEpoch = epoch;
    this.terrain = makeTerrain((this.terrainSeed + epoch * 0x9E3779B1) >>> 0, terrainTiles(this.rule));
    if (this.round > 1) for (const p of this.alivePlayers()) this.banner(p, '🗺️ The arena shifts!', 'star');
  }

  // Fight snapshot of a board. Mythics carry their current power as a scale.
  teamOf(p) {
    return boardUnits(p).map((b) => {
      const unit = { key: b.unit.key, star: b.unit.star };
      if (UNITS[b.unit.key].mythic) unit.scale = mythicScale(this.round, p.level);
      return { unit, x: b.x, y: b.y };
    });
  }

  // Fair rotation: everyone faces every remaining opponent once before any
  // repeat. With an odd count, the ghost fight (BYE) is one more opponent.
  makeMatches() {
    const alive = this.alivePlayers();
    if (isPveRound(this.round)) return alive.map((p) => ({ a: p, b: null, pve: true }));
    const pairs = this.pickPairs(alive.map((p) => p.id));
    const out = [];
    for (const [i, j] of pairs) {
      if (i === BYE || j === BYE) {
        const lone = this.players[i === BYE ? j : i];
        const others = alive.filter((p) => p !== lone);
        out.push({ a: lone, b: others[rand(others.length)], ghost: true });
      } else {
        // Random side so neither player is always the mirrored one.
        const [a, b] = Math.random() < 0.5 ? [i, j] : [j, i];
        out.push({ a: this.players[a], b: this.players[b] });
      }
    }
    return out;
  }

  // Chooses this round's pairs and records them in the rotation.
  pickPairs(ids) {
    const pairs = this.choosePairs(ids);
    for (const [i, j] of pairs) {
      this.cycleMet.add(pairKey(i, j));
      this.lastMet[pairKey(i, j)] = this.round;
    }
    return pairs;
  }

  choosePairs(ids) {
    const verts = ids.length % 2 ? [...ids, BYE] : ids.slice();
    const allPairs = [];
    for (let x = 0; x < verts.length; x++) {
      for (let y = x + 1; y < verts.length; y++) allPairs.push(pairKey(verts[x], verts[y]));
    }
    // Drop pairs involving eliminated players; start a new cycle once everyone has met.
    const live = new Set(allPairs);
    for (const k of this.cycleMet) if (!live.has(k)) this.cycleMet.delete(k);
    if (allPairs.every((k) => this.cycleMet.has(k))) this.cycleMet.clear();

    const options = shuffle(perfectMatchings(verts));
    const met = this.cycleMet;
    const repeats = (m) => m.filter(([i, j]) => met.has(pairKey(i, j))).length;
    const staleness = (m) => m.reduce((s, [i, j]) => s + (this.lastMet[pairKey(i, j)] || 0), 0);

    // Fresh matchings that still leave a way to finish the cycle without repeats.
    const fresh = options.filter((m) => !repeats(m));
    if (fresh.length) {
      const unmetDeg = new Map(verts.map((v) => [v, 0]));
      for (const k of allPairs) {
        if (met.has(k)) continue;
        const [i, j] = k.split(':').map(Number);
        unmetDeg.set(i, unmetDeg.get(i) + 1);
        unmetDeg.set(j, unmetDeg.get(j) + 1);
      }
      // A full no-repeat finish only exists when every player has the same number of
      // opponents left; after an elimination that's often false, so skip the lookahead.
      const regular = new Set(unmetDeg.values()).size === 1;
      if (regular) {
        const memo = new Map();
        const ok = fresh.find((m) => canFinish(options, new Set([...met, ...m.map(([i, j]) => pairKey(i, j))]), allPairs, memo));
        if (ok) return ok;
      }
      return fresh[0];
    }
    // Otherwise fewest repeats, then the opponents met longest ago.
    options.sort((a, b) => (repeats(a) - repeats(b)) || (staleness(a) - staleness(b)));
    return options[0];
  }

  // The match a player watches: the one they fight in (not one where they are only a ghost).
  matchOf(p) {
    return this.matches.find((m) => m.a === p || (m.b === p && !m.ghost)) || null;
  }

  startCombat() {
    if (this.phase !== 'planning') return;
    this.runBotWork(this.aliveHumans().length ? BOT_TUNE.flushMs : Infinity);
    this.botWork = [];
    for (const p of this.alivePlayers()) {
      // Anyone who ran out of time without choosing gets a random augment.
      if (p.augChoices.length) this.pickAugment(p, rand(p.augChoices.length));
      this.autoFill(p);
    }
    this.phase = 'combat';
    for (const p of this.alivePlayers()) p.scouted = this.fighter(p);
    this.matches = this.makeMatches();
    // Every fight is resolved here, instantly. Viewers replay it from (teams, seed, augment effects).
    let longest = 0;
    for (const m of this.matches) {
      m.teamA = this.teamOf(m.a);
      m.teamB = m.pve ? creepWave(this.round) : this.teamOf(m.b);
      m.seed = randomSeed();
      m.opts = {
        seed: m.seed,
        tiersA: this.tiersFor(m.a, m.teamA),
        modsA: this.modsFor(m.a),
        tiersB: m.pve ? null : this.tiersFor(m.b, m.teamB),
        modsB: m.pve ? null : this.modsFor(m.b),
        terrain: this.terrain,
      };
      m.combat = new Combat(m.teamA, m.teamB, { ...m.opts, record: false }).runToEnd();
      const watched = m.a.isHuman || (!m.ghost && m.b && m.b.isHuman);
      if (watched) longest = Math.max(longest, m.combat.time);
    }
    this.combatClock = 0;
    this.combatDur = longest;
    this.postCombat = POST_COMBAT;
    this.changed();
    if (!this.aliveHumans().length) this.finishCombat();
  }

  // Base HP lost on a defeat, by stage. Tuned with survivorDamage so games last ~30 rounds
  // and most players see level 8 before the end (was ~25 rounds, ending as level 8 arrived).
  stageDamage() {
    const r = this.round;
    if (r <= 6) return 1;
    if (r <= 12) return 2;
    if (r <= 18) return 4;
    if (r <= 24) return 6;
    return 9;
  }

  // Applies a lost fight's damage to a player; returns the damage actually taken.
  takeDamage(p, dmg) {
    dmg = Math.ceil(dmg * (1 + ruleEcon(this.rule, 'dmgPct', 0) / 100));
    if (has(p.augments, 'thickskin')) dmg = Math.ceil(dmg * 0.7);
    p.hp -= dmg;
    if (has(p.augments, 'underdog')) p.gold += 2;
    return dmg;
  }

  survivorDamage(combat, side) {
    return Math.round(0.75 * combat.survivors(side).reduce((s, u) => s + u.star, 0)); // 3/4 HP per surviving enemy star
  }

  pveLoot(p) {
    const r = this.round;
    const maxCost = r < 5 ? 1 : r < 12 ? 2 : r < 20 ? 3 : 4;
    const skip = this.maxedKeys(p);
    const keys = Object.keys(UNITS).filter((k) => UNITS[k].cost <= maxCost && UNITS[k].cost >= maxCost - 1 && this.pool[k] > 0
      && !skip.has(k));
    const slot = p.bench.indexOf(null);
    if (!keys.length || slot < 0) { p.gold += maxCost; return `+${maxCost} gold`; }
    const key = keys[rand(keys.length)];
    this.pool[key]--;
    p.bench[slot] = makeInst(key);
    this.combine(p, key);
    return `loot: ${UNITS[key].name}`;
  }

  finishCombat() {
    for (const m of this.matches) {
      const c = m.combat;
      const w = c.winner;
      if (m.pve) {
        const p = m.a;
        if (w === 'A') {
          const gold = 2 + (has(p.augments, 'hunter') ? 4 : 0);
          p.gold += gold;
          const loot = this.pveLoot(p);
          this.banner(p, `Victory! +${gold} gold, ${loot}`, 'win');
        } else {
          const dmg = this.takeDamage(p, 2 + this.survivorDamage(c, 'B'));
          const kills = c.units.filter((u) => u.side === 'B' && !u.alive).length;
          p.gold += kills;
          this.banner(p, `Defeat... -${dmg} HP (+${kills} gold)`, 'loss');
        }
        continue;
      }
      const results = [[m.a, 'A', 'B']];
      if (!m.ghost) results.push([m.b, 'B', 'A']);
      for (const [p, mine, theirs] of results) {
        if (w === mine) {
          p.gold += 1;
          p.streak = p.streak > 0 ? p.streak + 1 : 1;
          this.banner(p, 'Victory! +1 gold', 'win');
        } else {
          const dmg = this.takeDamage(p, this.stageDamage() + this.survivorDamage(c, theirs));
          p.streak = p.streak < 0 ? p.streak - 1 : -1;
          this.banner(p, `${w === 'draw' ? 'Draw' : 'Defeat'}... -${dmg} HP`, 'loss');
        }
      }
    }

    // Eliminations: worse HP this round -> worse placement.
    const dead = this.alivePlayers().filter((p) => p.hp <= 0).sort((a, b) => b.hp - a.hp);
    let place = this.alivePlayers().length;
    for (const p of dead.slice().reverse()) {
      p.alive = false;
      p.placement = place--;
      for (const l of allUnits(p)) this.returnToPool(l.unit);
      this.releaseShop(p);
      p.board = emptyBoard();
      p.bench = Array(BENCH_SIZE).fill(null);
    }

    if (this.checkGameOver()) return;
    this.phase = 'results';
    this.timer = RESULTS_TIME;
    this.changed();
  }

  // Ends the game when one player is left, or every human has been knocked out.
  checkGameOver() {
    const alive = this.alivePlayers();
    const hadHumans = this.players.some((p) => p.isHuman);
    if (alive.length > 1 && !(hadHumans && !this.aliveHumans().length)) return false;
    // Rank the survivors by HP so every player gets a final placement.
    alive.sort((a, b) => b.hp - a.hp).forEach((p, i) => { p.placement = i + 1; });
    this.phase = 'gameover';
    this.changed();
    return true;
  }

  update(dt) {
    if (this.phase === 'planning') {
      this.timer -= dt;
      this.runBotWork(BOT_TUNE.frameMs);
      const humans = this.aliveHumans();
      if (this.timer <= 0 || (humans.length && humans.every((p) => p.ready))) this.startCombat();
    } else if (this.phase === 'combat') {
      if (this.combatClock < this.combatDur) {
        this.combatClock += dt * this.speed;
      } else {
        this.postCombat -= dt;
        if (this.postCombat <= 0) this.finishCombat();
      }
    } else if (this.phase === 'results') {
      this.timer -= dt;
      if (this.timer <= 0) this.nextRound();
    }
  }

  // ------------------------------------------------------------ snapshots
  // Everything one player's screen needs, as plain JSON-safe data.
  viewFor(pid) {
    const me = this.players[pid];
    const m = this.phase === 'combat' || this.phase === 'results' ? this.matchOf(me) : null;
    let match = null;
    if (m) {
      const flip = m.b === me;
      const opp = flip ? m.a : m.b;
      match = {
        seed: m.seed, teamA: m.teamA, teamB: m.teamB, opts: m.opts, flip,
        pve: !!m.pve, ghost: !!m.ghost && !flip,
        oppId: opp ? opp.id : -1, oppName: opp ? opp.name : 'Monsters',
      };
    }
    return structuredClone({
      pid,
      round: this.round,
      phase: this.phase,
      timer: this.timer,
      speed: this.speed,
      rule: this.rule,
      terrain: this.terrain,
      me: {
        id: me.id, name: me.name, hp: me.hp, gold: me.gold, level: me.level, xp: me.xp,
        board: me.board, bench: me.bench, shop: me.shop, locked: me.locked, ready: me.ready,
        streak: me.streak, alive: me.alive, placement: me.placement,
        augments: me.augments, augChoices: me.augChoices, freeReroll: me.freeReroll,
      },
      // Everyone's live board, bench, gold and streak are public so players can scout each other.
      players: this.players.map((p) => ({
        id: p.id, name: p.name, hp: p.hp, level: p.level, alive: p.alive,
        placement: p.placement, isHuman: p.isHuman, ready: p.ready, augments: p.augments,
        board: p.board, bench: p.bench, gold: p.gold, streak: p.streak,
      })),
      match,
      // Every fight this round, so a scout can replay anyone's fight (see main.js syncReplay).
      fights: this.phase === 'combat' || this.phase === 'results' ? this.matches.map((f) => ({
        aId: f.a.id, bId: f.b ? f.b.id : -1, ghost: !!f.ghost, pve: !!f.pve,
        teamA: f.teamA, teamB: f.teamB, opts: f.opts,
      })) : [],
    });
  }

  // ------------------------------------------------------------ bots
  // Gold a bot won't spend below this turn. Like a strong human player, bots trade some early
  // HP for interest: they never drop below the interest tier they've reached until their spike
  // round, then spend the bank at once on levels and rerolls. Near death they spend everything.
  aiReserve(p) {
    const r = this.round;
    if (p.hp <= BOT_ECON.panicHp || r < BOT_ECON.bankFrom) return 0;
    if (r >= p.spikeRound) return BOT_ECON.lateReserve;
    return 10 * Math.min(this.interestCap(p), Math.floor(p.gold / 10));
  }

  aiTurn(p) {
    const r = this.round;
    const reserve = this.aiReserve(p);
    const panic = p.hp <= BOT_ECON.panicHp;
    const spike = r >= p.spikeRound;
    // Fast 8 bots buy no early levels (beyond gold over the interest cap). At their spike the
    // whole bank goes on reaching level 8, and only then do they reroll.
    const fast8 = p.fast8 && !panic;
    let targetLevel = r < 5 ? 0 : Math.min(MAX_LEVEL, Math.floor(r / BOT_ECON.levelPace));
    if (fast8) targetLevel = spike ? Math.max(8, targetLevel) : 0;
    const xpFloor = () => (fast8 && spike && p.level < 8 ? 0 : reserve);

    this.aiArrange(p);
    const plan = r >= 5 ? this.aiPlan(p) : null;
    while (p.level < targetLevel && p.gold - XP_COST >= xpFloor() && this.buyXp(p));
    const spending = panic || (spike && (!fast8 || p.level >= 8));
    this.aiShop(p, reserve, plan);
    const maxRolls = spending ? BOT_ECON.rolls : 0;
    // A free reroll (Bargain Hunter) never costs interest, so always use it.
    for (let rolls = 0; p.freeReroll || (rolls < maxRolls && p.gold - this.rerollCost() >= reserve); rolls++) {
      this.reroll(p);
      this.aiShop(p, reserve, plan);
    }
    // Gold past the interest cap earns nothing, so turn it into levels.
    if (!panic) {
      const full = 10 * this.interestCap(p);
      while (p.gold - XP_COST >= full && this.buyXp(p));
    }
    this.aiArrange(p);
    this.aiCleanBench(p);
    this.botWork.push(this.aiTune(p));
  }

  // A player's team as a fight sees it.
  fighter(p) {
    const team = this.teamOf(p);
    return { team, tiers: this.tiersFor(p, team), mods: this.modsFor(p) };
  }

  // The teams a bot might face this round: monsters, or the boards that players it hasn't
  // met in this rotation fought with last round (so a bot never sees this turn's moves).
  aiFoes(p, fights = BOT_TUNE.fights) {
    const pve = isPveRound(this.round);
    let foes;
    if (pve) foes = [{ team: creepWave(this.round), tiers: null, mods: null }];
    else {
      const others = this.alivePlayers().filter((q) => q !== p && q.scouted && q.scouted.team.length);
      const due = others.filter((q) => !this.cycleMet.has(pairKey(p.id, q.id)));
      foes = (due.length ? due : others).map((q) => q.scouted);
    }
    if (!foes.length) return [];
    shuffle(foes);
    return Array.from({ length: fights }, (_, i) => ({
      ...foes[i % foes.length], seed: randomSeed(), flip: !pve && Math.random() < 0.5,
    }));
  }

  // Tries small changes to a bot's board and keeps those that fight better. Yields between
  // tries so the work can be spread over frames.
  * aiTune(p) {
    const foes = this.aiFoes(p);
    if (!foes.length || !boardCount(p)) return;
    let best = scoreBoard(this.fighter(p), foes, this.terrain);
    for (let n = 0; n < BOT_TUNE.tries; n++) {
      yield;
      if (!p.alive || p.isHuman) return;
      const undo = randomChange(p.board, p.bench, rand);
      if (!undo) continue;
      const score = scoreBoard(this.fighter(p), foes, this.terrain);
      if (score > best) best = score;
      else undo();
    }
  }

  // Runs queued bot work for up to `ms`; bots take turns so each gets a fair share.
  runBotWork(ms) {
    const end = performance.now() + ms;
    while (this.botWork.length && performance.now() < end) {
      const work = this.botWork.shift();
      if (!work.next().done) this.botWork.push(work);
    }
  }

  // From round 8, sell cheap bench units that aren't going anywhere: a 1★ 1- or 2-cost
  // with no other copy owned. Without this, bots sit on most of the 1-cost pool and
  // nobody else can find copies to upgrade.
  aiCleanBench(p) {
    if (this.round < 8) return;
    p.bench.forEach((u, i) => {
      if (!u || u.star !== 1 || UNITS[u.key].cost > 2) return;
      if (allUnits(p).filter((l) => l.unit.key === u.key).length > 1) return;
      this.sell(p, { area: 'bench', i });
    });
  }

  // From round 5: buy for the plan, for star-ups of units worth fielding, or to fill the board.
  aiWant(p, key, plan) {
    const d = UNITS[key];
    const owned = allUnits(p).map((l) => l.unit);
    if (d.mythic || owned.length < p.level + 1) return true;
    const mine = owned.filter((u) => u.key === key);
    const ones = mine.filter((u) => u.star === 1).length;
    if (ones === 2) return true; // makes a 2★ now
    if (plan.has(key)) return true;
    if (boardUnits(p).some((b) => b.unit.key === key)) return d.cost >= 2 || this.round < 10;
    return mine.length > 0 && this.round < 10;
  }

  aiShop(p, reserve, plan = null) {
    for (let i = 0; i < p.shop.length; i++) {
      const key = p.shop[i];
      if (!key) continue;
      const owned = allUnits(p).map((l) => l.unit);
      const tc = countTraits(owned);
      const d = UNITS[key];
      const copies = owned.filter((u) => u.key === key).length;
      const traitScore = d.traits.reduce((s, t) => s + (tc[t] || 0), 0);
      // From level 7, 4- and 5-cost units are worth picking up on sight (A/B: placement 4.24 vs 4.76).
      const carry = !d.mythic && d.cost >= 4 && p.level >= 7;
      const want = d.mythic || carry || copies > 0 || owned.length < p.level + 2 || (traitScore >= 3 && owned.length < p.level + 5);
      if (plan ? !this.aiWant(p, key, plan) : !want) continue;
      // From round 10, only buy a 1-cost if it completes a star-up right away, so bots don't
      // sit on the cheap pool once they've moved on to pricier units.
      if (d.cost === 1 && !(plan && plan.has(key)) && this.round >= 10 && findCopies(p, key, 1, true).length < 2) continue;
      const floor = d.mythic ? 0 : copies > 0 || carry ? reserve * BOT_ECON.pairDip : reserve; // always grab a mythic
      if (p.gold - d.cost < floor) continue;
      if (!this.canBuy(p, key)) {
        this.aiTrimBench(p, 1);
        if (!this.canBuy(p, key)) continue;
      }
      this.buy(p, i);
    }
  }

  aiValue(p, u, counts) {
    const d = UNITS[u.key];
    let v = d.cost * Math.pow(3, u.star - 1);
    for (const t of d.traits) v += (counts[t] || 0) * 0.4;
    return v;
  }

  // Sell the least valuable bench units without pairs until `free` slots exist.
  aiTrimBench(p, free) {
    const counts = countTraits(allUnits(p).map((l) => l.unit));
    while (p.bench.filter((b) => !b).length < free) {
      let worst = -1;
      let wv = Infinity;
      p.bench.forEach((u, i) => {
        if (!u) return;
        const pairs = allUnits(p).filter((l) => l.unit.key === u.key && l.unit.star === u.star).length;
        const v = this.aiValue(p, u, counts) + (pairs >= 2 ? 6 : 0);
        if (v < wv) { wv = v; worst = i; }
      });
      if (worst < 0) return;
      this.sell(p, { area: 'bench', i: worst });
    }
  }

  // The strongest line-up it can field by unit power and traits (crests and the arena rule
  // included). aiTune then refines it with simulated fights.
  aiPickBoard(p, units) {
    const cands = units.map((u) => ({ u, key: u.key, value: UNITS[u.key].cost * Math.pow(3, u.star - 1) }));
    const onBoard = bestLineup(cands, p.level, this.aiBonus(p)).map((c) => c.u);
    return { onBoard, rest: units.filter((u) => !onBoard.includes(u)) };
  }

  aiArrange(p) {
    const units = allUnits(p).map((l) => l.unit);
    p.board = emptyBoard();
    p.bench = Array(BENCH_SIZE).fill(null);
    const { onBoard, rest } = this.aiPickBoard(p, units);
    const counts = countTraits(units);
    rest.sort((a, b) => this.aiValue(p, b, counts) - this.aiValue(p, a, counts)); // worst last, so overflow sells those

    const order = [3, 2, 4, 1, 5, 0, 6];
    const melee = onBoard.filter((u) => UNITS[u.key].range <= 1)
      .sort((a, b) => UNITS[b.key].armor - UNITS[a.key].armor);
    const ranged = onBoard.filter((u) => UNITS[u.key].range > 1);
    melee.forEach((u, i) => { p.board[i < 7 ? 0 : 1][order[i % 7]] = u; });
    ranged.forEach((u, i) => { p.board[i < 7 ? 3 : 2][order[i % 7]] = u; });
    // Slide a unit from the same row onto each empty terrain hex.
    for (const t of this.terrain) {
      const row = p.board[t.y];
      if (row[t.x]) continue;
      const from = row.findIndex((u, x) => u && !terrainAt(this.terrain, x, t.y));
      if (from >= 0) { row[t.x] = row[from]; row[from] = null; }
    }

    rest.forEach((u, i) => {
      if (i < BENCH_SIZE) p.bench[i] = u;
      else { p.gold += sellValue(u); this.returnToPool(u); }
    });
    this.aiTrimBench(p, 2);
  }
}
