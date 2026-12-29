import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, Engine, validateConfig } from '../js/engine.js';
import { Journal } from '../js/journal.js';
import { signals } from '../js/strategy.js';

const H = 3600e3;
const DAY = 24 * H;

function memoryStore() {
  const data = new Map();
  return { get: (k, d) => (data.has(k) ? structuredClone(data.get(k)) : d), set: (k, v) => data.set(k, structuredClone(v)) };
}

// Serie cuya última vela da una señal de compra.
function candlesWithSignal() {
  const all = [];
  let price = 2000;
  for (let i = 0; i < 1500; i++) {
    const open = price;
    price += Math.sin(i / 200) * 2 + Math.sin(i / 8) * 5 + Math.sin(i * 7.3) * 4 + 0.2;
    const q = (b) => ({ bid: b, ask: b + 0.3 });
    all.push({ t: i * H, open: q(open), close: q(price), high: q(Math.max(open, price) + 2), low: q(Math.min(open, price) - 2) });
  }
  const last = signals(all, { strategy: 'ema', atrMult: 2 }).findLastIndex((s, i) => s.side === 'BUY' && i > 600);
  assert.ok(last > 0);
  return all.slice(0, last + 1);
}

function setup({ checksPerTick, epics = ['GOLD'] } = {}) {
  const candles = candlesWithSignal();
  const quote = candles.at(-1).close;
  const close = candles.at(-1).t + H;
  const api = {
    time: close - 60e3, orders: [], checked: [], equity: 1000, open: [], canDelete: true,
    now() { return this.time; },
    async account() { return { currency: 'USD', balance: { balance: this.equity, available: 900 } }; },
    async positions() { return this.open; },
    async preferences() { return { leverages: { COMMODITIES: { current: 20 } } }; },
    async prices(epic) { this.checked.push(epic); return candles.filter((c) => c.t <= this.time); },
    async market() {
      return {
        instrument: { type: 'COMMODITIES', currency: 'USD', lotSize: 1, marginFactor: 5, marginFactorUnit: 'PERCENTAGE' },
        dealingRules: {
          minDealSize: { value: 0.01 }, maxDealSize: { value: 1000 }, minSizeIncrement: { value: 0.01 },
          minStopOrProfitDistance: { unit: 'PERCENTAGE', value: 0.01 }, maxStopOrProfitDistance: { unit: 'PERCENTAGE', value: 60 },
        },
        snapshot: { marketStatus: 'TRADEABLE', bid: quote.bid, offer: quote.ask, decimalPlacesFactor: 2 },
      };
    },
    async order(body) { this.orders.push(body); throw new Error('corte de red'); },
  };
  const store = memoryStore();
  const engine = new Engine({ api, store, journal: new Journal({ api, store }), checksPerTick });
  engine.start({ ...DEFAULTS, epics });
  return { api, store, engine, close };
}

test('opera una vez por vela aunque falle el envío o se reinicie', async () => {
  const { api, store, engine, close } = setup();
  await engine.tick();
  assert.equal(api.orders.length, 0); // al arrancar no opera sobre una vela pasada
  api.time = close + 6000;
  await engine.tick();
  assert.equal(api.orders.length, 1);
  const restarted = new Engine({ api, store, journal: new Journal({ api, store }) });
  for (let i = 0; i < 5; i++) { api.time += 60e3; await restarted.tick(); }
  assert.equal(api.orders.length, 1);
});

test('no opera con la pérdida diaria alcanzada ni parado', async () => {
  for (const block of [({ api }) => { api.equity = 969; }, ({ engine }) => engine.stop()]) {
    const ctx = setup();
    await ctx.engine.tick();
    block(ctx);
    ctx.api.time = ctx.close + 6000;
    await ctx.engine.tick();
    assert.equal(ctx.api.orders.length, 0);
  }
});

test('pérdida semanal: frena hasta el lunes aunque cambie el día, y sirve para un bot anterior', async () => {
  const ctx = setup();
  const { api, store, engine } = ctx;
  const monday = Date.parse('2026-03-02T00:00Z');
  store.set('config', { ...store.get('config'), dailyLossPct: 20 });
  const at = async (time, equity) => { api.time = time; api.equity = equity; await engine.refresh(); return engine.snapshot().brake; };
  store.set('day', { date: '2026-03-02', equity: 1000, trades: 2 }); // guardado por la versión anterior
  assert.equal(await at(monday + 9 * H, 990), null);
  assert.deepEqual([engine.snapshot().trades, store.get('day').weekEquity], [2, 1000]);
  assert.equal(await at(monday + 2 * DAY, 941), null);
  assert.match(await at(monday + 3 * DAY, 940), /semanal del 6 %, hasta el lunes/);
  assert.match(await at(monday + 7 * DAY - 1, 935), /semanal/); // domingo
  assert.equal(await at(monday + 7 * DAY, 935), null);
  assert.equal(store.get('day').weekEquity, 935);
});

