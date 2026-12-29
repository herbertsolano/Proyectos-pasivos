import test from 'node:test';
import assert from 'node:assert/strict';
import { atr, backtest, closedCandles, ema, inSchedule, nightCost, planOrder, rsi, signals, stressTest } from '../js/strategy.js';

const H = 3600e3;
const candle = (t, o, h, l, c, spread = 0.1) => {
  const q = (bid) => ({ bid, ask: bid + spread });
  return { t, open: q(o), high: q(h), low: q(l), close: q(c) };
};
function series(n, seed = 1) {
  let x = seed, price = 100;
  const rand = () => (x = (x * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: n }, (_, i) => {
    const open = price;
    price += Math.sin(i / 200) * 0.2 + Math.sin(i / 8) * 0.5 + (rand() - 0.5) * 2;
    return candle(i * H, open, Math.max(open, price) + rand(), Math.min(open, price) - rand(), price, 0.05);
  });
}
const market = (over = {}) => ({
  instrument: { lotSize: 1, marginFactor: 5, marginFactorUnit: 'PERCENTAGE' },
  dealingRules: {
    minDealSize: { unit: 'POINTS', value: 0.1 }, maxDealSize: { unit: 'POINTS', value: 1000 },
    minSizeIncrement: { unit: 'POINTS', value: 0.1 },
    minStopOrProfitDistance: { unit: 'PERCENTAGE', value: 0.01 },
    maxStopOrProfitDistance: { unit: 'PERCENTAGE', value: 60 }, ...over,
  },
  snapshot: { bid: 99.9, offer: 100, decimalPlacesFactor: 2 },
});
const order = { side: 'BUY', stopDist: 2, rr: 2, riskPct: 1, equity: 1000, available: 1000, leverage: 20, fx: 1, market: market() };

test('indicadores: valores calculados a mano', () => {
  assert.deepEqual(ema([1, 2, 3, 4], 3), [null, null, 2, 3]);
  assert.equal(rsi([1, 2, 3, 4], 3)[3], 100);
  assert.equal(rsi([1, 2, 1, 2, 1], 2)[2], 50);
  assert.equal(rsi([1, 2, 1, 2, 1], 2)[3], 75);
  assert.equal(atr([candle(0, 1, 3, 1, 2), candle(1, 2, 6, 2, 5)], 2)[1], 3);
});

test('las señales no usan datos futuros', () => {
  const c = series(2000);
  for (const strategy of ['ema', 'rsi']) {
    const all = signals(c, { strategy, atrMult: 2 });
    assert.ok(all.some((s) => s.side === 'BUY') && all.some((s) => s.side === 'SELL'), strategy);
    for (let i = 199; i < c.length; i += 23) {
      assert.deepEqual(signals(c.slice(0, i + 1), { strategy, atrMult: 2 }).at(-1), all[i]);
    }
  }
});

test('la vela en curso se descarta', () => {
  assert.equal(closedCandles(series(3), 'HOUR', 3 * H - 1).length, 2);
  assert.equal(closedCandles(series(3), 'HOUR', 3 * H).length, 3);
});

test('tamaño según riesgo, con stop y objetivo del lado correcto', () => {
  const buy = planOrder(order);
  assert.deepEqual([buy.size, buy.stopLevel, buy.profitLevel, buy.risk], [5, 98, 104, 10]);
  const sell = planOrder({ ...order, side: 'SELL' });
  assert.deepEqual([sell.size, sell.stopLevel, sell.profitLevel], [5, 101.9, 95.9]);
  assert.equal(planOrder({ ...order, fx: 0.5 }).size, 10);
});

test('límites: margen, máximo, mínimo, spread y redondeo hacia abajo', () => {
  assert.equal(planOrder({ ...order, available: 20 }).size, 2);
  assert.equal(planOrder({ ...order, leverage: 1, available: 400 }).size, 2);
  assert.equal(planOrder({ ...order, market: market({ maxDealSize: { value: 3 } }) }).size, 3);
  assert.match(planOrder({ ...order, equity: 10 }).error, /mínimo/);
  assert.match(planOrder({ ...order, stopDist: 0.3 }).error, /spread/);
  assert.equal(planOrder({ ...order, stopDist: 2.9 }).size, 3.4);
  assert.equal(planOrder({ ...order, available: -5 }).size, undefined);
});

test('acepta los nombres antiguos de dealingRules', () => {
  const old = market({ minStopOrProfitDistance: undefined, minNormalStopOrLimitDistance: { unit: 'PERCENTAGE', value: 5 } });
  assert.equal(planOrder({ ...order, market: old }).stopLevel, 94.5);
});

test('horario: tramo normal, cruzando medianoche, todo el día y cambio de hora', () => {
  const open = (openFrom, openTo, iso, timeZone = 'UTC') => inSchedule({ openFrom, openTo, timeZone }, Date.parse(iso));
  assert.deepEqual(['07:59', '08:00', '19:59', '20:00'].map((h) => open('08:00', '20:00', `2026-01-05T${h}Z`)), [false, true, true, false]);
  assert.deepEqual(['21:59', '22:00', '00:00', '05:59', '06:00'].map((h) => open('22:00', '06:00', `2026-01-05T${h}Z`)), [false, true, true, true, false]);
  assert.equal(open('09:00', '00:00', '2026-01-05T23:59Z'), true);
  assert.equal(open('00:00', '00:00', '2026-01-05T03:00Z'), true);
  assert.equal(open('08:00', '09:00', '2026-01-05T07:30Z', 'Europe/Madrid'), true); // invierno, UTC+1
  assert.equal(open('08:00', '09:00', '2026-07-06T07:30Z', 'Europe/Madrid'), false); // verano, UTC+2
});

