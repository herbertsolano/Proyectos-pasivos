// Interfaz. El bot vive en un «backend»: esta pestaña (local.js) o Cloudflare (remote.js).
import { describe } from './api.js';
import { ALLOWED_TYPES, DEFAULTS, validateConfig } from './engine.js';
import { LocalBackend } from './local.js';
import { createPerformance } from './performance.js';
import { RemoteBackend } from './remote.js';
import { backtest, closedCandles } from './strategy.js';
import { $, decimals, el, emptyRow, load, save, signClass } from './ui.js';

const CONFIG_KEY = 'capital-bot.config';
const REMOTE_KEY = 'capital-bot.remote'; // dirección del bot 24/7, sin contraseña
const STALE_MS = 5 * 60e3;

let backend = null;
let view = null; // último estado recibido del bot
let performance = null;
let performanceStale = 0; // consultas en las que hay que recargar el rendimiento
let config = withDefaults(load(CONFIG_KEY, {}));
let busy = false;
let pollFailed = false;
let latest = 0;
let wakeLock = null;

// Quien aún tenga los dos instrumentos iniciales recibe la lista nueva.
function withDefaults(saved) {
  const merged = { ...DEFAULTS, ...saved };
  if (merged.epics.join() === 'GOLD,US500') merged.epics = DEFAULTS.epics;
  return merged;
}

const money = (n) => `${decimals(n)} ${view.account.currency}`;

function notify(message = '') {
  $('notice').textContent = message;
}

// ---------- configuración ----------
function readForm() {
  if (!$('config').reportValidity()) return false;
  for (const input of $('config').querySelectorAll('[name]')) {
    config[input.name] = input.type === 'number' ? Number(input.value) : input.value;
  }
  try {
    config = validateConfig(config);
  } catch (e) {
    notify(e.message);
    return false;
  }
  save(CONFIG_KEY, config);
  notify();
  return true;
}

function renderConfig() {
  for (const input of $('config').querySelectorAll('[name]')) input.value = config[input.name];
  $('epics').replaceChildren(...config.epics.map((epic) => {
    const button = el('button', `${epic} ✕`);
    button.type = 'button';
    button.setAttribute('aria-label', `Quitar ${epic}`);
    button.onclick = () => {
      config.epics = config.epics.filter((x) => x !== epic);
      renderEpicsChange();
    };
    const li = el('li');
    li.append(button);
    return li;
  }));
}

// Cambia los instrumentos sin perder lo que se haya escrito en los demás campos.
function renderEpicsChange() {
  for (const input of $('config').querySelectorAll('[name]')) {
    config[input.name] = input.type === 'number' ? Number(input.value) : input.value;
  }
  save(CONFIG_KEY, config);
  renderConfig();
}

// Quita los que Capital.com no ofrece en esta cuenta (depende del país).
async function removeUnavailable() {
  const existing = await backend.api.existing(config.epics).catch(() => []);
  const missing = config.epics.filter((epic) => !existing.includes(epic));
  if (!existing.length || !missing.length) return;
  config.epics = config.epics.filter((epic) => existing.includes(epic));
  renderEpicsChange();
  notify(`No disponibles en tu cuenta, quitados de la lista: ${missing.join(', ')}.`);
}

async function addDefaults() {
  config.epics = [...new Set([...config.epics, ...DEFAULTS.epics])];
  renderEpicsChange();
  await removeUnavailable();
}

async function search() {
  const term = $('search').value.trim();
  if (!term) return;
  try {
    const found = (await backend.api.search(term)).filter((m) => ALLOWED_TYPES.includes(m.instrumentType)).slice(0, 12);
    notify(found.length ? '' : 'Sin resultados (las acciones no están admitidas).');
    $('results').replaceChildren(...found.map((m) => {
      const button = el('button', `+ ${m.instrumentName} (${m.epic})`);
      button.type = 'button';
      button.onclick = () => {
        if (!config.epics.includes(m.epic)) config.epics = [...config.epics, m.epic];
        $('results').replaceChildren();
        $('search').value = '';
        renderEpicsChange();
      };
      const li = el('li');
      li.append(button);
      return li;
    }));
  } catch (e) {
    notify(`Búsqueda: ${describe(e)}`);
  }
}