test('racha de pérdidas: descansa 24 h, vuelve a contar desde cero y no abre mientras tanto', async () => {
  const ctx = setup();
  const { api, store, engine, close } = ctx;
  const trade = (hoursAgo, win, side = 'BUY') => ({
    dealId: `d${hoursAgo}`, side, entry: 100, exit: (side === 'BUY') === win ? 101 : 99,
    openedAt: close - hoursAgo * H - H, closedAt: close - hoursAgo * H,
  });
  const pause = (list, max = 3) => { store.set('journal', list); return engine.journal.pausedUntil(max); };
  assert.equal(pause([trade(5, false), trade(4, false, 'SELL')]), 0);
  assert.equal(pause([trade(5, false), trade(4, true), trade(3, false), trade(2, false)]), 0);
  const three = [trade(3, false), trade(5, false), trade(4, false, 'SELL')]; // en cualquier orden
  assert.equal(pause(three), close + 21 * H);
  assert.equal(pause([...three, trade(1, false)]), close + 21 * H); // cerrada durante el descanso
  const old = [trade(40, false), trade(39, false), trade(38, false)];
  assert.equal(pause([...old, trade(3, false), trade(2, false)]), close - 14 * H); // ya pasó: cuenta de nuevo

  engine.start({ ...DEFAULTS, epics: ['GOLD'], maxLosses: 3, timeZone: 'UTC' });
  // La tercera pérdida se descubre en el mismo ciclo en que llega una señal de compra.
  const { closedAt, exit, ...open } = trade(1, false);
  store.set('journal', [trade(3, false), trade(2, false), open]);
  api.open = [{ position: { dealId: 'd1' }, market: { epic: 'SILVER' } }];
  api.activity = async () => [{
    type: 'POSITION', status: 'ACCEPTED', source: 'SL', dateUTC: new Date(close).toISOString().slice(0, 23),
    details: { direction: 'SELL', level: 99 },
  }];
  await engine.tick();
  assert.equal(engine.snapshot().brake, null);
  api.open = [];
  api.time = close + 6000;
  await engine.tick();
  assert.equal(api.orders.length, 0);
  assert.match(engine.snapshot().brake, /^3 pérdidas seguidas, hasta el /);
  const log = store.get('log').map((x) => x.message);
  assert.match(log[0], /GOLD: señal de compra no ejecutada: en pausa por 3 pérdidas/);
  assert.match(log[1], /^En pausa por 3 pérdidas seguidas/);
  api.time = close + DAY;
  assert.equal(engine.snapshot().brake, null);
});

test('si falla la búsqueda de cierres sigue operando y lo avisa', async () => {
  const { api, store, engine, close } = setup();
  api.activity = async () => { throw Object.assign(new Error('historial caído'), { status: 500 }); };
  store.set('journal', [{ dealId: 'x', side: 'BUY', entry: 1, openedAt: close - 5 * H }]);
  await engine.tick();
  api.time = close + 6000;
  await engine.tick();
  assert.equal(api.orders.length, 1);
  assert.match(store.get('log')[0].message, /historial caído/);
});

test('respeta el máximo de operaciones del día, aunque se reinicie, y lo renueva al día siguiente', async () => {
  const run = async (ctx, epics, changes = {}) => {
    ctx.engine.start({ ...DEFAULTS, epics, maxPositions: 10, ...changes });
    ctx.api.time = ctx.close - 60e3;
    await ctx.engine.tick();
    ctx.api.time = ctx.close + 6000;
    await ctx.engine.tick();
  };
  const epics = ['GOLD', 'SILVER', 'OIL_CRUDE', 'NATURALGAS'];
  const ctx = setup();
  await run(ctx, epics, { maxTrades: 3 });
  assert.equal(ctx.api.orders.length, 3); // un corte de red también cuenta: la orden pudo entrar
  assert.equal(ctx.engine.snapshot().trades, 3);
  assert.match(ctx.store.get('log')[0].message, /NATURALGAS.*máximo de operaciones del día/);
  await run(ctx, epics, { maxTrades: 3 });
  assert.equal(ctx.api.orders.length, 3);
  ctx.api.time += DAY;
  assert.equal(ctx.engine.snapshot().trades, 0);

  const refusals = [async () => ({ dealStatus: 'REJECTED' }), async () => { throw Object.assign(new Error('x'), { status: 400 }); }];
  for (const order of refusals) {
    const other = setup();
    other.api.order = async (body) => { other.api.orders.push(body); return order(); };
    await run(other, epics, { maxTrades: 3 });
    assert.equal(other.api.orders.length, 4); // lo que Capital.com rechaza no gasta el cupo
    assert.equal(other.engine.snapshot().trades, 0);
  }
});

