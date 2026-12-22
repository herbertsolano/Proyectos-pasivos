import { CapitalApi } from './api.js';
import { createPerformance } from './performance.js';
import { RESOLUTIONS, backtest, closedCandles, planOrder, signals } from './strategy.js';
import { $, decimals, el, emptyRow, load, save, signClass } from './ui.js';

const CONFIG_KEY = 'capital-bot.config';
const MAX_LOG = 300;
const ALLOWED_TYPES = ['CURRENCIES', 'INDICES', 'COMMODITIES', 'CRYPTOCURRENCIES'];
const DEFAULTS = {
  epics: ['GOLD', 'US500'], strategy: 'ema', resolution: 'HOUR',
  riskPct: 1, dailyLossPct: 3, maxPositions: 2, atrMult: 2, rr: 2,
};
const ERRORS = {
  'error.invalid.api.key': 'API key no válida o inactiva.',
  'error.invalid.details': 'Correo o contraseña de la API key incorrectos.',
  'error.too-many.requests': 'Capital.com pide ir más despacio; se reintentará.',
  'error.not-found.epic': 'Instrumento no encontrado.',
  'sin-conexion': 'Sin conexión con Capital.com.',
  'cuenta-cambiada': 'La cuenta activa en Capital.com ha cambiado.',
};

let api = null;
let performance = null;
let performanceStale = 0; // ciclos en los que hay que recargar el rendimiento
let account = null;
let positions = [];
let config = loadConfig();
let running = false;
let releaseLock = null;
let wakeLock = null;
let progress = new Map(); // epic → { slot, tries, seen }
let loginFailures = 0;
let retryAt = 0;
let ticking = false;
let dayBlocked = null;
let lastLog = '';

// ---------- utilidades ----------
const describe = (e) => ERRORS[e.code] ?? e.message;
const money = (n) => `${decimals(n)} ${account?.currency ?? ''}`;
const logKey = () => `capital-bot.log.${api.accountId}`;

function log(message, className) {
  if (message === lastLog) return;
  lastLog = message;
  const entry = { at: Date.now(), message, className };
  save(logKey(), [entry, ...load(logKey(), [])].slice(0, MAX_LOG));
  $('log').prepend(logItem(entry));
  while ($('log').children.length > MAX_LOG) $('log').lastChild.remove();
}

function logItem({ at, message, className }) {
  const li = el('li', undefined, className);
  li.append(el('time', new Date(at).toLocaleString('es')), message);
  return li;
}

// Una sola tarea a la vez: el ciclo del bot y los botones nunca se pisan.
let chain = Promise.resolve();
function exclusive(fn) {
  const run = chain.then(fn);
  chain = run.catch(() => {});
  return run;
}

// ---------- configuración ----------
function loadConfig() {
  const merged = { ...DEFAULTS, ...load(CONFIG_KEY, {}) };
  return Array.isArray(merged.epics) && merged.resolution in RESOLUTIONS ? merged : { ...DEFAULTS };
}

function saveConfig() {
  save(CONFIG_KEY, config);
}

function readForm() {
  if (!$('config').reportValidity()) return false;
  for (const input of $('config').querySelectorAll('[name]')) {
    config[input.name] = input.type === 'number' ? Number(input.value) : input.value;
  }
  saveConfig();
  if (config.epics.length) return true;
  log('Añade al menos un instrumento.', 'down');
  return false;
}

function renderConfig() {
  for (const input of $('config').querySelectorAll('[name]')) input.value = config[input.name];
  $('epics').replaceChildren(...config.epics.map((epic) => {
    const button = el('button', `${epic} ✕`);
    button.type = 'button';
    button.setAttribute('aria-label', `Quitar ${epic}`);
    button.onclick = () => {
      config.epics = config.epics.filter((x) => x !== epic);
      saveConfig();
      renderConfig();
    };
    const li = el('li');
    li.append(button);
    return li;
  }));
}

async function search() {
  const term = $('search').value.trim();
  if (!term) return;
  try {
    const found = (await api.search(term)).filter((m) => ALLOWED_TYPES.includes(m.instrumentType)).slice(0, 12);
    $('results').replaceChildren(...(found.length ? found : [null]).map((m) => {
      const li = el('li');
      if (!m) {
        li.textContent = 'Sin resultados (las acciones no están admitidas).';
        return li;
      }
      const button = el('button', `+ ${m.instrumentName} (${m.epic})`);
      button.type = 'button';
      button.onclick = () => {
        if (!config.epics.includes(m.epic)) config.epics.push(m.epic);
        saveConfig();
        $('results').replaceChildren();
        $('search').value = '';
        renderConfig();
      };
      li.append(button);
      return li;
    }));
  } catch (e) {
    log(`Búsqueda: ${describe(e)}`, 'down');
  }
}