// ---------- estado del bot ----------
function show(next) {
  const ids = (v) => v?.positions.map((x) => x.position.dealId).sort().join();
  // Dos recargas: el movimiento puede tardar unos segundos en aparecer en el historial.
  if (view && ids(view) !== ids(next)) performanceStale = 2;
  view = next;
  const { balance, available, profitLoss } = view.account.balance;
  $('s-equity').textContent = money(balance);
  $('s-available').textContent = money(available);
  $('s-pl').textContent = money(profitLoss);
  $('s-pl').className = signClass(profitLoss);
  $('s-day').textContent = `${decimals(view.day)} %`;
  $('s-day').className = signClass(view.day);

  const { running, lastTick } = view;
  if (running && view.config) config = { ...view.config };
  if (running !== $('config-fields').disabled || running) renderConfig();
  $('config-fields').disabled = running;
  $('toggle').textContent = running ? 'Detener bot' : 'Iniciar bot';
  $('toggle').classList.toggle('stop', running);
  const stale = running && lastTick && backend.api.now() - lastTick > STALE_MS;
  const time = lastTick ? ` · ${new Date(lastTick).toLocaleTimeString('es')}` : '';
  $('bot-badge').textContent = !running ? 'Detenido' : stale ? `Sin actividad${time}` : `Activo${time}`;
  $('bot-badge').className = `badge ${stale ? 'live' : running ? 'on' : ''}`;

  $('positions').replaceChildren(...(view.positions.length ? view.positions.map(positionRow) : [emptyRow('Ninguna')]));
  $('log').replaceChildren(...view.log.map(({ at, message, className }) => {
    const li = el('li', undefined, className);
    li.append(el('time', new Date(at).toLocaleString('es')), message);
    return li;
  }));
}

function positionRow({ position: p, market: m }) {
  const row = el('tr');
  const close = el('button', 'Cerrar');
  close.onclick = () => {
    if (confirm(`¿Cerrar ${m.instrumentName} (${p.size})?`)) act(() => backend.close(p.dealId));
  };
  const last = el('td');
  last.append(close);
  row.append(
    el('td', m.instrumentName), el('td', p.direction === 'BUY' ? 'Compra' : 'Venta'),
    el('td', p.size), el('td', p.level), el('td', p.stopLevel ?? '—'), el('td', p.profitLevel ?? '—'),
    el('td', decimals(Number(p.upl ?? 0)), signClass(p.upl)), last);
  return row;
}

// Si se cruzan dos peticiones, solo se muestra la última: una respuesta vieja no pisa a otra nueva.
async function update(fn) {
  const id = ++latest;
  const next = await fn();
  if (id !== latest) return;
  show(next);
  keepAwake();
}

async function act(fn) {
  notify();
  try { await update(fn); } catch (e) { notify(describe(e)); }
}

async function poll() {
  if (busy) return;
  busy = true;
  try {
    await update(() => backend.poll());
    if (pollFailed) notify();
    pollFailed = false;
  } catch (e) {
    notify(describe(e));
    pollFailed = true;
  }
  if (performanceStale > 0) {
    performanceStale--;
    await performance.reload();
  }
  busy = false;
}

function toggle() {
  if (view.running) return act(() => backend.stop());
  if (!readForm()) return;
  if (backend.api.env === 'live' && !confirm(
    `Vas a operar con DINERO REAL.\nRiesgo por operación: ${config.riskPct} %. Pérdida máxima diaria: ${config.dailyLossPct} %.\n¿Iniciar el bot?`)) return;
  return act(() => backend.start(config));
}

async function keepAwake() {
  if (!view?.running || backend.remote) {
    wakeLock?.release().catch(() => {});
    wakeLock = null;
  } else if (document.visibilityState === 'visible' && (!wakeLock || wakeLock.released)) {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* opcional */ }
  }
}

