'use strict';
// Texas Hold'em tournament engine. No networking here: server.js feeds it
// player actions and sends each player the result of view(playerId).
const crypto = require('crypto');

const DEFAULTS = {
  startChips: 3000,
  levelMinutes: 8,
  actionSeconds: 30,
  lateMinutes: 15,
  rebuyMinutes: 30,
  maxRebuys: 1,
  // [small blind, big blind, ante]
  levels: [
    [15, 30, 0], [25, 50, 0], [50, 100, 0], [75, 150, 0],
    [100, 200, 20], [150, 300, 30], [200, 400, 40], [300, 600, 60],
    [400, 800, 80], [600, 1200, 120], [800, 1600, 160], [1000, 2000, 200],
    [1500, 3000, 300], [2000, 4000, 400], [3000, 6000, 600],
  ],
};
const MAX_PLAYERS = 9;
const REBUY_DECISION_MS = 20000;
const DISCONNECT_GRACE_MS = 5000;
const THROW_GAP_MS = 5000; // how often one player can throw something
const THROWS = ['poo', 'clap', 'tomato', 'beer', 'firework'];
const AWAY_ACT_MS = 3000;
// Table speed in milliseconds. Raise these to slow the game down.
const PACE = {
  dealCard: 130,     // gap between cards as hands are dealt (index.html uses the same number)
  dealSettle: 500,   // pause after the deal, before the first player acts
  street: 1300,      // pause after the last bet, before the next card
  runout: 3000,      // gap between cards when everyone is all in
  foldedWin: 5000,   // time to see who won when everyone else folded
  showdown: 9000,    // time to see the hands at a showdown
};
const MISSES_BEFORE_AWAY = 2; // turns in a row a player can miss before sitting out

// ---------- cards ----------
const RANKS = '23456789TJQKA';
const SUITS = 'shdc';
const HAND_NAMES = ['high card', 'a pair', 'two pair', 'three of a kind', 'a straight',
  'a flush', 'a full house', 'four of a kind', 'a straight flush'];

function newDeck() {
  const deck = [];
  for (const r of RANKS) for (const s of SUITS) deck.push(r + s);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

// Score five cards as an array: [category, tie-breakers...]
function score5(cards) {
  const v = cards.map(c => RANKS.indexOf(c[0]) + 2).sort((a, b) => b - a);
  const flush = cards.every(c => c[1] === cards[0][1]);
  const counts = {};
  for (const x of v) counts[x] = (counts[x] || 0) + 1;
  const groups = Object.entries(counts).map(([x, n]) => [n, +x])
    .sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const order = groups.map(g => g[1]);
  let straight = 0;
  if (groups.length === 5) {
    if (v[0] - v[4] === 4) straight = v[0];
    else if (v[0] === 14 && v[1] === 5) straight = 5; // A-2-3-4-5
  }
  if (straight && flush) return [8, straight];
  if (groups[0][0] === 4) return [7, ...order];
  if (groups[0][0] === 3 && groups[1][0] === 2) return [6, ...order];
  if (flush) return [5, ...v];
  if (straight) return [4, straight];
  if (groups[0][0] === 3) return [3, ...order];
  if (groups[0][0] === 2 && groups[1][0] === 2) return [2, ...order];
  if (groups[0][0] === 2) return [1, ...order];
  return [0, ...v];
}

function compare(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d;
  }
  return 0;
}

// Best five from any number of cards >= 5
function bestHand(cards) {
  let best = null;
  const pick = (start, chosen) => {
    if (chosen.length === 5) {
      const s = score5(chosen);
      if (!best || compare(s, best) > 0) best = s;
      return;
    }
    for (let i = start; i <= cards.length - (5 - chosen.length); i++) pick(i + 1, [...chosen, cards[i]]);
  };
  pick(0, []);
  return best;
}

const handName = s => (s[0] === 8 && s[1] === 14 ? 'a royal flush' : HAND_NAMES[s[0]]);

// Split contributions into a main pot and side pots.
// entries: [{id, total, folded}]
function buildPots(entries) {
  const live = entries.filter(e => !e.folded);
  const caps = [...new Set(live.map(e => e.total))].sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  for (const cap of caps) {
    const amount = entries.reduce((n, e) => n + Math.min(e.total, cap) - Math.min(e.total, prev), 0);
    if (amount) pots.push({ amount, eligible: live.filter(e => e.total >= cap).map(e => e.id) });
    prev = cap;
  }
  // Folded chips above every live player's stake belong to the last pot.
  const extra = entries.reduce((n, e) => n + Math.max(0, e.total - prev), 0);
  if (extra && pots.length) pots[pots.length - 1].amount += extra;
  return pots;
}

