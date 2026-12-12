import { Combat, STEP } from './combat.js';
import { Renderer } from './render.js';
import { UI } from './ui.js';
import { Menu } from './menu.js';
import { HostSession } from './session.js';
import { normalizeCode } from './net.js';

const renderer = new Renderer(document.getElementById('board'));
const overlay = document.getElementById('overlay');
let session = null;
let replay = null; // local replay of the fight this player is watching

const ui = new UI(renderer, { playAgain, backToMenu });
const menu = new Menu(play);

function play(s, { startHost }) {
  if (session && session !== s) session.leave?.();
  session = s;
  replay = null;
  overlay.classList.add('hidden');
  overlay.dataset.mode = '';
  ui.setSession(s);
  s.onEnd = (reason) => {
    if (!reason) return;
    menu.showMessage('Disconnected', reason, backToMenu);
  };
  if (startHost) s.start();
}

function playAgain() {
  play(new HostSession(session?.seats?.[0]?.name || 'You'), { startHost: true });
}

function backToMenu() {
  if (session) session.leave?.();
  location.href = location.pathname; // fresh page, drops any ?join= code
}

let fightClock = { round: -1, t: 0 }; // game time since this round's fights began

// The fight to show: the player's own, or the scouted player's. Returns { key, m, flip } or null.
function watchedFight(v) {
  const id = ui.scoutId ?? v.pid;
  if (id === v.pid && v.match) return { key: `me`, m: v.match, flip: v.match.flip };
  const f = (v.fights || []).find((x) => x.aId === id || (x.bId === id && !x.ghost));
  // Both players of a fight share it, so the key includes the side being watched from.
  return f ? { key: `${f.aId}:${f.bId}:${f.bId === id}`, m: f, flip: f.bId === id } : null;
}

// Rebuild the fight locally from the host's teams + seed, and step it at the host's speed.
// Switching to another fight mid-round fast-forwards it to the same moment.
function syncReplay(v, dt) {
  const fighting = v.phase === 'combat' || v.phase === 'results';
  if (!fighting) { replay = null; fightClock = { round: -1, t: 0 }; return; }
  if (fightClock.round !== v.round) fightClock = { round: v.round, t: 0 };
  if (v.phase === 'combat') fightClock.t += dt * v.speed;
  const w = watchedFight(v);
  if (!w) { replay = null; return; }
  if (!replay || replay.round !== v.round || replay.key !== w.key) {
    replay = {
      round: v.round,
      key: w.key,
      flip: w.flip,
      combat: new Combat(w.m.teamA, w.m.teamB, { ...w.m.opts, record: true }),
    };
    const c = replay.combat;
    while (c.time + STEP <= fightClock.t && !c.over) c.step(STEP);
    if (fightClock.t > 0.25) c.events.length = 0; // skip effects and sounds from the part we jumped over
  }
  const c = replay.combat;
  while (c.time + STEP <= fightClock.t && !c.over) c.step(STEP);
}

const params = new URLSearchParams(location.search);
// ?debug exposes the session for console poking and automated screenshots.
if (params.has('debug')) window.hexArena = { get session() { return session; } };
if (params.has('autostart')) menu.solo();
else menu.showMain(null, normalizeCode(params.get('join')));

let last = performance.now();
function advance() {
  const now = performance.now();
  // Hidden tabs tick rarely, so allow bigger steps there to keep game time honest.
  const dt = Math.min(document.hidden ? 2 : 0.1, (now - last) / 1000);
  last = now;
  if (session) {
    session.update(dt);
    if (session.view) syncReplay(session.view, dt);
  }
  return dt;
}

function frame() {
  const dt = advance();
  const v = session && session.view;
  if (v) {
    ui.replay = replay;
    renderer.draw(v, replay, dt, ui.subject);
    ui.tick(dt);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// Browsers pause animation frames in background tabs. The host's tab runs the
// game for everyone, so keep it ticking on a timer while hidden.
setInterval(() => { if (document.hidden) advance(); }, 250);
