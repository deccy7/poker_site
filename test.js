'use strict';
const assert = require('assert');
const { Game, bestHand, compare, handName, buildPots, cleanSettings } = require('./engine');

let count = 0;
const test = (name, fn) => { fn(); count++; console.log('ok  ' + name); };
const h = s => s.split(' ');

// Fake clock, so whole tournaments run instantly
const INSTANT = { dealCard: 0, dealSettle: 0, street: 0 }; // most tests act straight away
function world(settings, names, pace = INSTANT) {
  let t = 1e6;
  const jobs = [];
  const g = new Game({
    settings, pace, now: () => t,
    schedule: (fn, ms) => { const j = { at: t + ms, fn }; jobs.push(j); return () => { const i = jobs.indexOf(j); if (i >= 0) jobs.splice(i, 1); }; },
  });
  names.forEach(n => { g.addPlayer(n, n); g.setConnected(n, true); });
  return {
    g, wait: ms => { t += ms; },
    tick() {
      if (!jobs.length) return false;
      jobs.sort((a, b) => a.at - b.at);
      const j = jobs.shift(); t = Math.max(t, j.at); j.fn(); return true;
    },
  };
}
const chips = g => g.players.reduce((n, p) => n + p.stack + p.total, 0);
// Set exact stacks, then deal a hand
function rig(stacks, level = [50, 100, 0]) {
  const names = Object.keys(stacks);
  const w = world({ levels: [level], rebuyMinutes: 0 }, names);
  names.forEach((n, i) => { const p = w.g.get(n); p.stack = stacks[n]; p.seat = i; });
  w.g.status = 'running'; w.g.nextAt = 0; w.g.nextHand();
  return w;
}
const act = (g, type, amount) => g.act(g.actorId, type, amount, g.turn);