// ---------- settings ----------
function cleanSettings(input, base = DEFAULTS) {
  const out = { ...base, levels: base.levels.map(l => [...l]) };
  const src = input && typeof input === 'object' ? input : {};
  const limits = {
    startChips: [100, 1000000], levelMinutes: [1, 120], actionSeconds: [5, 300],
    lateMinutes: [0, 600], rebuyMinutes: [0, 600], maxRebuys: [0, 99],
  };
  for (const [key, [lo, hi]] of Object.entries(limits)) {
    if (src[key] === undefined) continue;
    const n = Number(src[key]);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`Check "${key}": use a whole number from ${lo} to ${hi}.`);
    out[key] = n;
  }
  if (src.levels !== undefined) {
    if (!Array.isArray(src.levels) || !src.levels.length || src.levels.length > 40) throw new Error('Use between 1 and 40 blind levels.');
    out.levels = src.levels.map((l, i) => {
      const [sb, bb, ante] = Array.isArray(l) ? l.map(Number) : [];
      const ok = [sb, bb, ante].every(n => Number.isInteger(n) && n >= 0 && n <= 1e8);
      if (!ok || sb < 1 || bb < sb || ante > bb) {
        throw new Error(`Check level ${i + 1}: the big blind must be at least the small blind, and the ante no more than the big blind.`);
      }
      return [sb, bb, ante];
    });
  }
  return out;
}

// ---------- game ----------
class Game {
  constructor({ settings, onChange, now, schedule, pace } = {}) {
    this.pace = { ...PACE, ...pace };
    this.settings = cleanSettings(settings);
    this.onChange = onChange || (() => {});
    this.now = now || Date.now;
    this.schedule = schedule || ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
    this.players = [];
    this.hostId = null;
    this.throwsOn = true;
    this.reset();
  }

  reset() {
    if (this.cancel) this.cancel();
    this.cancel = null;
    this.status = 'lobby';   // lobby | running | finished
    this.phase = null;       // dealing | betting | runout | between | paused | waiting
    this.pauseWanted = false;
    this.clockBase = 0;
    this.clockSince = null;
    this.handNo = 0;
    this.board = [];
    this.actorId = null;
    this.buttonId = this.sbId = this.bbId = null;
    this.lastBbSeat = null;
    this.result = null;
    this.outOrder = [];
    this.turn = 0;
    this.blinds = this.settings.levels[0];
    for (const p of this.players) this.freshPlayer(p);
  }

  freshPlayer(p) {
    Object.assign(p, {
      stack: this.settings.startChips, out: false, rebuys: 0, offerUntil: 0, away: false, missed: 0,
      inHand: false, folded: false, bet: 0, total: 0, acted: false, betAtAct: 0,
      cards: [], shown: false, label: '', startStack: 0,
    });
  }

  get(id) { return this.players.find(p => p.id === id); }
  seated() { return this.players.filter(p => !p.out).sort((a, b) => a.seat - b.seat); }
  contenders() { return this.players.filter(p => p.inHand && !p.folded); }
  pot() { return this.players.reduce((n, p) => n + p.total, 0); }

  // --- clock ---
  elapsed() { return this.clockBase + (this.clockSince === null ? 0 : this.now() - this.clockSince); }
  startClock() { if (this.clockSince === null) this.clockSince = this.now(); }
  stopClock() { this.clockBase = this.elapsed(); this.clockSince = null; }
  levelIndex() { return Math.floor(this.elapsed() / (this.settings.levelMinutes * 60000)); }
  levelAt(i) {
    const L = this.settings.levels;
    if (i < L.length) return L[i];
    const k = Math.pow(2, Math.min(20, i - L.length + 1)); // keep doubling past the last level
    return L[L.length - 1].map(n => n * k);
  }

  after(ms, fn) {
    if (this.cancel) this.cancel();
    this.cancel = this.schedule(() => { this.cancel = null; fn(); }, Math.max(0, ms));
  }

  // Hold the table still for a moment, then carry on
  hold(ms, fn) {
    if (ms <= 0) return fn();
    this.phase = 'dealing';
    this.actorId = null;
    this.after(ms, fn);
    this.onChange();
  }