// ---------- cuenta ----------
async function refresh() {
  account = await api.account();
  const ids = (list) => list.map((x) => x.position.dealId).sort().join();
  const before = ids(positions);
  positions = await api.positions();
  // Dos recargas: el movimiento puede tardar unos segundos en aparecer en el historial.
  if (ids(positions) !== before) performanceStale = 2;
  const { balance, available, profitLoss } = account.balance;
  const day = dayChange();
  $('s-equity').textContent = money(balance);
  $('s-available').textContent = money(available);
  $('s-pl').textContent = money(profitLoss);
  $('s-pl').className = signClass(profitLoss);
  $('s-day').textContent = `${day.toFixed(2)} %`;
  $('s-day').className = signClass(day);
  renderPositions();
}

// Cambio del saldo (incluido el P/L abierto) desde la primera lectura del día.
function dayChange() {
  const key = `capital-bot.day.${account.accountId}`;
  const date = new Date(api.now()).toISOString().slice(0, 10);
  let start = load(key, null);
  if (start?.date !== date || !(start.equity > 0)) {
    start = { date, equity: account.balance.balance };
    save(key, start);
  }
  return start.equity > 0 ? (account.balance.balance / start.equity - 1) * 100 : 0;
}

function renderPositions() {
  if (!positions.length) {
    $('positions').replaceChildren(emptyRow('Ninguna'));
    return;
  }
  $('positions').replaceChildren(...positions.map(({ position: p, market: m }) => {
    const row = el('tr');
    const close = el('button', 'Cerrar');
    close.onclick = () => closePosition(p, m);
    const last = el('td');
    last.append(close);
    row.append(
      el('td', m.instrumentName), el('td', p.direction === 'BUY' ? 'Compra' : 'Venta'),
      el('td', p.size), el('td', p.level), el('td', p.stopLevel ?? '—'), el('td', p.profitLevel ?? '—'),
      el('td', Number(p.upl ?? 0).toFixed(2), signClass(p.upl)), last);
    return row;
  }));
}

// DELETE /positions está bloqueado por CORS. Con la cobertura desactivada,
// una orden opuesta del mismo tamaño cierra la posición.
async function closePosition(p, m) {
  if (!confirm(`¿Cerrar ${m.instrumentName} (${p.size})?`)) return;
  await exclusive(async () => {
    try {
      if ((await api.preferences()).hedgingMode) {
        log('Tu cuenta tiene activado el modo de cobertura: cierra la posición desde Capital.com.', 'down');
        return;
      }
      const same = (await api.positions()).filter((x) => x.market.epic === m.epic);
      if (same.length !== 1 || same[0].position.dealId !== p.dealId) {
        log(`${m.epic}: la posición ha cambiado o hay varias; ciérrala desde Capital.com.`, 'down');
        await refresh();
        return;
      }
      const result = await api.order({
        epic: m.epic, direction: p.direction === 'BUY' ? 'SELL' : 'BUY', size: same[0].position.size,
      });
      await refresh();
      if (positions.some((x) => x.market.epic === m.epic)) {
        log(`${m.epic}: el cierre no se ha completado (${result.reason ?? result.dealStatus}). Revísalo ya en Capital.com.`, 'down');
      } else {
        log(`${m.epic}: posición cerrada.`);
      }
    } catch (e) {
      log(`Cierre de ${m.epic}: ${describe(e)} Compruébalo en Capital.com.`, 'down');
    }
  });
}

// ---------- operativa ----------
const fxCache = new Map();

// Valor de 1 unidad de `from` en `to`, con el tipo de cambio de Capital.com.
async function fxRate(from, to) {
  if (from === to) return 1;
  const key = from + to;
  const cached = fxCache.get(key);
  if (cached && Date.now() - cached.at < 3600e3) return cached.rate;
  for (const [epic, invert] of [[from + to, false], [to + from, true]]) {
    try {
      const { bid, offer } = (await api.market(epic)).snapshot;
      const mid = (bid + offer) / 2;
      if (!(mid > 0)) continue;
      const rate = invert ? 1 / mid : mid;
      fxCache.set(key, { rate, at: Date.now() });
      return rate;
    } catch (e) {
      if (e.status !== 404 && e.status !== 400) throw e;
    }
  }
  throw new Error(`sin tipo de cambio ${from}/${to}`);
}

