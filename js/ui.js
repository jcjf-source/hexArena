// DOM UI: top bar, shop, synergies, lobby, unit info, and input handling.
// Reads the player's snapshot (session.view) and sends actions (session.act).

import { UNITS, TRAITS, COST_COLORS, XP_TO_LEVEL, MAX_LEVEL, MYTHIC_POWER, fillTemplate, mythicScale } from './data.js';
import { countTraits, traitTier, getDef } from './combat.js';
import {
  sellValue, REROLL_COST, XP_COST, getAt, boardUnits, boardCount, allUnits, canBuy,
} from './game.js';
import { AUGMENTS, traitBonus } from './augments.js';
import { play, isMuted, setMuted } from './audio.js';
import { ruleName, ruleIcon, ruleDesc, ruleEcon, ruleTraitBonus } from './rules.js';
import { TERRAIN, terrainAt } from './terrain.js';

const terrainInfoHTML = (type) => {
  const t = TERRAIN[type];
  return `
    <div class="info-head"><span class="info-icon">${t.icon}</span>
      <div><div class="info-name">${t.name}</div><div class="muted">Terrain</div></div></div>
    <div class="ability"><div class="ab-desc">${t.desc}</div></div>`;
};

const KIND_LABEL = { econ: 'Economy', combat: 'Combat', crest: 'Crest' };

function augmentInfoHTML(id) {
  const a = AUGMENTS[id];
  return `
    <div class="info-head"><span class="info-icon">${a.icon}</span>
      <div><div class="info-name">${a.name}</div><div class="muted">${KIND_LABEL[a.kind]} augment</div></div></div>
    <div class="ability"><div class="ab-desc">${a.desc}</div></div>`;
}

const $ = (id) => document.getElementById(id);

export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const ordinal = (n) => `${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}`;

function traitChips(def) {
  return def.traits.map((t) => `<span class="chip">${TRAITS[t].icon} ${TRAITS[t].name}</span>`).join('');
}

// power: a mythic's current power multiplier when not in a live fight (see mythicScale).
export function unitInfoHTML(key, star, live, power = 1) {
  const def = getDef(key);
  const scale = live ? (live.scale || 1) : power;
  const m = [1, 1.8, 3.24][star - 1] * scale;
  const hp = live ? `${Math.ceil(live.hp)} / ${Math.round(live.maxHp)}` : Math.round(def.hp * m);
  const ad = Math.round(live ? live.ad : def.ad * m);
  const as = (live ? live.as : def.as).toFixed(2);
  const armor = Math.round(live ? live.armor : def.armor);
  const mr = Math.round(live ? live.mr : def.mr);
  const mana = def.mana ? (live ? `${Math.floor(live.mana)} / ${live.maxMana}` : `${def.mana[0]} / ${def.mana[1]}`) : '—';
  const stars = def.mythic ? '<span class="mythic-tag">Mythic</span>'
    : def.traits.length ? `<span class="stars s${star}">${'★'.repeat(star)}</span>` : '';
  // Mythic spell numbers scale with power, so show the scaled values.
  const abVals = def.mythic && def.ability
    ? Object.fromEntries(Object.entries(def.ability).map(([k, v]) => [k, k === 'dmg' || k === 'amount' ? v.map((x) => Math.round(x * scale)) : v]))
    : def.ability;
  const ab = def.ability
    ? `<div class="ability"><div class="ab-name">${def.ability.name}</div><div class="ab-desc">${fillTemplate(def.ability.desc, abVals, star)}</div></div>`
    : '';
  const passive = def.passive
    ? `<div class="ability"><div class="ab-name">${def.passive.name} <span class="muted">(passive)</span></div><div class="ab-desc">${fillTemplate(def.passive.desc, { dmg: Math.round(def.passive.dmg * scale) })}</div></div>`
    : '';
  const P = MYTHIC_POWER;
  const mythicNote = def.mythic ? `<div class="mythic-power"><b>Power ${Math.round(scale * 100)}%</b>: grows with the round and its owner's level,
    from ${Math.round(P.min * 100)}% to ${Math.round(P.max * 100)}% (full at round ${P.fullRound} and level ${P.fullLevel}). Scales HP, attack damage and spells.</div>
    <div class="muted">Only one exists in the whole game, and it can't be starred up.</div>` : '';
  const cost = def.traits.length ? `<span class="cost-tag" style="background:${COST_COLORS[def.cost]}">${def.cost}g</span>` : '';
  return `
    <div class="info-head"><span class="info-icon">${def.icon}</span>
      <div><div class="info-name">${def.name} ${stars}</div><div>${cost} ${traitChips(def)}</div></div></div>
    <div class="stats">
      <div>❤️ HP <b>${hp}</b></div><div>🔷 Mana <b>${mana}</b></div>
      <div>⚔️ AD <b>${ad}</b></div><div>⏱️ AS <b>${as}</b></div>
      <div>🛡️ Armor <b>${armor}</b></div><div>🔮 MR <b>${mr}</b></div>
      <div>🎯 Range <b>${def.range}</b></div>
    </div>${ab}${passive}${mythicNote}`;
}