  // --- joining ---
  addPlayer(id, name) {
    name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 14);
    if (!name) throw new Error('Enter a nickname.');
    if (this.players.some(p => p.name.toLowerCase() === name.toLowerCase())) throw new Error('That nickname is taken. Pick another.');
    if (this.status === 'finished') throw new Error('This game has finished.');
    if (this.status === 'running' && this.elapsed() >= this.settings.lateMinutes * 60000) throw new Error('Late entry has closed for this game.');
    if (this.seated().length >= MAX_PLAYERS) throw new Error('The table is full.');
    const taken = new Set(this.seated().map(p => p.seat));
    let seat = 0;
    while (taken.has(seat)) seat++;
    const p = { id, name, seat, connected: false };
    this.freshPlayer(p);
    this.players.push(p);
    if (!this.hostId) this.hostId = id;
    this.onChange();
    return p;
  }

  removePlayer(byId, id) {
    this.requireHost(byId);
    if (this.status !== 'lobby') throw new Error('Players can only be removed before the game starts.');
    if (id === this.hostId) throw new Error('The host cannot be removed.');
    this.players = this.players.filter(p => p.id !== id);
    this.onChange();
  }

  setConnected(id, on) {
    const p = this.get(id);
    if (!p || p.connected === on) return;
    p.connected = on;
    if (on) { p.away = false; p.missed = 0; }
    if (id === this.actorId && this.phase === 'betting') {
      if (on) this.armTurn();
      else this.after(Math.min(DISCONNECT_GRACE_MS, this.deadline - this.now()), () => this.autoAct());
    }
    if (on && this.phase === 'waiting') this.nextHand();
    if (id === this.hostId && !on) {
      // Hand the host controls over if the host stays away for a minute.
      this.schedule(() => {
        const h = this.get(this.hostId);
        if (h && !h.connected) {
          const next = this.players.find(q => q.connected);
          if (next) { this.hostId = next.id; this.onChange(); }
        }
      }, 60000);
    } else if (on && !(this.get(this.hostId) || {}).connected && this.players.every(q => q === p || !q.connected)) {
      this.hostId = id;
    }
    this.onChange();
  }

  // --- host controls ---
  requireHost(id) { if (id !== this.hostId) throw new Error('Only the host can do that.'); }

  configure(id, settings) {
    this.requireHost(id);
    if (this.status !== 'lobby') throw new Error('Settings are locked once the game starts.');
    this.settings = cleanSettings(settings, this.settings);
    this.reset();
    this.onChange();
  }

  start(id) {
    this.requireHost(id);
    if (this.status !== 'lobby') throw new Error('The game has already started.');
    if (this.players.length < 2) throw new Error('You need at least two players.');
    // Random seat draw
    const seats = this.players.map((_, i) => i);
    for (let i = seats.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [seats[i], seats[j]] = [seats[j], seats[i]];
    }
    this.players.forEach((p, i) => { p.seat = seats[i]; });
    this.status = 'running';
    this.nextAt = 0;
    this.nextHand();
  }

  pause(id, on) {
    this.requireHost(id);
    if (this.status !== 'running') throw new Error('The game is not running.');
    this.pauseWanted = !!on;
    if (!on && this.phase === 'paused') this.nextHand();
    this.onChange();
  }

  again(id) {
    this.requireHost(id);
    if (this.status !== 'finished') throw new Error('This game has not finished.');
    this.players = this.players.filter(p => p.connected);
    this.players.forEach((p, i) => { p.seat = i; });
    this.reset();
    this.onChange();
  }

  // --- between hands ---
  rebuy(id, accept) {
    const p = this.get(id);
    if (!p || p.out || p.stack || p.offerUntil <= this.now()) throw new Error('The rebuy is no longer available.');
    p.offerUntil = 0;
    if (accept) { p.stack = this.settings.startChips; p.rebuys++; p.away = false; p.missed = 0; p.label = 'Rebuy'; }
    if (this.phase === 'between') this.nextHand();
    this.onChange();
  }

  nextHand() {
    if (this.status !== 'running') return;
    const now = this.now();
    const offers = this.seated().filter(p => !p.stack && p.offerUntil > now);
    const wait = Math.max((this.nextAt || 0) - now, ...offers.map(p => p.offerUntil - now), 0);
    if (wait > 0) {
      this.phase = 'between';
      this.after(wait, () => this.nextHand());
      return;
    }
    // Eliminations: whoever started the hand with fewer chips finishes lower.
    this.seated().filter(p => !p.stack).sort((a, b) => a.startStack - b.startStack).forEach(p => {
      p.out = true; p.inHand = false; p.cards = []; p.label = '';
      this.outOrder.push(p.id);
    });
    const live = this.seated();
    if (live.length === 1) {
      this.status = 'finished';
      this.phase = null;
      this.stopClock();
      this.onChange();
      return;
    }
    // With nobody at the table, stop dealing until someone returns.
    if (this.pauseWanted || !live.some(p => p.connected && !p.away)) {
      this.phase = this.pauseWanted ? 'paused' : 'waiting';
      this.stopClock();
      this.onChange();
      return;
    }
    this.startClock();
    this.deal(live);
  }

  deal(live) {
    this.handNo++;
    this.level = this.levelIndex();
    this.blinds = this.levelAt(this.level);
    const [sb, bb, ante] = this.blinds;
    this.board = [];
    this.result = null;
    this.deck = newDeck();
    this.street = 0;
    for (const p of this.players) {
      const playing = live.includes(p);
      Object.assign(p, { inHand: playing, folded: false, bet: 0, total: 0, acted: false, betAtAct: 0, cards: [], shown: false, label: '', startStack: p.stack });
    }
    // The big blind always moves forward one player, so nobody skips or repeats it.
    let bbIdx = this.lastBbSeat === null ? Math.min(2, live.length - 1) : live.findIndex(p => p.seat > this.lastBbSeat);
    if (bbIdx < 0) bbIdx = 0;
    const at = k => live[(bbIdx + k + live.length * 2) % live.length];
    const big = at(0), small = at(-1), button = live.length === 2 ? small : at(-2);
    this.lastBbSeat = big.seat;
    this.bbId = big.id; this.sbId = small.id; this.buttonId = button.id;

    if (ante) for (const p of live) this.put(p, ante, false);
    this.put(small, sb, true);
    this.put(big, bb, true);
    this.currentBet = bb;
    this.lastRaise = bb;
    for (let r = 0; r < 2; r++) for (let k = 0; k < live.length; k++) at(k - 1).cards.push(this.deck.pop());
    this.hold(live.length * 2 * this.pace.dealCard + this.pace.dealSettle, () => {
      this.phase = 'betting';
      this.actorId = null;
      this.advance(big);
    });
  }

  put(p, amount, asBet) {
    const n = Math.min(amount, p.stack);
    p.stack -= n;
    p.total += n;
    if (asBet) p.bet += n;
    return n;
  }

  // Players in the hand, clockwise starting after the given seat
  clockwise(seat) {
    const ps = this.players.filter(p => p.inHand).sort((a, b) => a.seat - b.seat);
    return [...ps.filter(p => p.seat > seat), ...ps.filter(p => p.seat <= seat)];
  }

  advance(from) {
    const live = this.contenders();
    if (live.length === 1) return this.winUncontested(live[0]);
    const able = live.filter(p => p.stack > 0);
    const settled = able.length === 0 || (able.length === 1 &&
      able[0].bet >= Math.max(...live.filter(p => p !== able[0]).map(p => p.bet)));
    if (!settled) {
      const next = this.clockwise(from.seat).find(p => !p.folded && p.stack > 0 && (!p.acted || p.bet < this.currentBet));
      if (next) {
        this.actorId = next.id;
        this.turn++;
        this.armTurn();
        this.onChange();
        return;
      }
    }
    this.hold(this.pace.street, () => this.endStreet());
  }

  armTurn() {
    const p = this.get(this.actorId);
    if (this.armedTurn !== this.turn) {
      this.armedTurn = this.turn;
      this.deadline = this.now() + this.settings.actionSeconds * 1000;
    }
    let ms = this.deadline - this.now();
    if (!p.connected) ms = Math.min(ms, DISCONNECT_GRACE_MS);
    if (p.away) ms = Math.min(ms, AWAY_ACT_MS);
    this.after(ms, () => this.autoAct());
  }

  autoAct() {
    const p = this.get(this.actorId);
    if (!p || this.phase !== 'betting') return;
    const free = this.options(p).toCall === 0;
    // Missed too many turns in a row: sit out until they press "I'm back"
    if (p.connected && ++p.missed >= MISSES_BEFORE_AWAY) p.away = true;
    this.apply(p, p.connected && free ? 'check' : 'fold');
  }

  back(id) {
    const p = this.get(id);
    if (!p) return;
    p.away = false;
    p.missed = 0;
    if (this.phase === 'waiting') this.nextHand();
    else if (id === this.actorId && this.phase === 'betting') this.armTurn();
    this.onChange();
  }

  options(p) {
    const toCall = Math.min(p.stack, Math.max(0, this.currentBet - p.bet));
    const max = p.bet + p.stack;
    const othersCanRespond = this.contenders().some(q => q !== p && q.stack > 0);
    // A short all-in does not reopen the betting to someone who already acted.
    const reopened = !p.acted || this.currentBet - p.betAtAct >= this.lastRaise;
    const canRaise = max > this.currentBet && othersCanRespond && reopened;
    return { toCall, canRaise, min: Math.min(max, this.currentBet + this.lastRaise), max };
  }

  act(id, type, amount, turn) {
    const p = this.get(id);
    if (!p || this.phase !== 'betting' || id !== this.actorId || turn !== this.turn) throw new Error('It is not your turn.');
    const o = this.options(p);
    if (!['fold', 'check', 'call', 'raise'].includes(type)) throw new Error('Unknown action.');
    if (type === 'check' && o.toCall) throw new Error('You cannot check: there is a bet to call.');
    if (type === 'call' && !o.toCall) type = 'check';
    if (type === 'raise') {
      if (!o.canRaise) throw new Error('You cannot raise here.');
      if (!Number.isInteger(amount) || amount < o.min || amount > o.max) throw new Error(`Raise to between ${o.min} and ${o.max}.`);
    }
    p.away = false;
    p.missed = 0;
    this.apply(p, type, amount);
  }

  apply(p, type, amount) {
    const facing = this.currentBet;
    if (type === 'fold') { p.folded = true; p.label = 'Fold'; }
    if (type === 'check') p.label = 'Check';
    if (type === 'call') { this.put(p, facing - p.bet, true); p.label = 'Call'; }
    if (type === 'raise') {
      this.put(p, amount - p.bet, true);
      const size = amount - facing;
      if (size >= this.lastRaise) this.lastRaise = size;
      this.currentBet = amount;
      p.label = facing ? 'Raise' : 'Bet';
    }
    if (type !== 'fold' && p.stack === 0) p.label = 'All in';
    p.acted = true;
    p.betAtAct = this.currentBet;
    this.advance(p);
  }

  // Return the part of a bet nobody matched, then clear the street's bets.
  collect() {
    const sorted = this.players.filter(p => p.inHand).sort((a, b) => b.bet - a.bet);
    const extra = sorted[0].bet - sorted[1].bet;
    if (extra > 0 && !sorted[0].folded) {
      sorted[0].stack += extra;
      sorted[0].total -= extra;
    }
    for (const p of this.players) p.bet = 0;
  }

  endStreet() {
    this.actorId = null;
    this.collect();
    if (this.street === 3) return this.showdown();
    const canBet = this.contenders().filter(p => p.stack > 0).length > 1;
    if (!canBet) {
      // All in: turn the hands up and run out the board.
      this.phase = 'runout';
      this.contenders().forEach(p => { p.shown = true; });
      this.after(this.pace.runout, () => {
        this.dealStreet();
        if (this.street < 3) return this.endStreet();
        this.after(this.pace.runout / 2, () => this.showdown()); // let the last card land first
        this.onChange();
      });
      this.onChange();
      return;
    }
    this.phase = 'betting';
    this.dealStreet();
    for (const p of this.contenders()) { p.acted = false; p.betAtAct = 0; if (p.label !== 'All in') p.label = ''; }
    this.currentBet = 0;
    this.lastRaise = this.blinds[1];
    this.advance(this.get(this.buttonId));
  }

  dealStreet() {
    this.street++;
    this.deck.pop(); // burn
    for (let i = 0; i < (this.street === 1 ? 3 : 1); i++) this.board.push(this.deck.pop());
  }

  winUncontested(p) {
    this.actorId = null;
    this.collect();
    const amount = this.pot();
    p.stack += amount;
    this.finishHand([{ id: p.id, amount, text: `${p.name} wins ${amount.toLocaleString('en-US')}` }], this.pace.foldedWin);
  }

  showdown() {
    const live = this.contenders();
    live.forEach(p => { p.shown = true; p.score = bestHand([...p.cards, ...this.board]); });
    const entries = this.players.filter(p => p.inHand).map(p => ({ id: p.id, total: p.total, folded: p.folded }));
    const won = new Map();
    const order = this.clockwise(this.get(this.buttonId).seat); // odd chips go left of the button
    for (const pot of buildPots(entries)) {
      const able = order.filter(p => pot.eligible.includes(p.id));
      const best = able.reduce((b, p) => (!b || compare(p.score, b) > 0 ? p.score : b), null);
      const winners = able.filter(p => compare(p.score, best) === 0);
      const share = Math.floor(pot.amount / winners.length);
      let odd = pot.amount - share * winners.length;
      for (const w of winners) won.set(w, (won.get(w) || 0) + share + (odd-- > 0 ? 1 : 0));
    }
    const wins = [...won].map(([p, amount]) => {
      p.stack += amount;
      return { id: p.id, amount, text: `${p.name} wins ${amount.toLocaleString('en-US')} with ${handName(p.score)}` };
    });
    live.forEach(p => { p.label = handName(p.score).replace(/^an? /, ''); });
    this.finishHand(wins, this.pace.showdown);
  }

  finishHand(wins, delay) {
    this.result = wins;
    this.phase = 'between';
    for (const p of this.players) { p.total = 0; p.bet = 0; }
    this.nextAt = this.now() + delay;
    const open = this.elapsed() < this.settings.rebuyMinutes * 60000;
    for (const p of this.seated()) {
      if (p.inHand && !p.stack && open && p.rebuys < this.settings.maxRebuys) p.offerUntil = this.now() + delay + REBUY_DECISION_MS;
    }
    this.nextHand();
    this.onChange();
  }

  // --- throwing things at each other: just for fun, never touches the hand ---
  throwAt(id, target, kind, note) {
    const p = this.get(id), q = this.get(target);
    if (!this.throwsOn) throw new Error('The host has turned throwing off.');
    if (this.status !== 'running') throw new Error('Wait until the game is running.');
    if (!p || !q || q.out || p === q || !THROWS.includes(kind)) throw new Error('You cannot throw that.');
    if (this.now() - (p.threwAt || 0) < THROW_GAP_MS) throw new Error('Reloading! Wait a few seconds before you throw again.');
    p.threwAt = this.now();
    const text = [...String(note || '').replace(/[\s\p{C}]+/gu, ' ').trim()].slice(0, 40).join('');
    return { from: p.id, to: q.id, name: p.name, kind, note: text };
  }

  setThrows(id, on) {
    this.requireHost(id);
    this.throwsOn = !!on;
    this.onChange();
  }

  // --- what one player is allowed to see ---
  view(id) {
    const me = this.get(id);
    const now = this.now();
    const levelMs = this.settings.levelMinutes * 60000;
    const idx = this.levelIndex();
    const total = this.players.length;
    const places = this.outOrder.map((pid, i) => ({ place: total - i, name: (this.get(pid) || {}).name }));
    if (this.status === 'finished') places.push({ place: 1, name: this.seated()[0].name });
    const live = this.contenders();
    return {
      status: this.status, phase: this.phase, you: id, host: this.hostId, settings: this.settings,
      throwsOn: this.throwsOn, pauseWanted: this.pauseWanted, handNo: this.handNo, board: this.board, pot: this.pot(),
      turn: this.turn, actor: this.actorId, turnLeft: this.phase === 'betting' ? Math.max(0, this.deadline - now) : 0,
      blinds: this.blinds, level: idx + 1, nextBlinds: this.levelAt(idx + 1),
      levelLeft: levelMs - (this.elapsed() % levelMs), clockOn: this.clockSince !== null,
      button: this.buttonId, result: this.result, places: places.reverse(),
      options: me && id === this.actorId && this.phase === 'betting' ? { ...this.options(me), currentBet: this.currentBet } : null,
      rebuyLeft: me && !me.stack && !me.out && me.offerUntil > now ? me.offerUntil - now : 0,
      yourHand: me && me.inHand && !me.folded && this.board.length >= 3 && live.includes(me)
        ? handName(bestHand([...me.cards, ...this.board])) : null,
      players: this.players.slice().sort((a, b) => a.seat - b.seat).map(p => ({
        id: p.id, name: p.name, seat: p.seat, stack: p.stack, bet: p.bet, out: p.out, connected: p.connected,
        away: p.away, inHand: p.inHand, folded: p.folded, label: p.label, rebuys: p.rebuys,
        cards: p.cards.length ? (p.id === id || p.shown ? p.cards : ['', '']) : [],
      })),
    };
  }
}

module.exports = { Game, DEFAULTS, bestHand, compare, handName, buildPots, cleanSettings };