async function openTrade(epic, { side, stopDist }) {
  const label = side === 'BUY' ? 'compra' : 'venta';
  const skip = (why) => log(`${epic}: señal de ${label} no ejecutada: ${why}.`);

  await refresh();
  if (dayChange() <= -config.dailyLossPct) return skip('límite de pérdida diaria alcanzado');
  if (positions.some((x) => x.market.epic === epic)) return skip('ya hay una posición abierta');
  if (positions.length >= config.maxPositions) return skip('máximo de posiciones alcanzado');

  const market = await api.market(epic);
  const { instrument, snapshot } = market;
  if (snapshot.marketStatus !== 'TRADEABLE') return skip('mercado cerrado');
  if (!ALLOWED_TYPES.includes(instrument.type)) return skip('tipo de instrumento no admitido');

  // En divisas el resultado se mide en la segunda moneda del par.
  const pair = instrument.type === 'CURRENCIES' && /^[A-Z]{6}$/.test(epic);
  const fx = await fxRate(pair ? epic.slice(3) : instrument.currency, account.currency);
  const { leverages } = await api.preferences();
  const plan = planOrder({
    side, stopDist, rr: config.rr, riskPct: config.riskPct,
    equity: account.balance.balance, available: account.balance.available,
    market, leverage: leverages?.[instrument.type]?.current, fx,
  });
  if (plan.error) return skip(plan.error);
  if (!running) return skip('bot detenido');

  const result = await api.order({
    epic, direction: side, size: plan.size, stopLevel: plan.stopLevel, profitLevel: plan.profitLevel,
  });
  if (result.dealStatus === 'ACCEPTED') {
    log(`${epic}: ${label} de ${plan.size} a ${result.level ?? plan.entry}. Stop ${plan.stopLevel}, objetivo ${plan.profitLevel}, riesgo ${money(plan.risk)}.`, 'up');
  } else if (result.dealStatus === 'UNCONFIRMED') {
    log(`${epic}: ${label} enviada sin confirmación. Compruébala en Capital.com.`, 'down');
  } else {
    log(`${epic}: ${label} rechazada (${result.reason ?? result.dealStatus}).`, 'down');
  }
  await refresh().catch(() => {}); // la orden ya está enviada: se anota aunque falle la lectura
  const opened = positions.find((x) => x.market.epic === epic);
  const dealId = opened?.position.dealId ?? result.affectedDeals?.find((d) => d.status === 'OPENED')?.dealId;
  if (dealId) {
    performance.recordOpen({
      dealId, epic, name: instrument.name, side, strategy: config.strategy, openedAt: api.now(),
      size: opened?.position.size ?? plan.size, entry: opened?.position.level ?? result.level ?? plan.entry,
      stop: plan.stopLevel, target: plan.profitLevel, risk: plan.risk,
    });
  }
  if (opened && opened.position.stopLevel == null) {
    log(`${epic}: Capital.com no muestra stop en esta posición. Compruébalo allí.`, 'down');
  }
}

async function checkEpic(epic) {
  const ms = RESOLUTIONS[config.resolution];
  const state = progress.get(epic);
  // Se consulta 5 s después de cada posible cierre de vela y se reintenta si aún no ha llegado.
  const slot = Math.floor((api.now() - 5000) / Math.min(ms, 3600e3));
  if (state.slot !== slot) Object.assign(state, { slot, tries: 5 });
  if (state.tries <= 0) return;
  state.tries--;

  const candles = closedCandles(await api.prices(epic, config.resolution, 500), config.resolution, api.now());
  const last = candles.at(-1);
  if (!last) return;
  if (state.seen === null) { // al arrancar no se opera sobre una vela ya pasada
    Object.assign(state, { seen: last.t, tries: 0 });
    return;
  }
  if (last.t <= state.seen) return;
  Object.assign(state, { seen: last.t, tries: 0 });
  if (api.now() - (last.t + ms) > ms / 2) return; // señal vieja (equipo suspendido o mercado cerrado)

  const signal = signals(candles, config).at(-1);
  if (signal.side) await openTrade(epic, signal);
}

async function tick() {
  if (!api || Date.now() < retryAt) return;
  try {
    await refresh();
    loginFailures = 0;
    if (running) await trade();
    if (performanceStale > 0) {
      performanceStale--;
      await performance.reload();
    }
  } catch (e) {
    log(describe(e), 'down');
    if (e.status !== 401) return;
    retryAt = Date.now() + 120e3; // no agotar el límite de inicios de sesión
    if (++loginFailures >= 3 && running) {
      stop();
      log('Bot detenido: no se puede iniciar sesión.', 'down');
    }
  }
}

async function trade() {
  const blocked = dayChange() <= -config.dailyLossPct;
  if (blocked && dayBlocked !== true) log(`Pérdida diaria del ${config.dailyLossPct} % alcanzada: no se abren más operaciones hoy (UTC).`, 'down');
  dayBlocked = blocked;
  for (const epic of config.epics) {
    if (!running) return;
    try {
      await checkEpic(epic);
    } catch (e) {
      if (e.status === 401) throw e;
      log(`${epic}: ${describe(e)}`, 'down');
    }
  }
  $('bot-badge').textContent = `Activo · ${new Date().toLocaleTimeString('es')}`;
}