async function runBacktest() {
  if (!view.running && !readForm()) return;
  $('backtest').disabled = true;
  $('bt').hidden = false;
  $('bt-rows').replaceChildren();
  for (const epic of config.epics) {
    const row = el('tr');
    row.append(el('td', epic));
    $('bt-rows').append(row);
    try {
      const candles = closedCandles(await backend.api.prices(epic, config.resolution, 1000), config.resolution, backend.api.now());
      const r = backtest(candles, config);
      if (!candles.length) throw new Error('sin datos');
      row.append(
        el('td', r.trades), el('td', r.trades ? `${decimals(r.winRate, 0)} %` : '—'),
        el('td', `${decimals(r.total, 1)} R`, signClass(r.total)), el('td', `${decimals(r.drawdown, 1)} R`),
        el('td', r.profitFactor === null ? '—' : decimals(r.profitFactor)),
        el('td', new Date(candles[0].t).toLocaleDateString('es')));
    } catch (e) {
      const cell = el('td', describe(e), 'down');
      cell.colSpan = 6;
      row.append(cell);
    }
  }
  $('backtest').disabled = false;
}

// ---------- eventos ----------
function showMode() {
  const remote = $('login-form').elements.mode.value === 'remote';
  $('capital-fields').hidden = $('capital-fields').disabled = remote;
  $('remote-fields').hidden = $('remote-fields').disabled = !remote;
  $('login-hint').textContent = remote
    ? 'El bot funciona en tu cuenta de Cloudflare aunque cierres esta página. Las claves de Capital.com están allí, no aquí.'
    : 'Las claves solo se envían a Capital.com y no se guardan. El bot opera mientras esta pestaña esté abierta.';
}

$('login-form').elements.mode.onchange = showMode;
if (load(REMOTE_KEY, null)) {
  $('login-form').elements.mode.value = 'remote';
  $('login-form').elements.botUrl.value = load(REMOTE_KEY, '');
}
showMode();

$('login-form').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  const button = form.querySelector('button');
  const data = Object.fromEntries(new FormData(form));
  $('login-error').textContent = '';
  button.disabled = true;
  try {
    backend = await (data.mode === 'remote'
      ? RemoteBackend.connect({ env: data.env, url: data.botUrl, password: data.botPassword })
      : LocalBackend.connect(data));
    const first = await backend.connected();
    if (first.config) config = first.running ? { ...first.config } : withDefaults(first.config);
    if (backend.remote) save(REMOTE_KEY, backend.address);
    show(first);
    form.reset();
    $('login').hidden = true;
    $('panel').hidden = false;
    $('bot-badge').hidden = false;
    $('env-badge').hidden = false;
    const live = backend.api.env === 'live';
    $('env-badge').textContent = `${live ? 'Real' : 'Demo'} · ${view.account.accountName}${backend.remote ? ' · 24/7' : ''}`;
    $('env-badge').classList.toggle('live', live);
    $('mode-hint').textContent = backend.remote
      ? 'El bot sigue funcionando en Cloudflare aunque cierres esta página.'
      : 'El bot opera mientras esta pestaña esté abierta y el equipo encendido. El stop y el objetivo quedan en Capital.com aunque la cierres.';
    renderConfig();
    if (!view.running) await removeUnavailable();
    performance = createPerformance({ backend, describe });
    performance.reload();
    const ticker = new Worker(new URL('./ticker.js', import.meta.url));
    ticker.onmessage = poll;
    ticker.postMessage(backend.pollMs);
  } catch (e) {
    backend = null;
    $('login-error').textContent = describe(e);
  } finally {
    button.disabled = false;
  }
};
$('toggle').onclick = async () => {
  $('toggle').disabled = true;
  await toggle();
  $('toggle').disabled = false;
};
$('backtest').onclick = runBacktest;
$('search-btn').onclick = search;
$('defaults').onclick = addDefaults;
$('search').onkeydown = (event) => {
  if (event.key === 'Enter') { event.preventDefault(); search(); }
};
$('config').onsubmit = (event) => event.preventDefault();
document.addEventListener('visibilitychange', keepAwake);
window.addEventListener('beforeunload', (event) => {
  if (view?.running && !backend.remote) event.preventDefault();
});