// Trait effect sentence with every tier's value, the active one in bold: "+<b>20</b>/45%".
function traitEffect(key, tier) {
  const t = TRAITS[key];
  const vals = t.values.map((v, i) => (i === tier ? `<b>${v}</b>` : v)).join('/');
  return t.desc.replace('{v}', vals);
}

// Info panel content for a trait: every tier, and every unit that has it.
function traitInfoHTML(key, count, ownedKeys, whose = 'your') {
  const t = TRAITS[key];
  const tier = traitTier(key, count);
  const tiers = t.breakpoints.map((b, i) => `
    <div class="tier ${i === tier ? 'cur' : ''} ${count >= b ? 'met' : ''}">
      <span class="tier-n">${b}</span><span>${t.desc.replace('{v}', `<b>${t.values[i]}</b>`)}</span></div>`).join('');
  const units = Object.keys(UNITS).filter((k) => UNITS[k].traits.includes(key))
    .sort((a, b) => UNITS[a].cost - UNITS[b].cost)
    .map((k) => `<span class="tunit ${ownedKeys.has(k) ? 'owned' : ''}" style="border-color:${COST_COLORS[UNITS[k].cost]}"
      title="${UNITS[k].name} (${UNITS[k].cost}g)">${UNITS[k].icon} ${UNITS[k].name}</span>`).join('');
  const status = count ? `${count} unique on ${whose} board` : `None on ${whose} board`;
  return `
    <div class="info-head"><span class="info-icon">${t.icon}</span>
      <div><div class="info-name">${t.name}</div><div class="muted">${status}</div></div></div>
    <div class="tiers">${tiers}</div>
    <div class="tunits">${units}</div>`;
}

export class UI {
  constructor(renderer, handlers) {
    this.r = renderer;
    this.h = handlers; // { playAgain, backToMenu }
    this.session = null;
    this.replay = null; // { combat, flip } supplied by main each frame
    this.hoverLoc = null;
    this.liveInfo = null;
    this.bannerTimer = 0;
    this.spectating = false;
    this.scoutId = null; // id of the player being scouted, or null for my own board
    this.meter = { metric: 'dmg', side: 'mine', acc: 0, shown: null };
    this.bindStatic();
    this.bindMeter();
    this.bindCanvas();
  }

  get v() { return this.session ? this.session.view : null; }

  // The player whose board is on screen: me, or the player I'm scouting (from view.players).
  get subject() {
    const v = this.v;
    if (!v) return null;
    return (this.scoutId !== null && v.players.find((p) => p.id === this.scoutId)) || v.me;
  }

  get scouting() { return !!this.v && this.subject !== this.v.me; }

  // Look at another player's board and fight (null or my own id: back to my board).
  scout(id) {
    const v = this.v;
    this.scoutId = id === null || !v || id === v.pid ? null : id;
    this.hoverLoc = null;
    this.liveInfo = null;
    if (this.r.drag) { this.r.drag = null; document.body.classList.remove('dragging'); }
    if (v) this.refresh();
    this.renderMeter(true);
  }

  // The power a mythic on the shown board would fight at this round (same formula as game.teamOf).
  mythicPower() { return this.v ? mythicScale(this.v.round, this.subject.level) : 1; }
  get locked() { return !this.v || this.v.phase !== 'planning'; }

  act(a) { if (this.session && this.v && this.v.me.alive) this.session.act(a); }

  setSession(session) {
    this.session = session;
    this.spectating = false;
    this.scoutId = null;
    this.prevStats = null;
    this.prevSound = null;
    this.lastShop = null;
    this.meter.shown = null;
    this.meter.rendered = null;
    $('meterWhen').textContent = '';
    $('meter').innerHTML = '<div class="muted">Stats appear once a fight starts.</div>';
    session.onView = () => this.refresh();
    session.onBanner = (text, kind) => this.banner(text, kind);
    $('speedBtn').disabled = !session.isHost;
    $('speedBtn').title = session.isHost ? 'Combat speed' : 'The host controls combat speed';
    this.refresh();
  }

  toggleReady() {
    const v = this.v;
    if (!v || v.phase !== 'planning') return;
    this.act({ type: 'ready', ready: !v.me.ready });
  }

