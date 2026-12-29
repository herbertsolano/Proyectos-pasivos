// Interfaz. El bot vive en un «backend»: esta pestaña (local.js) o Cloudflare (remote.js).
import { describe } from './api.js';
import { DEFAULTS, validateConfig } from './engine.js';
import { LocalBackend } from './local.js';
import { createMarket } from './market.js';
import { createPerformance } from './performance.js';
import { RemoteBackend } from './remote.js';
import { createSetup } from './setup.js';
import { $, chosen, el, load, number, save, signed, tone } from './ui.js';

const CONFIG_KEY = 'capital-bot.config';
const REMOTE_KEY = 'capital-bot.remote'; // dirección del bot 24/7, sin contraseña
const STALE_MS = 5 * 60e3;
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone; // el horario del bot es el de este equipo
const VIEWS = ['mercado', 'rendimiento', 'estrategia'];

// Lo que comparten las vistas.
const app = {
  backend: null,
  view: null, // último estado recibido del bot
  config: withDefaults(load(CONFIG_KEY, {})),
  notify(message = '') { $('notice').textContent = message; },
  setConfig(changes) {
    app.config = { ...app.config, ...changes };
    save(CONFIG_KEY, app.config);
    render();
  },
  setEpics(epics) { app.setConfig({ epics: [...new Set(epics)] }); },
  async act(fn) {
    app.notify();
    try { await update(fn); } catch (e) { app.notify(describe(e)); }
  },
};
let market, performance, setup;
let latest = 0;
let polling = false;
let pollFailed = false;
let wakeLock = null;

// Quien aún tenga los dos instrumentos iniciales recibe la lista nueva.
function withDefaults(saved) {
  const merged = { ...DEFAULTS, ...saved, timeZone: ZONE };
  return merged.epics.join() === 'GOLD,US500' ? { ...merged, epics: DEFAULTS.epics } : merged;
}

// ---------- estado del bot ----------
// Si se cruzan dos peticiones, solo se muestra la última: una respuesta vieja no pisa a otra nueva.
async function update(fn) {
  const id = ++latest;
  const next = await fn();
  if (id !== latest) return;
  const ids = (v) => v.positions.map((x) => x.position.dealId).sort().join();
  if (ids(app.view) !== ids(next)) performance.invalidate();
  app.view = next;
  app.config = next.running && next.config ? { ...next.config } : { ...app.config, timeZone: ZONE };
  render();
  keepAwake();
}

function render() {
  const { running, lastTick, account, day, log, brake } = app.view;
  const { balance, available, profitLoss } = account.balance;
  $('metrics').replaceChildren(...[
    [`Saldo (${account.currency})`, number(balance)], ['Disponible', number(available)],
    ['P/L abierto', signed(profitLoss), tone(profitLoss)], ['Hoy', `${signed(day)} %`, tone(day)],
  ].map(([label, value, className]) => el('div', '', el('dt', '', label), el('dd', className, value))));

  const stale = running && lastTick && app.backend.api.now() - lastTick > STALE_MS;
  const time = lastTick ? `, revisado a las ${new Date(lastTick).toLocaleTimeString('es', { timeStyle: 'short' })}` : '';
  $('bot-badge').textContent = !running ? 'Bot detenido' : `${stale ? 'Sin actividad' : brake ? 'Bot en pausa' : 'Bot activo'}${time}`;
  $('bot-badge').className = !running ? '' : stale || brake ? 'stale' : 'on';
  $('bot-badge').title = running && brake ? `En pausa por ${brake}` : '';
  $('toggle').textContent = running ? 'Detener bot' : 'Iniciar bot';
  $('toggle').className = running ? 'stop' : 'primary';
  $('app').classList.toggle('running', running);

  $('log').replaceChildren(...log.map(({ at, message, className }) => el('li', className,
    el('time', '', new Date(at).toLocaleString('es', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })), message)));
  market?.render();
  setup?.render();
}