// ---------- arranque y parada ----------
async function start() {
  if (!readForm()) return;
  if (api.env === 'live' && !confirm(
    `Vas a operar con DINERO REAL.\nRiesgo por operación: ${config.riskPct} %. Pérdida máxima diaria: ${config.dailyLossPct} %.\n¿Iniciar el bot?`)) return;
  // Impide que dos pestañas dupliquen órdenes en la misma cuenta.
  const locked = await new Promise((resolve) => {
    navigator.locks.request(`capital-bot.${api.accountId}`, { ifAvailable: true }, (lock) => {
      if (!lock) return resolve(false);
      return new Promise((release) => { releaseLock = release; resolve(true); });
    });
  });
  if (!locked) return log('El bot ya está activo en otra pestaña.', 'down');
  running = true;
  dayBlocked = null;
  progress = new Map(config.epics.map((epic) => [epic, { slot: null, tries: 0, seen: null }]));
  renderRunning();
  keepAwake();
  log(`Bot iniciado: ${config.epics.join(', ')}. Espera al cierre de la próxima vela.`);
  exclusive(tick);
}

function stop() {
  running = false;
  releaseLock?.();
  releaseLock = null;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  renderRunning();
}

function renderRunning() {
  $('config-fields').disabled = running;
  $('toggle').textContent = running ? 'Detener bot' : 'Iniciar bot';
  $('toggle').classList.toggle('stop', running);
  $('bot-badge').textContent = running ? 'Activo' : 'Detenido';
  $('bot-badge').classList.toggle('on', running);
}

async function keepAwake() {
  if (!running || document.visibilityState !== 'visible') return;
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* opcional */ }
}

async function runBacktest() {
  if (!readForm()) return;
  $('backtest').disabled = true;
  $('bt').hidden = false;
  $('bt-rows').replaceChildren();
  for (const epic of config.epics) {
    const row = el('tr');
    row.append(el('td', epic));
    $('bt-rows').append(row);
    try {
      const candles = closedCandles(await api.prices(epic, config.resolution, 1000), config.resolution, api.now());
      const r = backtest(candles, config);
      if (!candles.length) throw new Error('sin datos');
      row.append(
        el('td', r.trades), el('td', r.trades ? `${r.winRate.toFixed(0)} %` : '—'),
        el('td', `${r.total.toFixed(1)} R`, signClass(r.total)), el('td', `${r.drawdown.toFixed(1)} R`),
        el('td', r.profitFactor?.toFixed(2) ?? '—'), el('td', new Date(candles[0].t).toLocaleDateString('es')));
    } catch (e) {
      const cell = el('td', describe(e), 'down');
      cell.colSpan = 6;
      row.append(cell);
    }
  }
  $('backtest').disabled = false;
}

// ---------- eventos ----------
$('login-form').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  const button = form.querySelector('button');
  const data = Object.fromEntries(new FormData(form));
  $('login-error').textContent = '';
  button.disabled = true;
  try {
    const client = new CapitalApi({
      env: data.env, apiKey: data.apiKey.trim(), identifier: data.identifier.trim(), password: data.password,
    });
    await client.syncClock();
    const session = await client.login();
    if (session.accountType !== 'CFD') throw new Error(`Tipo de cuenta no admitido: ${session.accountType}.`);
    api = client;
    await refresh();
    form.reset();
    $('login').hidden = true;
    $('panel').hidden = false;
    $('bot-badge').hidden = false;
    $('env-badge').hidden = false;
    $('env-badge').textContent = `${api.env === 'live' ? 'Real' : 'Demo'} · ${account.accountName}`;
    $('env-badge').classList.toggle('live', api.env === 'live');
    renderConfig();
    $('log').replaceChildren(...load(logKey(), []).map(logItem));
    log('Conectado.');
    performance = createPerformance({ api, exclusive, describe });
    performanceStale = 0;
    exclusive(performance.reload);
    new Worker(new URL('./ticker.js', import.meta.url)).onmessage = () => {
      if (!ticking) { ticking = true; exclusive(tick).finally(() => { ticking = false; }); }
    };
  } catch (e) {
    api = null;
    $('login-error').textContent = describe(e);
  } finally {
    button.disabled = false;
  }
};
$('toggle').onclick = () => {
  if (!running) return start();
  stop();
  log('Bot detenido. Las posiciones abiertas conservan su stop y su objetivo.');
};
$('backtest').onclick = runBacktest;
$('search-btn').onclick = search;
$('search').onkeydown = (event) => {
  if (event.key === 'Enter') { event.preventDefault(); search(); }
};
$('config').onsubmit = (event) => event.preventDefault();
document.addEventListener('visibilitychange', keepAwake);
window.addEventListener('beforeunload', (event) => { if (running) event.preventDefault(); });