  bindStatic() {
    const mute = $('muteBtn');
    const showMute = () => { mute.textContent = isMuted() ? '🔇' : '🔊'; mute.classList.toggle('on', isMuted()); };
    mute.onclick = () => { setMuted(!isMuted()); showMute(); };
    showMute();
    // A soft click for plain buttons; shop actions get their own sounds from the state diff.
    document.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (b && !b.disabled && !['rerollBtn', 'xpBtn'].includes(b.id)) play('click');
    });
    $('rerollBtn').onclick = () => this.act({ type: 'reroll' });
    $('xpBtn').onclick = () => this.act({ type: 'xp' });
    $('lockBtn').onclick = () => this.act({ type: 'lock' });
    $('readyBtn').onclick = () => this.toggleReady();
    $('speedBtn').onclick = () => {
      const v = this.v;
      if (!v || !this.session.isHost) return;
      this.session.act({ type: 'speed', speed: v.speed === 1 ? 2 : v.speed === 2 ? 4 : 1 });
    };
    $('shop').addEventListener('click', (e) => {
      const card = e.target.closest('.card');
      if (!card || card.classList.contains('empty')) return;
      this.act({ type: 'buy', i: Number(card.dataset.i) });
    });
    $('shop').addEventListener('mouseover', (e) => {
      const card = e.target.closest('.card');
      if (!card || card.classList.contains('empty') || !this.v) return;
      const key = this.v.me.shop[Number(card.dataset.i)];
      if (key) this.showInfo(unitInfoHTML(key, 1, null, this.mythicPower()));
    });
    $('traits').addEventListener('mouseover', (e) => {
      const row = e.target.closest('.trait');
      if (!row || !this.v) return;
      const p = this.subject;
      const board = boardUnits(p).map((b) => b.unit);
      const owned = new Set(allUnits(p).map((l) => l.unit.key));
      const counts = countTraits(board, traitBonus(p.augments, ruleTraitBonus(this.v.rule)));
      const whose = this.scouting ? `${esc(p.name)}'s` : 'your';
      this.showInfo(traitInfoHTML(row.dataset.trait, counts[row.dataset.trait] || 0, owned, whose));
    });
    $('augList').addEventListener('mouseover', (e) => {
      const chip = e.target.closest('[data-aug]');
      if (chip) this.showInfo(augmentInfoHTML(chip.dataset.aug));
    });
    $('augPick').addEventListener('click', (e) => {
      if (e.target.closest('#augToggle')) {
        this.augHidden = !this.augHidden;
        this.renderAugPick();
        return;
      }
      const card = e.target.closest('.aug-card');
      if (card) this.act({ type: 'augment', i: Number(card.dataset.i) });
    });
    $('traitRef').innerHTML = Object.keys(TRAITS).map((k) => {
      const t = TRAITS[k];
      return `<div class="tref"><span class="ticon">${t.icon}</span><b>${t.name}</b>
        <span class="muted">(${t.breakpoints.join(' / ')})</span> ${traitEffect(k, -1)}</div>`;
    }).join('');
    $('lobby').addEventListener('click', (e) => {
      const row = e.target.closest('.lp');
      if (!row || !this.v) return;
      const id = Number(row.dataset.pid);
      this.scout(id === this.scoutId ? null : id);
    });
    $('scoutBar').addEventListener('click', (e) => { if (e.target.closest('button')) this.scout(null); });
    $('helpBtn').onclick = () => $('help').classList.toggle('hidden');
    $('helpClose').onclick = () => $('help').classList.add('hidden');

    window.addEventListener('keydown', (e) => {
      if (!this.v || e.target.tagName === 'INPUT') return;
      const k = e.key.toLowerCase();
      if (k === 'escape' && this.scoutId !== null) this.scout(null);
      else if (k === 'd') this.act({ type: 'reroll' });
      else if (k === 'f') this.act({ type: 'xp' });
      else if (k === 'e' && this.hoverLoc) this.act({ type: 'sell', loc: this.hoverLoc });
      else if (k === ' ') { e.preventDefault(); this.toggleReady(); }
    });
  }

  locFromPick(pk) {
    if (!pk) return null;
    if (pk.area === 'bench') return { area: 'bench', i: pk.i };
    if (pk.row < 4) return null;
    return { area: 'board', x: pk.col, y: pk.row - 4 };
  }

  bindCanvas() {
    // The sell zone is pinned to the viewport on narrow layouts, so hit-test its rect
    // rather than relying on the shop bar being on screen.
    const overSell = (x, y) => {
      const r = $('sellZone').getBoundingClientRect();
      if (r.width && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
      const over = document.elementFromPoint(x, y);
      return !!(over && over.closest('#shopbar'));
    };
    const cv = this.r.canvas;
    cv.addEventListener('contextmenu', (e) => e.preventDefault());
    cv.addEventListener('pointerdown', (e) => {
      const v = this.v;
      if (!v || v.phase === 'gameover' || !v.me.alive || this.scouting) return;
      const pt = this.r.toLocal(e.clientX, e.clientY);
      const loc = this.locFromPick(this.r.pick(pt.x, pt.y));
      if (!loc) return;
      if (loc.area === 'board' && this.locked) return;
      const unit = getAt(v.me, loc);
      if (!unit) return;
      if (e.button === 2) { this.act({ type: 'sell', loc }); return; }
      cv.setPointerCapture(e.pointerId);
      this.r.drag = { from: loc, unit };
      this.r.pointer = pt;
      document.body.classList.add('dragging');
      $('sellZone').textContent = `Sell for ${sellValue(unit)} gold`;
    });
    cv.addEventListener('pointermove', (e) => {
      if (!this.v) return;
      const pt = this.r.toLocal(e.clientX, e.clientY);
      this.r.pointer = pt;
      if (this.r.drag) {
        $('sellZone').classList.toggle('hot', overSell(e.clientX, e.clientY));
        return;
      }
      this.updateHover(pt);
    });
    cv.addEventListener('pointerleave', () => { if (!this.r.drag) this.r.pointer = null; });
    const end = (e) => {
      const drag = this.r.drag;
      if (!drag) return;
      this.r.drag = null;
      document.body.classList.remove('dragging');
      $('sellZone').classList.remove('hot');
      if (overSell(e.clientX, e.clientY)) { this.act({ type: 'sell', loc: drag.from }); return; }
      const pt = this.r.toLocal(e.clientX, e.clientY);
      const to = this.locFromPick(this.r.pick(pt.x, pt.y));
      if (to) { this.act({ type: 'move', from: drag.from, to }); play('place'); }
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', () => { this.r.drag = null; document.body.classList.remove('dragging'); });
  }

  updateHover(pt) {
    const v = this.v;
    const pk = this.r.pick(pt.x, pt.y);
    this.hoverLoc = null;
    if (!pk) return;
    const combat = this.replay && this.replay.combat;
    if (combat && pk.area === 'board') {
      const s = this.r.toSim(pk.col, pk.row);
      const u = combat.units.find((x) => x.alive && x.col === s.col && x.row === s.row);
      if (u) this.showInfo(unitInfoHTML(u.key, u.star, u), u);
      else this.showTerrainAt(pk);
      return;
    }
    const loc = this.locFromPick(pk);
    const u = loc && getAt(this.subject, loc);
    if (u) {
      if (!this.scouting) this.hoverLoc = loc; // only my own units can be sold with E
      this.showInfo(unitInfoHTML(u.key, u.star, null, this.mythicPower()));
    } else this.showTerrainAt(pk);
  }

  // Terrain is the same in both halves, mirrored through the centre (see terrain.js).
  showTerrainAt(pk) {
    if (pk.area !== 'board') return;
    const t = pk.row >= 4 ? terrainAt(this.v.terrain, pk.col, pk.row - 4) : terrainAt(this.v.terrain, 6 - pk.col, 3 - pk.row);
    if (t) this.showInfo(terrainInfoHTML(t));
  }

  showInfo(html, live = null) {
    this.liveInfo = live;
    $('info').innerHTML = html;
  }

  banner(text, kind = '') {
    const b = $('banner');
    b.textContent = text;
    b.className = `show ${kind}`;
    if (kind === 'win') play('win');
    else if (kind === 'loss') play('loss');
    else if (kind === 'star' && text.startsWith('★')) play('star');
    this.bannerTimer = 2.2;
  }

  bindMeter() {
    const pick = (box, attr) => $(box).addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      this.meter[attr] = b.dataset[attr];
      for (const x of $(box).children) x.classList.toggle('on', x === b);
      this.renderMeter(true);
    });
    pick('meterMetric', 'metric');
    pick('meterSide', 'side');
  }

  // Damage meter for the fight being watched. Stays up (as "last round") through planning.
  renderMeter(force = false) {
    const rp = this.replay;
    // who: the scouted player's name if this is their fight, else null (my own fight).
    if (rp) this.meter.shown = { combat: rp.combat, flip: rp.flip, round: rp.round, who: this.scouting ? this.subject.name : null };
    const shown = this.meter.shown;
    if (!shown) return;
    const live = !!rp && this.v && this.v.phase === 'combat';
    $('meterWhen').textContent = rp ? `round ${shown.round}` : `last round (${shown.round})`;
    if (!force && !live && this.meter.rendered === shown) return; // nothing changes after the fight
    this.meter.rendered = live ? null : shown;
    const { metric, side } = this.meter;
    const [mineBtn, theirsBtn] = $('meterSide').children;
    mineBtn.textContent = shown.who || 'My units';
    theirsBtn.textContent = 'Opponent';
    const mine = shown.flip ? 'B' : 'A';
    const units = shown.combat.units.filter((u) => (side === 'mine') === (u.side === mine));
    units.sort((a, b) => b.stats[metric] - a.stats[metric]);
    const top = Math.max(1, ...units.map((u) => u.stats[metric]));
    const total = units.reduce((s, u) => s + u.stats[metric], 0);
    const cls = { dmg: 'dmg', heal: 'heal', taken: 'taken' }[metric];
    $('meter').innerHTML = units.map((u) => {
      const v = u.stats[metric];
      const pct = total ? Math.round((v / total) * 100) : 0;
      const stars = u.def.traits.length && !u.def.mythic ? ` <span class="stars s${u.star}">${'★'.repeat(u.star)}</span>` : '';
      return `<div class="mt ${u.alive ? '' : 'dead'}" title="${u.def.name}: ${Math.round(v)} (${pct}%)">
        <div class="mt-name"><span class="mt-icon">${u.def.icon}</span>${u.def.name}${stars}</div>
        <div class="mt-val">${Math.round(v)}</div>
        <div class="mt-bar ${cls}"><div style="width:${(v / top) * 100}%"></div></div>
      </div>`;
    }).join('') + `<div class="mt-total muted">Total ${Math.round(total)}</div>`;
  }

  // Called every frame: cheap updates only.
  tick(dt) {
    const v = this.v;
    if (!v) return;
    const t = $('timer');
    const combat = this.replay && this.replay.combat;
    if (v.phase === 'planning') t.textContent = `${Math.max(0, Math.ceil(v.timer))}s`;
    else if (v.phase === 'combat') t.textContent = combat ? `${Math.floor(combat.time)}s` : '';
    else t.textContent = '';
    t.classList.toggle('warn', v.phase === 'planning' && v.timer <= 5);
    const sec = Math.ceil(v.timer);
    if (v.phase === 'planning' && sec <= 5 && sec > 0 && sec !== this.lastTickSec) play('tick');
    this.lastTickSec = v.phase === 'planning' ? sec : null;
    if (this.bannerTimer > 0) {
      this.bannerTimer -= dt;
      if (this.bannerTimer <= 0) $('banner').className = '';
    }
    if (this.liveInfo && this.liveInfo.alive) {
      const u = this.liveInfo;
      $('info').innerHTML = unitInfoHTML(u.key, u.star, u);
    }
    this.meter.acc -= dt;
    if (this.meter.acc <= 0) { this.meter.acc = 0.25; this.renderMeter(); }
  }

  refresh() {
    const v = this.v;
    if (!v) return;
    const p = v.me;
    const phaseNames = { planning: 'Planning', combat: 'Combat', results: 'Results', gameover: 'Game Over' };
    $('round').textContent = v.round;
    $('phase').textContent = phaseNames[v.phase];
    let opp = '';
    if (v.phase !== 'planning' && v.match) {
      opp = v.match.pve ? 'vs Monsters' : `vs ${v.match.oppName}${v.match.ghost ? ' (ghost)' : ''}`;
    }
    if (this.scouting && v.phase !== 'planning' && v.fights) {
      const id = this.subject.id;
      const f = v.fights.find((x) => x.aId === id || (x.bId === id && !x.ghost));
      if (f) {
        const oid = f.aId === id ? f.bId : f.aId;
        const oname = f.pve ? 'Monsters' : v.players.find((q) => q.id === oid)?.name;
        opp = `· watching ${this.subject.name} vs ${oname}${f.ghost && f.aId === id ? ' (ghost)' : ''}`;
      } else opp = `· ${this.subject.name} isn't fighting`;
    }
    $('opponent').textContent = opp;
    const ready = $('readyBtn');
    const solo = !this.session.multiplayer;
    const waiting = !solo && p.ready && v.phase === 'planning';
    const picking = p.augChoices.length > 0;
    ready.disabled = v.phase !== 'planning' || !p.alive || picking;
    ready.textContent = waiting ? 'Waiting… ✖' : 'Ready ▶';
    ready.title = picking ? 'Pick an augment first'
      : solo ? 'Start combat (Space)' : waiting ? 'Cancel ready (Space)' : 'Ready up (Space). Combat starts when everyone is ready.';
    ready.classList.toggle('waiting', waiting);
    ready.classList.toggle('pulse', !ready.disabled && !waiting);
    this.floatDeltas(p);
    this.diffSounds(v);
    $('speedBtn').textContent = `${v.speed}x`;
    $('goldVal').textContent = p.gold;
    $('hpVal').textContent = Math.max(0, p.hp);
    $('level').textContent = p.level;
    const need = p.level >= MAX_LEVEL ? 0 : XP_TO_LEVEL[p.level];
    $('xpText').textContent = need ? `${p.xp} / ${need}` : 'MAX';
    $('xpFill').style.width = need ? `${(p.xp / need) * 100}%` : '100%';
    $('unitCap').textContent = `${boardCount(p)} / ${p.level}`;
    $('xpBtn').disabled = !p.alive || p.gold < XP_COST || p.level >= MAX_LEVEL;
    const rerollCost = ruleEcon(v.rule, 'rerollCost', REROLL_COST);
    $('rerollBtn').disabled = !p.alive || (!p.freeReroll && p.gold < rerollCost);
    $('rerollBtn').innerHTML = `Reroll<small>${p.freeReroll ? 'Free' : `${rerollCost}g`}</small>`;
    $('lockBtn').textContent = p.locked ? '🔒' : '🔓';
    $('lockBtn').classList.toggle('on', p.locked);
    const streak = p.streak;
    $('streak').textContent = Math.abs(streak) >= 2 ? (streak > 0 ? `🔥${streak}` : `❄️${-streak}`) : '';

    this.renderShop();
    this.renderArena();
    this.renderAugments();
    this.renderAugPick();
    this.renderTraits();
    this.renderLobby();
    this.renderScoutBar();
    this.renderOverlay();
  }

  // "Scouting Bot 3" bar over the board, with their level, gold and streak.
  renderScoutBar() {
    const bar = $('scoutBar');
    const p = this.subject;
    if (!this.scouting) { bar.classList.add('hidden'); return; }
    const streak = Math.abs(p.streak) >= 2 ? (p.streak > 0 ? ` · 🔥${p.streak}` : ` · ❄️${-p.streak}`) : '';
    const state = p.alive ? `Lv ${p.level} · 💰 ${p.gold} · ❤️ ${Math.max(0, p.hp)}${streak}` : `Out (#${p.placement})`;
    bar.innerHTML = `👁️ Scouting <span class="sb-name">${esc(p.name)}</span>
      <span class="sb-stats">${state}</span>
      <button title="Back to my board (Esc)">${this.v.me.alive ? 'My board' : 'Stop'} ✖</button>`;
    bar.classList.remove('hidden');
  }

  // Work out what just happened from the snapshot change and play a sound for it.
  // Diffing (rather than hooking act()) means only actions the host accepted make noise.
  diffSounds(v) {
    const p = v.me;
    const cur = {
      pid: v.pid, round: v.round, phase: v.phase, level: p.level, xp: p.xp, gold: p.gold,
      units: allUnits(p).length, shop: p.shop.slice(), augs: p.augments.length,
    };
    const prev = this.prevSound;
    this.prevSound = cur;
    if (!prev || prev.pid !== cur.pid) return;
    if (cur.phase !== prev.phase) {
      if (cur.phase === 'combat') play('fight');
      else if (cur.phase === 'gameover') play('gameover');
    }
    if (cur.augs > prev.augs) play('augment');
    if (cur.round !== prev.round && cur.shop.some((k) => k && UNITS[k].mythic)) play('mythic');
    if (cur.round !== prev.round || cur.phase !== 'planning' || prev.phase !== 'planning') return;
    if (cur.level > prev.level) play('levelup');
    else if (cur.xp > prev.xp) play('xp');
    const bought = cur.shop.some((k, i) => !k && prev.shop[i]);
    const shopChanged = cur.shop.some((k, i) => k !== prev.shop[i]);
    const mythicNow = cur.shop.some((k) => k && UNITS[k].mythic);
    const mythicBefore = prev.shop.some((k) => k && UNITS[k].mythic);
    if (bought && cur.shop.some((k, i) => !k && prev.shop[i] && UNITS[prev.shop[i]].mythic)) play('mythicBuy');
    else if (bought) play('buy');
    if (mythicNow && !mythicBefore) play('mythic');
    else if (shopChanged) play('reroll');
    else if (cur.units < prev.units && cur.gold > prev.gold) play('sell');
  }

  // Floating "+3" / "-12" next to gold and HP when they change.
  floatDeltas(p) {
    const prev = this.prevStats;
    this.prevStats = { pid: this.v.pid, gold: p.gold, hp: p.hp };
    if (!prev || prev.pid !== this.v.pid) return;
    const pop = (host, text, cls) => {
      const el = document.createElement('span');
      el.className = `float-delta ${cls}`;
      el.textContent = text;
      host.appendChild(el);
      setTimeout(() => el.remove(), 1200);
    };
    const dg = p.gold - prev.gold;
    if (dg) pop(document.querySelector('.gold'), dg > 0 ? `+${dg}` : `${dg}`, dg > 0 ? 'up' : 'down');
    const dh = p.hp - prev.hp;
    if (dh) pop(document.querySelector('.hp'), dh > 0 ? `+${dh}` : `${dh}`, dh > 0 ? 'up' : 'down');
  }

  // The game's arena rule, plus a legend for the terrain on the board right now.
  renderArena() {
    const v = this.v;
    const types = [...new Set((v.terrain || []).map((t) => t.type))];
    const key = `${v.rule?.id}|${v.rule?.trait}|${types.join()}`;
    if (key === this.arenaKey) return; // unchanged: keep the DOM (and any hover) stable
    this.arenaKey = key;
    const rule = v.rule ? `<div class="rule-card"><span class="rule-icon">${ruleIcon(v.rule)}</span>
      <div><div class="rule-name">${ruleName(v.rule)}</div><div class="rule-desc">${ruleDesc(v.rule)}</div></div></div>` : '';
    const tiles = types.map((t) => `<div class="tile-chip" style="--tc:${TERRAIN[t].color}" title="${TERRAIN[t].desc}">
      <span>${TERRAIN[t].icon}</span>${TERRAIN[t].name}</div>`).join('');
    $('arena').innerHTML = `${rule}<div class="tiles">${tiles}</div>`;
  }

  renderAugments() {
    const ids = this.subject.augments || [];
    $('augSection').classList.toggle('hidden', !ids.length);
    $('augList').innerHTML = ids.map((id) => {
      const a = AUGMENTS[id];
      return `<div class="aug-chip aug-${a.kind}" data-aug="${id}"><span class="aug-icon">${a.icon}</span>${a.name}</div>`;
    }).join('');
  }

  // The pick-one-of-three panel over the board.
  renderAugPick() {
    const v = this.v;
    const el = $('augPick');
    const choices = v.phase === 'planning' && v.me.alive ? v.me.augChoices : [];
    if (!choices.length) {
      el.classList.add('hidden');
      this.augKey = null;
      return;
    }
    const key = choices.join();
    if (key !== this.augKey) { this.augKey = key; this.augHidden = false; }
    el.classList.remove('hidden');
    el.classList.toggle('collapsed', !!this.augHidden);
    if (this.augHidden) {
      el.innerHTML = '<button id="augToggle" class="primary">Choose an augment ▲</button>';
      return;
    }
    el.innerHTML = `
      <div class="aug-title">Choose an augment</div>
      <div class="aug-cards">${choices.map((id, i) => {
        const a = AUGMENTS[id];
        return `<button class="aug-card aug-${a.kind}" data-i="${i}">
          <span class="aug-kind">${KIND_LABEL[a.kind]}</span>
          <span class="aug-big">${a.icon}</span>
          <span class="aug-name">${a.name}</span>
          <span class="aug-desc">${a.desc}</span></button>`;
      }).join('')}</div>
      <button id="augToggle">Hide to see the board ▼</button>`;
  }

  renderShop() {
    const v = this.v;
    const p = v.me;
    const owned = new Set(allUnits(p).map((l) => l.unit.key));
    $('shop').style.gridTemplateColumns = `repeat(${Math.max(5, p.shop.length)}, minmax(0, 1fr))`;
    // Cards that changed since the last render (a reroll or new round) slide in.
    const last = this.lastShop || [];
    this.lastShop = p.shop.slice();
    $('shop').innerHTML = p.shop.map((key, i) => {
      if (!key) return '<div class="card empty"></div>';
      const d = UNITS[key];
      const cls = [`card`, `cost-${d.cost}`];
      if (last[i] !== key) cls.push('fresh');
      if (owned.has(key)) cls.push('owned');
      if (!canBuy(p, key, this.locked)) cls.push('poor');
      return `<div class="${cls.join(' ')}" data-i="${i}" style="--i:${i}">
        <div class="card-icon">${d.icon}</div>
        <div class="card-body"><div class="card-name">${d.name}</div>
        <div class="card-traits">${d.traits.map((t) => `<span>${TRAITS[t].icon} ${TRAITS[t].name}</span>`).join('')}</div></div>
        <div class="card-cost">${d.cost}g</div></div>`;
    }).join('');
  }

  renderTraits() {
    const p = this.subject;
    const units = boardUnits(p).map((b) => b.unit);
    const bonus = traitBonus(p.augments, ruleTraitBonus(this.v.rule)) || {};
    const counts = countTraits(units, bonus);
    const rows = Object.keys(counts).map((k) => ({ k, c: counts[k], tier: traitTier(k, counts[k]) }));
    rows.sort((a, b) => (b.tier - a.tier) || (b.c - a.c));
    $('traits').innerHTML = rows.length ? rows.map(({ k, c, tier }) => {
      const t = TRAITS[k];
      const bps = t.breakpoints.map((b, i) => `<span class="${i === tier ? 'cur' : ''}">${b}</span>`).join(' › ');
      const next = t.breakpoints.find((b) => b > c);
      const need = next ? `<span class="tnext">${next - c} more for ${next}</span>` : '<span class="tnext max">max</span>';
      return `<div class="trait ${tier >= 0 ? `active t${tier}` : ''}" data-trait="${k}">
        <span class="ticon">${t.icon}</span>
        <div class="tmain">
          <div class="thead"><span class="tname">${t.name}</span><span class="tcount">${c}</span></div>
          <div class="tbp">${bps} ${need}${bonus[k] ? ` <span class="tcrest" title="Includes crests and the arena rule">+${bonus[k]} bonus</span>` : ''}</div>
          <div class="tdesc">${traitEffect(k, tier)}</div>
        </div></div>`;
    }).join('') : this.scouting ? `<div class="muted">${esc(p.name)} has no units on the board.</div>`
      : '<div class="muted">Place units on the board to activate synergies. Hover one to see what it does.</div>';
  }

  renderLobby() {
    const v = this.v;
    const oppId = v.match && !v.match.pve && v.phase !== 'planning' ? v.match.oppId : -1;
    const showReady = this.session.multiplayer && v.phase === 'planning';
    const list = v.players.slice().sort((a, b) => (b.alive - a.alive) || (b.hp - a.hp) || (a.placement - b.placement));
    $('lobby').innerHTML = list.map((p) => {
      const tag = p.isHuman && p.id !== v.pid && this.session.multiplayer ? '<span class="lp-tag">👤</span>' : '';
      const rdy = showReady && p.isHuman && p.alive ? `<span class="lp-ready ${p.ready ? 'on' : ''}">${p.ready ? '✔' : '…'}</span>` : '';
      const scouted = p.id === this.scoutId;
      return `
      <div class="lp ${p.id === v.pid ? 'me' : ''} ${p.alive ? '' : 'dead'} ${p.id === oppId ? 'opp' : ''} ${scouted ? 'scouting' : ''}"
        data-pid="${p.id}" title="${p.id === v.pid ? 'Your board' : scouted ? 'Click to go back to your board' : `Click to scout ${esc(p.name)}`}">
        <div class="lp-name">${p.alive ? '' : `#${p.placement} `}${tag}${esc(p.name)}${rdy}<span class="lp-lvl">Lv ${p.level}</span>${
  (p.augments || []).map((id) => `<span class="lp-aug" title="${AUGMENTS[id].name}: ${esc(AUGMENTS[id].desc)}">${AUGMENTS[id].icon}</span>`).join('')}</div>
        <div class="lp-bar ${p.hp < 30 ? 'low' : p.hp < 60 ? 'mid' : ''}"><div style="width:${Math.max(0, p.hp)}%"></div></div>
        <div class="lp-hp">${Math.max(0, p.hp)}</div>
      </div>`;
    }).join('');
  }

  renderOverlay() {
    const v = this.v;
    const ov = $('overlay');
    const out = !v.me.alive && v.phase !== 'gameover';
    if (v.phase !== 'gameover' && !(out && !this.spectating)) {
      if (ov.dataset.mode === 'gameover' || ov.dataset.mode === 'out') ov.classList.add('hidden');
      return;
    }
    const mode = v.phase === 'gameover' ? 'gameover' : 'out';
    if (ov.dataset.mode === mode && !ov.classList.contains('hidden')) return;
    const place = v.me.placement || 1;
    const total = v.players.length;
    const mp = this.session.multiplayer;
    let html;
    if (mode === 'out') {
      html = `<h1>Defeated</h1>
        <p class="big">You placed <b>${ordinal(place)}</b> of ${total}</p>
        <p class="muted">The game continues for the other players.</p>
        <div class="btnstack"><button id="watchBtn" class="primary">Keep watching</button>
        ${this.session.isHost ? '' : '<button id="menuBtn">Leave game</button>'}</div>`;
    } else {
      const standings = v.players.slice().sort((a, b) => a.placement - b.placement)
        .map((p) => `<li class="${p.id === v.pid ? 'me' : ''}"><b>${ordinal(p.placement)}</b> ${esc(p.name)}</li>`).join('');
      html = `<h1>${place === 1 ? '🏆 Victory!' : 'Game over'}</h1>
        <p class="big">You placed <b>${ordinal(place)}</b> of ${total}</p>
        <p class="muted">Survived ${v.round} rounds.</p>
        ${mp ? `<ol class="standings">${standings}</ol>` : ''}
        <div class="btnstack">${mp ? '<button id="menuBtn" class="primary">Back to menu</button>' : '<button id="againBtn" class="primary">Play again</button>'}</div>`;
    }
    ov.dataset.mode = mode;
    ov.innerHTML = `<div class="panel">${html}</div>`;
    ov.classList.remove('hidden');
    const again = $('againBtn');
    if (again) again.onclick = () => this.h.playAgain();
    const menu = $('menuBtn');
    if (menu) menu.onclick = () => this.h.backToMenu();
    const watch = $('watchBtn');
    if (watch) {
      watch.onclick = () => {
        this.spectating = true;
        ov.classList.add('hidden');
        const leader = v.players.filter((p) => p.alive).sort((a, b) => b.hp - a.hp)[0];
        if (leader) this.scout(leader.id);
      };
    }
  }
}