async function poll() {
  if (polling) return;
  polling = true;
  try {
    await update(() => app.backend.poll());
    if (pollFailed) app.notify();
    pollFailed = false;
  } catch (e) {
    app.notify(describe(e));
    pollFailed = true;
  }
  await performance.refresh();
  polling = false;
}

function toggle() {
  if (app.view.running) return app.act(() => app.backend.stop());
  if (!setup.valid()) return;
  let config;
  try { config = validateConfig(app.config); } catch (e) { return app.notify(e.message); }
  if (app.backend.api.env === 'live' && !confirm(
    `Vas a operar con DINERO REAL.\nRiesgo por operación: ${config.riskPct} %. Deja de abrir si pierde un ${config.dailyLossPct} % en el día o un ${config.weeklyLossPct} % en la semana. Hasta ${config.maxTrades} operaciones al día.\n¿Iniciar el bot?`)) return;
  return app.act(() => app.backend.start(config));
}

async function keepAwake() {
  if (!app.view?.running || app.backend.remote) {
    wakeLock?.release().catch(() => {});
    wakeLock = null;
  } else if (document.visibilityState === 'visible' && (!wakeLock || wakeLock.released)) {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* opcional */ }
  }
}

// ---------- vistas ----------
function showView() {
  const name = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : VIEWS[0];
  $('app').dataset.view = name;
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === `#${name}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  market?.refresh();
  performance?.refresh();
}

// ---------- conexión ----------
const form = $('login-form');

function showMode() {
  document.body.classList.toggle('live', chosen('env') === 'live');
  const remote = chosen('mode') === 'remote';
  $('capital-fields').hidden = $('capital-fields').disabled = remote;
  $('remote-fields').hidden = $('remote-fields').disabled = !remote;
  $('login-hint').textContent = remote
    ? 'El bot funciona en tu cuenta de Cloudflare aunque cierres esta página. Las claves de Capital.com están allí, no aquí.'
    : 'Las claves solo se envían a Capital.com y no se guardan. El bot opera mientras esta pestaña esté abierta.';
}

const address = load(REMOTE_KEY, '');
if (address) {
  form.elements.mode.value = 'remote';
  form.elements.botUrl.value = address;
}
form.onchange = showMode;
showMode();

form.onsubmit = async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  $('login-error').textContent = '';
  $('connect').disabled = true;
  try {
    const backend = app.backend = await (data.mode === 'remote'
      ? RemoteBackend.connect({ env: data.env, url: data.botUrl, password: data.botPassword })
      : LocalBackend.connect(data));
    app.view = await backend.connected();
    if (app.view.config) app.config = app.view.running ? { ...app.view.config } : withDefaults(app.view.config);
    if (backend.remote) save(REMOTE_KEY, backend.address);
    form.reset();
    $('login').hidden = true;
    $('app').hidden = false;
    const live = backend.api.env === 'live';
    $('env-badge').textContent = `${live ? 'Dinero real' : 'Demo'}${backend.remote ? ' 24/7' : ''}`;
    $('env-badge').title = `Cuenta ${app.view.account.accountName}, en ${app.view.account.currency}`;
    market = createMarket(app);
    setup = createSetup(app);
    performance = createPerformance(app);
    render();
    showView();
    const ticker = new Worker(new URL('./ticker.js', import.meta.url));
    ticker.onmessage = poll;
    ticker.postMessage(backend.pollMs);
  } catch (e) {
    app.backend = null;
    $('login-error').textContent = describe(e);
  }
  $('connect').disabled = false;
};

$('toggle').onclick = async () => {
  $('toggle').disabled = true;
  await toggle();
  $('toggle').disabled = false;
};
$('leave').onclick = () => location.reload();
window.addEventListener('hashchange', showView);
document.addEventListener('visibilitychange', () => {
  keepAwake();
  market?.refresh();
});
window.addEventListener('beforeunload', (event) => {
  if (app.view?.running && !app.backend.remote) event.preventDefault();
});