test('la prueba histórica solo entra dentro del horario', () => {
  const c = series(3000, 7);
  const params = { strategy: 'ema', atrMult: 2, rr: 2, timeZone: 'UTC' };
  const all = backtest(c, params).trades;
  const day = backtest(c, { ...params, openFrom: '08:00', openTo: '20:00' }).trades;
  const night = backtest(c, { ...params, openFrom: '20:00', openTo: '08:00' }).trades;
  assert.ok(day > 0 && night > 0 && day < all && night < all);
  // Sin velas de esa hora no hay ninguna operación posible.
  assert.equal(backtest(c, { ...params, openFrom: '08:10', openTo: '08:50' }).trades, 0);
});

test('prueba histórica: coincide con un cálculo independiente', () => {
  const c = series(1000, 7);
  const params = { strategy: 'ema', atrMult: 2, rr: 2 };
  const sig = signals(c, params);
  const expected = [];
  for (let i = 0; i < c.length - 1; i++) {
    const { side, stopDist } = sig[i];
    if (!side) continue;
    const buy = side === 'BUY';
    const entry = buy ? c[i + 1].open.ask : c[i + 1].open.bid;
    let j = i + 1;
    let r = null;
    for (; j < c.length && r === null; j++) {
      const loss = buy ? entry - c[j].low.bid : c[j].high.ask - entry;
      const gain = buy ? c[j].high.bid - entry : entry - c[j].low.ask;
      if (loss >= stopDist) r = -1;
      else if (gain >= 2 * stopDist) r = 2;
    }
    if (r === null) break;
    expected.push(r);
    i = j - 2; // se vuelve a buscar señal en la vela en que se cerró
  }
  const result = backtest(c, params);
  assert.ok(expected.length > 5 && expected.includes(2) && expected.includes(-1));
  assert.equal(result.trades, expected.length);
  assert.ok(Math.abs(result.net - expected.reduce((a, b) => a + b, 0)) < 0.2);
  assert.equal(backtest([], params).trades, 0);
});

test('prueba histórica: cobra cada noche en contra, no suma las que serían a favor', () => {
  const c = series(3000, 7);
  const params = { strategy: 'ema', atrMult: 2, rr: 2 };
  const fee = { longRate: -0.02, shortRate: 0.01, swapChargeTimestamp: Date.parse('2024-02-15T21:00Z'), swapChargeInterval: 1440 };
  const free = backtest(c, params).curve;
  const paid = backtest(c, { ...params, overnight: fee }).curve;
  assert.deepEqual(paid.map((p) => p.at), free.map((p) => p.at));
  const costs = paid.map((p, i) => free[i].amount - p.amount);
  assert.ok(costs.every((x) => x >= -1e-12) && costs.some((x) => x > 0) && costs.some((x) => x === 0));
  const twice = backtest(c, { ...params, overnight: { ...fee, longRate: -0.04 } }).curve;
  twice.forEach((p, i) => assert.ok(Math.abs(free[i].amount - p.amount - 2 * costs[i]) < 1e-9));
  assert.deepEqual(backtest(c, { ...params, overnight: {} }).curve, free);

  // Una compra a 100 con stop a 1 que pasa dos veces por las 21:00 paga 2 × 0,02 % de 100 = 0,04 R.
  const flat = nightCost(fee, 1, Date.parse('2026-01-05T21:00Z'), Date.parse('2026-01-07T21:00Z'));
  assert.ok(Math.abs(flat * 100 - 0.04) < 1e-12); // la noche en que se abre a esa misma hora no cuenta
  assert.equal(nightCost(fee, 1, Date.parse('2026-01-05T21:00Z'), Date.parse('2026-01-06T20:00Z')), 0);
  assert.equal(nightCost(fee, -1, 0, 100 * 86400e3), 0);
});

test('prueba de resistencia: los tercios suman el total y el doble de spread empeora de media', () => {
  const c = series(3000, 7);
  const cases = stressTest(c, { strategy: 'ema', atrMult: 2, rr: 2 });
  const [base, , ...rest] = cases;
  assert.equal(cases.length, 9);
  assert.deepEqual(base.curve, backtest(c, { strategy: 'ema', atrMult: 2, rr: 2 }).curve);
  const thirds = rest.slice(-3);
  assert.ok(thirds.every((t) => t.trades > 0));
  assert.equal(thirds.reduce((sum, t) => sum + t.trades, 0), base.trades);
  assert.ok(Math.abs(thirds.reduce((sum, t) => sum + t.net, 0) - base.net) < 1e-9);
  assert.deepEqual(rest[2].curve, backtest(c, { strategy: 'ema', atrMult: 2, rr: 1.5 }).curve);
  // En una serie suelta puede salir mejor por casualidad: se compara la media de muchas.
  const mean = (spread) => {
    let [net, trades] = [0, 0];
    for (let seed = 1; seed <= 30; seed++) {
      const wide = series(1500, seed * 7919).map((x) => ({
        ...x, ...Object.fromEntries(['open', 'high', 'low', 'close'].map((k) => [k, { bid: x[k].bid, ask: x[k].bid + 0.5 }])),
      }));
      const r = backtest(wide, { strategy: 'ema', atrMult: 2, rr: 2, spread });
      net += r.net;
      trades += r.trades;
    }
    return net / trades;
  };
  assert.ok(mean(2) < mean(1) - 0.05);
  assert.equal(stressTest(c.slice(0, 50), { strategy: 'ema', atrMult: 2, rr: 2 })[0].trades, 0);
});