test('solo abre dentro del horario, en la zona elegida', async () => {
  const at = (time, timeZone) => new Date(time).toLocaleTimeString('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' });
  const timeZone = 'America/Bogota';
  for (const [from, to, expected] of [[0, H, 1], [H, 2 * H, 0], [-H, 0, 0]]) {
    const ctx = setup();
    ctx.engine.start({ ...DEFAULTS, epics: ['GOLD'], timeZone, openFrom: at(ctx.close + from, timeZone), openTo: at(ctx.close + to, timeZone) });
    await ctx.engine.tick();
    ctx.api.time = ctx.close + 6000;
    await ctx.engine.tick();
    assert.equal(ctx.api.orders.length, expected);
    if (!expected) assert.match(ctx.store.get('log')[0].message, /fuera del horario/);
  }
});

test('un bot iniciado con la versión anterior sigue con los límites por defecto', async () => {
  const { api, store, engine, close } = setup();
  const { maxTrades, weeklyLossPct, maxLosses, openFrom, openTo, timeZone, ...old } = DEFAULTS;
  store.set('config', { ...old, epics: ['GOLD'] });
  store.set('day', { date: new Date(api.time).toISOString().slice(0, 10), equity: 1000 });
  await engine.tick();
  api.time = close + 6000;
  await engine.tick();
  assert.equal(api.orders.length, 1);
  assert.deepEqual([engine.config.maxTrades, engine.snapshot().trades], [5, 1]);
});

test('de uno en uno pasa por los 20 y espacia los reintentos', async () => {
  const { api, engine, close } = setup({ checksPerTick: 1, epics: DEFAULTS.epics });
  const round = async () => {
    api.checked = [];
    let ticks = 1;
    while (await engine.tick()) ticks++;
    return ticks;
  };
  assert.equal(DEFAULTS.epics.length, 20);
  assert.equal(await round(), 20);
  assert.deepEqual([...api.checked].sort(), [...DEFAULTS.epics].sort());
  await round();
  assert.equal(api.checked.length, 0); // nada nuevo hasta el siguiente cierre

  const { prices } = api;
  api.prices = async (epic) => { api.checked.push(epic); return []; }; // vela aún sin publicar
  api.time = close + 6000;
  await round();
  assert.equal(api.checked.length, 20);
  await round();
  assert.equal(api.checked.length, 0); // no gasta los reintentos de golpe
  api.time += 60e3;
  api.prices = prices;
  await round();
  assert.equal(api.checked.length, 20);
  assert.equal(new Set(api.orders.map((o) => o.epic)).size, api.orders.length);
});

test('espacia los inicios de sesión fallidos y acaba parando', async () => {
  const { api, engine } = setup();
  let attempts = 0;
  api.account = async () => { attempts++; throw Object.assign(new Error('x'), { status: 401 }); };
  for (let i = 0; i < 5; i++) { await engine.tick(); api.time += 1000; }
  assert.equal(attempts, 1);
  for (let i = 0; i < 20 && engine.running; i++) { api.time += 31 * 60e3; await engine.tick(); }
  assert.equal(engine.running, false);
  assert.equal(attempts, 12);
});

test('el diario busca el cierre por partes y sin salirse del límite de un día', async () => {
  const now = 100 * DAY;
  const api = {
    calls: 0, time: now, now() { return this.time; },
    async activity(dealId, from, to) {
      this.calls++;
      assert.ok(to > from && to - from <= DAY);
      const at = now - 7.5 * DAY;
      return at >= from && at <= to ? [{
        type: 'POSITION', status: 'ACCEPTED', source: 'SL',
        dateUTC: new Date(at).toISOString().slice(0, 23), details: { direction: 'SELL', level: 9 },
      }] : [];
    },
  };
  const journal = new Journal({ api, store: memoryStore() });
  journal.record({ dealId: 'd', side: 'BUY', openedAt: now - 20 * DAY });
  await journal.resolve([{ position: { dealId: 'd' } }]);
  assert.equal(api.calls, 0); // sigue abierta
  for (let i = 0; i < 3; i++) { await journal.resolve([], 3); assert.ok(api.calls <= 3 * (i + 1)); api.time += 60e3; }
  const [entry] = journal.all();
  assert.deepEqual([entry.closedBy, entry.exit, entry.closedAt], ['SL', 9, now - 7.5 * DAY]);
  assert.equal(entry.cursor, undefined);
  assert.equal(journal.hasOpen(), false);
});

test('rechaza configuraciones no válidas', () => {
  assert.deepEqual(validateConfig({ ...DEFAULTS, extra: 1 }), DEFAULTS);
  for (const bad of [{ epics: [] }, { epics: ['a/b'] }, { epics: Array.from({ length: 31 }, (_, i) => `E${i}`) }, { riskPct: 6 },
    { riskPct: '1' }, { rr: NaN }, { resolution: 'toString' }, { strategy: 'x' }, { maxTrades: 0 }, { maxTrades: undefined },
    { openFrom: '24:00' }, { openTo: '' }, { openTo: ['08:00'] }, { timeZone: 'Marte/Base' }, { timeZone: undefined }]) {
    assert.throws(() => validateConfig({ ...DEFAULTS, ...bad }));
  }
});