test('ranks hands correctly', () => {
  const ladder = ['As Kd 9h 7c 4s 3d 2h', 'As Ad 9h 7c 4s 3d 2h', 'As Ad 9h 9c 4s 3d 2h', 'As Ad Ah 9c 4s 3d 2h',
    'As 2d 3h 4c 5s Kd Kh', '2s 3d 4h 5c 6s Kd Kh', 'As Js 9s 4s 2s Kd Kh', 'As Ad Ah 9c 9s 3d 2h',
    'As Ad Ah Ac 4s 3d 2h', '5s 6s 7s 8s 9s Kd Kh', 'As Ks Qs Js Ts 3d 2h'].map(s => bestHand(h(s)));
  for (let i = 1; i < ladder.length; i++) assert(compare(ladder[i], ladder[i - 1]) > 0, 'step ' + i);
  assert.equal(handName(ladder[10]), 'a royal flush');
});
test('kickers and split hands', () => {
  assert(compare(bestHand(h('As Ad Kh 7c 4s 3d 2h')), bestHand(h('Ah Ac Qh 7c 4s 3d 2h'))) > 0);
  assert.equal(compare(bestHand(h('2s 3d Ah Kh Qh Jh Th')), bestHand(h('4s 5d Ah Kh Qh Jh Th'))), 0);
  assert(compare(bestHand(h('Ks Kd Qh Qc Js Jd Ah')), bestHand(h('Ks Kd Qh Qc Js Jd 9h'))) > 0); // three pairs
  assert.equal(bestHand(h('Ks Kd Kh Qc Qs Qd 9h'))[0], 6); // two sets make a full house
});
test('side pots', () => {
  assert.deepEqual(buildPots([{ id: 'a', total: 100 }, { id: 'b', total: 300 }, { id: 'c', total: 300 }, { id: 'd', total: 50, folded: true }]),
    [{ amount: 350, eligible: ['a', 'b', 'c'] }, { amount: 400, eligible: ['b', 'c'] }]);
  assert.deepEqual(buildPots([{ id: 'a', total: 20 }, { id: 'b', total: 50, folded: true }, { id: 'c', total: 20 }]),
    [{ amount: 90, eligible: ['a', 'c'] }]);
});
test('heads up: button posts small blind, acts first, then last', () => {
  const { g } = rig({ a: 1000, b: 1000 });
  assert.equal(g.buttonId, g.sbId); assert.equal(g.actorId, g.buttonId);
  act(g, 'call'); assert.equal(g.actorId, g.bbId);
  act(g, 'check'); assert.equal(g.board.length, 3); assert.equal(g.actorId, g.bbId);
});
test('big blind keeps the option to raise', () => {
  const { g } = rig({ a: 1000, b: 1000, c: 1000 });
  act(g, 'call'); act(g, 'call');
  assert.equal(g.actorId, g.bbId); assert.equal(g.options(g.get(g.bbId)).canRaise, true);
});
test('minimum raise is enforced', () => {
  const { g } = rig({ a: 5000, b: 5000, c: 5000 });
  assert.throws(() => act(g, 'raise', 150)); act(g, 'raise', 300);
  assert.equal(g.options(g.get(g.actorId)).min, 500);
});
test('short all-in does not reopen betting, a full raise does', () => {
  let { g } = rig({ a: 5000, b: 400, c: 5000 }); // a button, b small, c big
  act(g, 'raise', 300); act(g, 'raise', 400); act(g, 'call');
  assert.equal(g.actorId, 'a'); assert.equal(g.options(g.get('a')).canRaise, false);
  ({ g } = rig({ a: 5000, b: 500, c: 5000 }));
  act(g, 'raise', 300); act(g, 'raise', 500); act(g, 'call');
  assert.equal(g.options(g.get('a')).canRaise, true);
});
test('three-way all-in pays main and side pots correctly', () => {
  const w = rig({ a: 300, b: 1000, c: 2000 });
  const g = w.g;
  act(g, 'raise', 300); act(g, 'raise', 1000); act(g, 'call');
  assert.equal(g.phase, 'runout');
  g.get('a').cards = h('As Ad'); g.get('b').cards = h('Ks Kd'); g.get('c').cards = h('7s 2d');
  g.deck = h('3c 9h 3s 8d 3d Jc 4h 5s'); // popped from the end: burn, flop, burn, turn, burn, river
  while (!g.result) w.tick();
  assert.deepEqual([g.get('a').stack, g.get('b').stack, g.get('c').stack], [900, 1400, 1000]);
});
test('uncalled bet is returned', () => {
  const { g } = rig({ a: 5000, b: 5000, c: 5000 });
  act(g, 'raise', 2000); act(g, 'fold'); act(g, 'fold');
  assert.equal(g.get('a').stack, 5150);
});
test('big blind too short to cover: callers still pay the full blind', () => {
  const { g } = rig({ a: 5000, b: 5000, c: 30 });
  assert.equal(g.options(g.get('a')).toCall, 100);
});
test('antes are collected from everyone', () => {
  const { g } = rig({ a: 5000, b: 5000, c: 5000 }, [100, 200, 20]);
  assert.equal(g.pot(), 360); assert.equal(g.options(g.get('a')).toCall, 200);
});
test('timeout folds, and a second miss in a row sits the player out', () => {
  const w = rig({ a: 1000, b: 1000 }); const g = w.g, first = g.actorId;
  w.tick(); assert.equal(g.get(first).folded, true); assert.equal(g.get(first).away, false);
  while (!g.get(first).away) w.tick();
  g.back(first); assert.equal(g.get(first).away, false);
});
test('game and blind clock pause when everyone is idle, and resume', () => {
  const w = world({}, ['a', 'b', 'c']), g = w.g; g.start('a');
  let n = 0; while (g.phase !== 'waiting') { assert(w.tick()); assert(++n < 100); }
  assert(g.handNo <= 4, 'dealt ' + g.handNo); const e = g.elapsed(), hand = g.handNo;
  w.wait(3600000); assert(!w.tick()); assert.equal(g.elapsed(), e); assert.equal(g.handNo, hand);
  g.back('a'); assert.equal(g.phase, 'betting'); assert.equal(g.handNo, hand + 1);
});
test('table pauses for the deal and between streets, and refuses actions meanwhile', () => {
  const w = world({}, ['a', 'b'], {}), g = w.g, t0 = g.now(); g.start('a');
  assert.equal(g.phase, 'dealing'); assert.equal(g.view('a').options, null); assert.throws(() => g.act('a', 'fold', 0, g.turn));
  w.tick(); assert.equal(g.phase, 'betting'); assert.equal(g.now() - t0, 1020);
  act(g, 'call'); act(g, 'check'); assert.equal(g.phase, 'dealing'); assert.equal(g.board.length, 0); assert.equal(g.get('a').bet, 30);
  w.tick(); assert.equal(g.phase, 'betting'); assert.equal(g.board.length, 3); assert.equal(g.get('a').bet, 0);
});
test('one player away: game carries on for the others', () => {
  const w = rig({ a: 1000, b: 1000, c: 1000 }), g = w.g; g.get('a').away = true;
  w.tick(); assert.equal(g.get('a').folded, true); act(g, 'fold'); w.tick(); assert.equal(g.phase, 'betting'); assert.equal(g.handNo, 2);
});
test('disconnected player folds and can come back', () => {
  const w = rig({ a: 1000, b: 1000, c: 1000 }); const g = w.g;
  g.setConnected('a', false); w.tick(); assert.equal(g.get('a').folded, true);
  g.setConnected('a', true); assert.equal(g.get('a').out, false);
});
test('opponents never receive hidden cards', () => {
  const { g } = rig({ a: 1000, b: 1000, c: 1000 });
  const v = g.view('a');
  assert(v.players.filter(p => p.id !== 'a').every(p => p.cards.join('') === ''));
  assert.equal(v.players.find(p => p.id === 'a').cards.join('').length, 4);
  assert(!JSON.stringify(v).includes('deck'));
});
test('out-of-turn, stale and invalid actions are refused', () => {
  const { g } = rig({ a: 1000, b: 1000, c: 1000 });
  assert.throws(() => g.act('b', 'call', 0, g.turn)); assert.throws(() => g.act('a', 'call', 0, g.turn - 1));
  assert.throws(() => act(g, 'check')); assert.throws(() => act(g, 'raise', 1e9)); assert.throws(() => act(g, 'raise', 250.5));
  assert.throws(() => g.pause('b', true));
});
test('late entry closes on time', () => {
  const w = world({ lateMinutes: 15 }, ['a', 'b']); w.g.start('a');
  w.wait(14 * 60000); w.g.addPlayer('c', 'c'); assert.equal(w.g.get('c').stack, 3000);
  w.wait(61000); assert.throws(() => w.g.addPlayer('d', 'd'), /Late entry/);
});
test('rebuy works once inside the window, and not after it', () => {
  for (const [mins, offered] of [[5, true], [31, false]]) {
    const w = world({}, ['a', 'b']), g = w.g; g.start('a'); w.wait(mins * 60000);
    g.get('a').cards = h('As Ad'); g.get('b').cards = h('7s 2d');
    g.deck = h('3c 9h 3s 8d 3d Jc 4h 5s');
    act(g, 'raise', 3000); act(g, 'call');
    while (!g.result) w.tick();
    assert.equal(g.view('b').rebuyLeft > 0, offered);
    if (offered) {
      g.rebuy('b', true); assert.equal(g.get('b').stack, 3000); assert.equal(g.get('b').rebuys, 1);
      assert.throws(() => g.rebuy('b', true));
    } else { while (g.status !== 'finished') w.tick(); assert.equal(g.view('a').places[0].name, 'a'); }
  }
});
test('pause holds after the hand and stops the blind clock', () => {
  const w = rig({ a: 1000, b: 1000 }), g = w.g; g.pause('a', true); act(g, 'fold'); w.tick();
  assert.equal(g.phase, 'paused'); const e = g.elapsed(); w.wait(600000); assert.equal(g.elapsed(), e);
  g.pause('a', false); assert.equal(g.phase, 'betting');
});
test('throwing: limits, checks and host switch, with no effect on the hand', () => {
  const w = rig({ a: 1000, b: 1000, c: 1000 }), g = w.g; w.wait(1e6); const before = JSON.stringify(g.players.map(p => [p.stack, p.bet, p.folded])), turn = g.turn;
  const t = g.throwAt('a', 'b', 'poo', '  You\n\u0000donkey ' + 'x'.repeat(100));
  assert.equal([...t.note].length, 40); assert(t.note.startsWith('You donkey')); assert.equal(t.name, 'a');
  assert.throws(() => g.throwAt('a', 'c', 'clap', ''), /Reloading/); w.wait(5000); assert.equal(g.throwAt('a', 'c', 'clap').note, '');
  assert.throws(() => g.throwAt('b', 'b', 'poo', '')); assert.throws(() => g.throwAt('b', 'zz', 'poo', '')); assert.throws(() => g.throwAt('b', 'a', 'brick', ''));
  assert.throws(() => g.setThrows('b', false)); g.setThrows('a', false); assert.throws(() => g.throwAt('b', 'a', 'poo', ''), /turned throwing off/);
  assert.equal(JSON.stringify(g.players.map(p => [p.stack, p.bet, p.folded])), before); assert.equal(g.turn, turn);
});
test('bad settings are refused', () => {
  assert.throws(() => cleanSettings({ startChips: -5 })); assert.throws(() => cleanSettings({ levels: [[100, 50, 0]] }));
});
test('2,000 random tournaments: chips always add up and one winner remains', () => {
  let hands = 0;
  for (let n = 0; n < 2000; n++) {
    const size = 2 + (n % 8);
    const w = world({ startChips: 1500 }, Array.from({ length: size }, (_, i) => 'p' + i), n % 2 ? INSTANT : undefined), g = w.g;
    g.start('p0');
    let steps = 0, lastBb = null, lastHand = 0;
    while (g.status === 'running') {
      assert(++steps < 50000, 'stuck');
      const expected = g.players.reduce((s, p) => s + 1500 * (1 + p.rebuys), 0);
      if (g.phase === 'betting') {
        if (g.handNo !== lastHand) {
          if (g.handNo === lastHand + 1 && lastBb) assert.notEqual(g.bbId, lastBb, 'big blind twice');
          lastBb = g.bbId; lastHand = g.handNo;
        }
        const p = g.get(g.actorId), o = g.options(p), r = Math.random();
        if (r < 0.03) g.setConnected(p.id, !p.connected);
        else if (r < 0.05) w.tick();
        else if (o.canRaise && r < 0.25) act(g, 'raise', r < 0.09 ? o.max : o.min + Math.floor(Math.random() * Math.min(300, o.max - o.min + 1)) );
        else if (o.toCall && r < 0.5) act(g, 'fold');
        else act(g, o.toCall ? 'call' : 'check');
        w.wait(4000);
        if (Math.random() < 0.05) g.players.forEach(q => g.setConnected(q.id, true));
      } else {
        const b = g.players.find(p => !p.out && !p.stack && p.offerUntil > g.now());
        if (b && Math.random() < 0.5) g.rebuy(b.id, Math.random() < 0.7);
        else if (g.phase === 'waiting') g.players.forEach(q => { g.setConnected(q.id, true); g.back(q.id); });
        else w.tick();
      }
      assert(g.players.every(p => p.stack >= 0 && Number.isInteger(p.stack)));
      const after = g.players.reduce((s, p) => s + 1500 * (1 + p.rebuys), 0);
      assert.equal(chips(g), after, `chips drifted from ${expected}`);
    }
    hands += g.handNo;
    const v = g.view('p0');
    assert.deepEqual(v.places.map(x => x.place), Array.from({ length: size }, (_, i) => i + 1));
  }
  console.log(`    ${hands.toLocaleString('en-US')} hands played`);
});
console.log(`\n${count} tests passed`);
