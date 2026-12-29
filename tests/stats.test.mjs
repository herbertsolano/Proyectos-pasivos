import test from 'node:test';
import assert from 'node:assert/strict';
import { daily, groupItems, matchJournal, normalize, reconcile, returnPct, summarize, toCsv, verdict } from '../js/stats.js';

const tx = (dateUtc, transactionType, size, instrumentName, extra = {}) =>
  ({ dateUtc, transactionType, size, instrumentName, currency: 'USD', status: 'PROCESSED', reference: dateUtc, ...extra });
const RAW = [
  tx('2026-01-02T10:00:00.000', 'TRADE', '20.0', 'GOLD'),
  tx('2026-01-01T10:00:00.000', 'DEPOSIT', '1000', undefined),
  tx('2026-01-03T10:00:00.000', 'TRADE', '-10.5', 'GOLD'),
  tx('2026-01-03T22:00:00.000', 'SWAP', '-0.5', 'US500'),
  tx('2026-02-04T10:00:00.000', 'TRADE', '-9', 'US500'),
];
const { items } = normalize(RAW, 'USD');

test('normaliza: orden, duplicados, estados y datos no válidos', () => {
  assert.deepEqual(items.map((t) => t.amount), [1000, 20, -10.5, -0.5, -9]);
  assert.equal(normalize([...RAW, ...RAW], 'USD').items.length, 5);
  const odd = normalize([
    tx('2026-01-01T00:00:00', 'TRADE', '', 'A'), tx('2026-01-01T00:00:00', 'TRADE', '5', 'A', { currency: 'EUR' }),
    tx('2026-01-01T00:00:00', 'TRADE', '5', 'A', { status: 'PENDING' }),
  ], 'USD');
  assert.deepEqual([odd.items.length, odd.skipped], [0, 2]);
});

test('resumen: el depósito no cuenta como ganancia', () => {
  const s = summarize(items);
  assert.deepEqual(
    [s.trades, s.wins, s.losses, s.won, s.lost, s.costs, s.net, s.best, s.worst],
    [3, 1, 2, 20, -19.5, -0.5, 0, 20, -10.5]);
  assert.equal(s.drawdown, 20);
  assert.equal(s.avgLoss, -9.75);
  assert.equal(s.profitFactor, 20 / 19.5);
  assert.deepEqual(s.curve.map((p) => p.value), [20, 9.5, 9, 0]);
  const empty = summarize([]);
  assert.deepEqual([empty.net, empty.winRate, empty.profitFactor], [0, null, null]);
});

test('rentabilidad sobre capital inicial más ingresos', () => {
  const list = normalize([tx('2026-01-01T00:00:00', 'DEPOSIT', '500'), tx('2026-01-02T00:00:00', 'TRADE', '75', 'A')], 'USD').items;
  assert.equal(returnPct(list, 1575), 5); // 1000 iniciales + 500, gana 75
  assert.equal(returnPct([], 0), null);
});

test('desglose por instrumento y mes: suma lo mismo que el total', () => {
  const byName = groupItems(items, 'instrument');
  assert.deepEqual(byName.map((g) => [g.key, g.net]), [['GOLD', 9.5], ['US500', -9.5]]);
  assert.deepEqual(groupItems(items, 'month').map((g) => [g.key, g.trades]), [['2026-02', 1], ['2026-01', 2]]);
});

test('empareja cada cierre del bot con un solo movimiento', () => {
  const at = (s) => Date.parse(s);
  const journal = [
    { dealId: 'a', epic: 'GOLD', name: 'Gold', closedAt: at('2026-01-02T10:00:03Z') },
    { dealId: 'b', epic: 'GOLD', name: 'Gold', closedAt: at('2026-01-02T10:00:40Z') },
    { dealId: 'c', epic: 'US500', name: 'US 500', closedAt: at('2026-01-03T10:00:00Z') },
    { dealId: 'd', epic: 'US500', name: 'US 500' },
  ];
  assert.deepEqual([...matchJournal(items, journal)].map(([t, j]) => [t.amount, j.dealId]), [[20, 'a']]);
});

test('cuadre con el saldo', () => {
  const now = Date.parse('2026-03-01T00:00:00Z');
  const base = { at: Date.parse('2026-01-01T12:00:00Z'), cash: 1000 };
  assert.equal(reconcile(null, 1000, items, now).state, 'new');
  assert.equal(reconcile(base, 1000, items, now).state, 'ok');
  const bad = reconcile(base, 1040, items, now);
  assert.deepEqual([bad.state, bad.diff, bad.base.cash], ['diff', 40, 1000]);
  assert.equal(reconcile({ ...base, diffSince: now - 2 * 86400e3 }, 1040, items, now).base.cash, 1040);
});

test('veredicto: no llama ganadora a una serie corta ni a una dudosa', () => {
  const run = (wins, losses) => verdict([...Array(wins).fill(2), ...Array(losses).fill(-1)]);
  assert.equal(run(20, 9), 'few');
  assert.equal(run(30, 60), 'luck'); // justo en el equilibrio
  assert.equal(run(20, 25), 'luck'); // gana 15 R, pero con 45 operaciones puede ser suerte
  assert.equal(run(150, 150), 'good');
  assert.equal(run(15, 100), 'bad');
  assert.deepEqual([run(0, 30), run(30, 0)], ['bad', 'good']);
});

test('veredicto: si falla algún caso de resistencia deja de ser ganadora, y nunca lo es por ellos', () => {
  const good = [...Array(150).fill(2), ...Array(150).fill(-1)];
  assert.equal(verdict(good, [{ net: 5 }, { net: 1 }]), 'good');
  assert.equal(verdict(good, [{ net: 5 }, { net: 0 }]), 'fragile');
  assert.equal(verdict([...Array(20).fill(2), ...Array(25).fill(-1)], [{ net: 5 }]), 'luck');
});

test('veredicto conjunto: 20 instrumentos iguales no valen por 20 pruebas', () => {
  const one = Array.from({ length: 15 }, (_, i) => ({ at: i * 86400e3 + 5, amount: i % 5 ? 2 : -1 }));
  const all = Array.from({ length: 20 }, () => one).flat();
  assert.equal(verdict(all.map((t) => t.amount)), 'good');
  assert.deepEqual(daily(all), one.map((t) => t.amount * 20));
  assert.equal(verdict(daily(all)), 'few');
});

test('CSV: coma decimal, comillas y fórmulas neutralizadas', () => {
  assert.equal(toCsv([['a"b', -1.5, null, '=1+1']]), '\ufeff"a""b";-1,5;;"\'=1+1"');
});
