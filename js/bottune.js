// Bot board tuning: judges a board by simulating fights against the boards its possible
// opponents fielded last round (what a player could scout). Used by aiTune in game.js.

import { UNITS } from './data.js';
import { Combat, traitTier } from './combat.js';

// How well `mine` does against `foes`, from -1 (wiped out everywhere) to 1. Half of it is
// wins; the other half is how much of each team was left, so close losses still guide the search.
// mine: { team, tiers, mods }. Each foe is the same plus a fixed seed and side (flip = the foe
// is team A), so boards are always compared under the same luck.
export function scoreBoard(mine, foes, terrain) {
  if (!foes.length) return 0;
  let total = 0;
  for (const f of foes) {
    const [a, b] = f.flip ? [f, mine] : [mine, f];
    const c = new Combat(a.team, b.team, {
      seed: f.seed, record: false, terrain,
      tiersA: a.tiers, modsA: a.mods, tiersB: b.tiers, modsB: b.mods,
    }).runToEnd();
    const me = f.flip ? 'B' : 'A';
    const sum = { A: 0, B: 0 };
    const all = { A: 0, B: 0 };
    for (const u of c.units) {
      all[u.side]++;
      if (u.alive) sum[u.side] += u.hp / u.maxHp;
    }
    const left = (side) => sum[side] / Math.max(1, all[side]);
    total += (c.winner === me ? 0.5 : -0.5) + 0.5 * (left(me) - left(f.flip ? 'A' : 'B'));
  }
  return total / foes.length;
}

// Makes one random change to a board: moves or swaps a unit, or swaps in a bench unit.
// Returns a function that undoes it, or null if nothing changed.
export function randomChange(board, bench, rand) {
  const W = board[0].length;
  const H = board.length;
  const filled = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (board[y][x]) filled.push([x, y]);
  if (!filled.length) return null;
  const [x, y] = filled[rand(filled.length)];
  const subs = bench.map((u, i) => (u ? i : -1)).filter((i) => i >= 0);
  let swap;
  if (subs.length && rand(3) === 0) {
    const i = subs[rand(subs.length)];
    if (board[y][x].key === bench[i].key && board[y][x].star === bench[i].star) return null;
    swap = () => { [board[y][x], bench[i]] = [bench[i], board[y][x]]; };
  } else {
    const tx = rand(W);
    const ty = rand(H);
    if (tx === x && ty === y) return null;
    swap = () => { [board[y][x], board[ty][tx]] = [board[ty][tx], board[y][x]]; };
  }
  swap();
  return swap;
}

// ------------------------------------------------------------ line-ups
// A candidate is { key, value }; value is its raw power (about cost x 3 per star).

const TRAIT_WORTH = 0.2; // each tier makes a trait's units worth this much more

// Value of a line-up: raw power, plus a share of its units' power for each active trait tier.
// A unit type only counts once for traits. bonus is extra trait count (crests, arena rule).
function lineupValue(team, bonus) {
  const counts = {};
  const power = {};
  const seen = new Set();
  let total = 0;
  for (const c of team) {
    const dupe = seen.has(c.key);
    seen.add(c.key);
    total += dupe ? c.value * 0.8 : c.value;
    for (const t of UNITS[c.key].traits) {
      if (!dupe) counts[t] = (counts[t] || 0) + 1;
      power[t] = (power[t] || 0) + c.value;
    }
  }
  for (const t in counts) {
    const tier = traitTier(t, counts[t] + ((bonus && bonus[t]) || 0));
    if (tier >= 0) total += TRAIT_WORTH * (tier + 1) * power[t];
  }
  return total;
}

// The best `size` candidates together: start from the strongest, then swap while it helps.
export function bestLineup(candidates, size, bonus) {
  const all = candidates.slice().sort((a, b) => b.value - a.value);
  const team = all.slice(0, size);
  const rest = all.slice(size);
  let best = lineupValue(team, bonus);
  for (let pass = 0; pass < 4; pass++) {
    let improved = false;
    // Single swaps, then pairs of units joining together (a lone unit rarely completes a trait).
    for (let i = 0; i < team.length; i++) {
      for (let j = 0; j < rest.length; j++) {
        [team[i], rest[j]] = [rest[j], team[i]];
        const v = lineupValue(team, bonus);
        if (v > best + 1e-9) { best = v; improved = true; } else [team[i], rest[j]] = [rest[j], team[i]];
      }
    }
    if (improved) continue;
    for (let i = 0; i < team.length; i++) {
      for (let k = i + 1; k < team.length; k++) {
        for (let j = 0; j < rest.length; j++) {
          for (let l = j + 1; l < rest.length; l++) {
            if (!UNITS[rest[j].key].traits.some((t) => UNITS[rest[l].key].traits.includes(t))) continue;
            [team[i], rest[j]] = [rest[j], team[i]];
            [team[k], rest[l]] = [rest[l], team[k]];
            const v = lineupValue(team, bonus);
            if (v > best + 1e-9) { best = v; improved = true; } else {
              [team[i], rest[j]] = [rest[j], team[i]];
              [team[k], rest[l]] = [rest[l], team[k]];
            }
          }
        }
      }
    }
    if (!improved) break;
  }
  return team;
}
