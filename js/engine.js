// Motor del bot, sin DOM. Lo usan igual el navegador y el Worker de Cloudflare.
import { describe } from './api.js';
import { RESOLUTIONS, closedCandles, inSchedule, planOrder, signals } from './strategy.js';

const ALLOWED_TYPES = ['CURRENCIES', 'INDICES', 'COMMODITIES', 'CRYPTOCURRENCIES'];
export const MAX_EPICS = 30;
export const DEFAULTS = {
  epics: [
    'US500', 'US100', 'US30', 'DE40', 'UK100', 'FR40', 'J225', 'HK50', // índices
    'GOLD', 'SILVER', 'OIL_CRUDE', 'NATURALGAS', // materias primas
    'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', // divisas
    'BTCUSD', 'ETHUSD', 'XRPUSD', // criptomonedas
  ],
  strategy: 'ema', resolution: 'HOUR',
  riskPct: 1, maxPositions: 2, dailyLossPct: 3, weeklyLossPct: 6, maxTrades: 5,
  maxLosses: 5, // con objetivo 2 y un 35 % de aciertos, una racha así llega cada unas 22 operaciones
  atrMult: 2, rr: 2,
  openFrom: '00:00', openTo: '00:00', timeZone: 'UTC', // horas iguales: todo el día
};
export const LIMITS = {
  riskPct: [0.1, 5], maxPositions: [1, 10], dailyLossPct: [0.5, 20], weeklyLossPct: [1, 40],
  maxTrades: [1, 50], maxLosses: [2, 20], atrMult: [1, 5], rr: [0.5, 5],
};
const MAX_LOG = 300;
const MAX_LOGIN_FAILURES = 12;
const RETRY_MS = 30e3;
const DAY = 86400e3;
const amount = (n) => n.toFixed(2);

// Devuelve solo los campos conocidos y dentro de sus límites, o lanza un error.
export function validateConfig(input) {
  const config = {};
  const epics = [...new Set(Array.isArray(input?.epics) ? input.epics : [])];
  if (!epics.length || epics.length > MAX_EPICS) throw new Error(`Elige entre 1 y ${MAX_EPICS} instrumentos.`);
  if (!epics.every((e) => typeof e === 'string' && /^[\w.\-]{1,60}$/.test(e))) throw new Error('Instrumento no válido.');
  config.epics = epics;
  if (!Object.hasOwn(RESOLUTIONS, input.resolution)) throw new Error('Duración de vela no válida.');
  if (!['ema', 'rsi'].includes(input.strategy)) throw new Error('Estrategia no válida.');
  config.resolution = input.resolution;
  config.strategy = input.strategy;
  for (const [key, [min, max]] of Object.entries(LIMITS)) {
    const value = input[key];
    if (typeof value !== 'number' || !(value >= min && value <= max)) throw new Error(`Valor fuera de rango: ${key}.`);
    config[key] = value;
  }
  for (const key of ['openFrom', 'openTo']) {
    if (typeof input[key] !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input[key])) throw new Error('Horario no válido.');
    config[key] = input[key];
  }
  try {
    config.timeZone = new Intl.DateTimeFormat('es', { timeZone: String(input.timeZone) }).resolvedOptions().timeZone;
  } catch {
    throw new Error('Zona horaria no válida.');
  }
  return config;
}

export class Engine {
  #chain = Promise.resolve();
  #fx = new Map();

  // store: { get(clave, porDefecto), set(clave, valor) } síncrono.
  constructor({ api, store, journal, checksPerTick = Infinity }) {
    Object.assign(this, { api, store, journal, checksPerTick, account: null, positions: [] });
  }

  get running() { return this.store.get('running', false); }

  // Un bot iniciado antes de existir un ajuste usa su valor por defecto.
  get config() {
    const config = this.store.get('config', null);
    return config && { ...DEFAULTS, ...config };
  }

  // Una sola tarea a la vez: el ciclo y las acciones del usuario nunca se pisan.
  exclusive(fn) {
    const run = this.#chain.then(fn);
    this.#chain = run.catch(() => {});
    return run;
  }

  log(message, className) {
    const entries = this.store.get('log', []);
    if (entries[0]?.message === message) return;
    this.store.set('log', [{ at: this.api.now(), message, className }, ...entries].slice(0, MAX_LOG));
  }

  start(config) {
    const valid = validateConfig(config);
    this.store.set('config', valid);
    this.store.set('progress', {});
    this.store.set('brake', null);
    this.store.set('login', null);
    this.store.set('running', true);
    this.log(`Bot iniciado: ${valid.epics.join(', ')}. Espera al cierre de la próxima vela.`);
  }

  stop(reason = 'Bot detenido. Las posiciones abiertas conservan su stop y su objetivo.') {
    if (!this.running) return;
    this.store.set('running', false);
    this.log(reason);
  }

  async refresh() {
    this.account = await this.api.account();
    this.positions = await this.api.positions();
    this.dayChange(); // fija el saldo de partida del día
  }

  // Día y semana UTC en curso: saldo de su primera lectura y operaciones abiertas hoy por el bot.
  #today() {
    const now = this.api.now();
    const iso = (t) => new Date(t).toISOString().slice(0, 10);
    const date = iso(now);
    const week = iso(now - ((new Date(now).getUTCDay() + 6) % 7) * DAY); // su lunes
    let day = this.store.get('day', null);
    if (day?.date !== date || day.week !== week || !(day.equity > 0)) {
      const today = day?.date === date && day.equity > 0 ? day : { date, equity: this.account.balance.balance, trades: 0 };
      day = { ...today, week, weekEquity: day?.week === week && day.weekEquity > 0 ? day.weekEquity : today.equity };
      this.store.set('day', day);
    }
    return { trades: 0, ...day };
  }

  #countTrade(n) {
    const day = this.#today();
    this.store.set('day', { ...day, trades: Math.max(0, day.trades + n) });
  }

  // Cambio del saldo, incluido el P/L abierto.
  #changeSince(equity) { return equity > 0 ? (this.account.balance.balance / equity - 1) * 100 : 0; }

  dayChange() { return this.#changeSince(this.#today().equity); }

  // Por qué el bot no puede abrir ahora y hasta cuándo, o null.
  #brake() {
    if (!this.config) return null;
    const { dailyLossPct, weeklyLossPct, maxLosses, timeZone } = this.config;
    if (this.#changeSince(this.#today().weekEquity) <= -weeklyLossPct) return `pérdida semanal del ${weeklyLossPct} %, hasta el lunes (UTC)`;
    if (this.dayChange() <= -dailyLossPct) return `pérdida diaria del ${dailyLossPct} %, hasta mañana (UTC)`;
    const until = this.journal.pausedUntil(maxLosses);
    if (this.api.now() >= until) return null;
    return `${maxLosses} pérdidas seguidas, hasta el ${new Date(until).toLocaleString('es', {
      timeZone, day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit',
    })}`;
  }

  // Devuelve true si quedan instrumentos por revisar.
  async tick() {
    const login = this.store.get('login', null);
    if (login && this.api.now() < login.retryAt) return;
    try {
      await this.refresh();
      if (login) this.store.set('login', null);
      // Antes de operar se anotan los cierres: el freno por racha los necesita. Si falla, se sigue y se avisa.
      const failed = await this.journal.resolve(this.positions).catch((e) => {
        if (e.status === 401) throw e;
        return e;
      });
      const pending = this.running && await this.#trade();
      if (failed) throw failed;
      this.store.set('lastTick', this.api.now());
      return pending;
    } catch (e) {
      if (e.code === 'cuenta-cambiada') return this.stop(`Bot detenido: ${describe(e)}`);
      this.log(describe(e), 'down');
      if (e.status !== 401) return;
      // Espera creciente para no agotar el límite de inicios de sesión.
      const failures = (login?.failures ?? 0) + 1;
      this.store.set('login', { failures, retryAt: this.api.now() + Math.min(2 ** failures, 30) * 60e3 });
      if (failures >= MAX_LOGIN_FAILURES) this.stop('Bot detenido: no se puede iniciar sesión.');
    }
  }

  async #trade() {
    const { epics } = this.config;
    const brake = this.#brake();
    if (brake !== this.store.get('brake', null)) {
      if (brake) this.log(`En pausa por ${brake}. Lo ya abierto sigue con su stop y su objetivo.`, 'down');
      this.store.set('brake', brake);
    }

    // Con pocas revisiones por ciclo se rota el orden, para que ningún instrumento espere siempre.
    const first = this.checksPerTick < epics.length ? this.store.get('next', 0) % epics.length : 0;
    let checks = 0;
    for (let i = 0; i < epics.length && checks < this.checksPerTick; i++) {
      if (!this.running) return false;
      const index = (first + i) % epics.length;
      if (!this.#isDue(epics[index])) continue;
      checks++;
      if (this.checksPerTick < epics.length) this.store.set('next', index + 1);
      try {
        await this.#check(epics[index]);
      } catch (e) {
        if (e.status === 401) throw e;
        this.log(`${epics[index]}: ${describe(e)}`, 'down');
      }
    }
    return this.running && epics.some((epic) => this.#isDue(epic));
  }

  #progress(epic, changes) {
    const all = this.store.get('progress', {});
    const state = { slot: null, tries: 0, retryAt: 0, seen: null, ...all[epic], ...changes };
    if (changes) this.store.set('progress', { ...all, [epic]: state });
    return state;
  }

  // Toca consultar 5 s después de cada posible cierre de vela, con reintentos si aún no ha llegado.
  #isDue(epic) {
    const slot = Math.floor((this.api.now() - 5000) / Math.min(RESOLUTIONS[this.config.resolution], 3600e3));
    const state = this.#progress(epic);
    if (state.slot !== slot) this.#progress(epic, { slot, tries: 5, retryAt: 0 });
    return state.slot !== slot || (state.tries > 0 && this.api.now() >= state.retryAt);
  }

  async #check(epic) {
    const { resolution } = this.config;
    const ms = RESOLUTIONS[resolution];
    const { seen, tries } = this.#progress(epic);
    this.#progress(epic, { tries: tries - 1, retryAt: this.api.now() + RETRY_MS });
    const candles = closedCandles(await this.api.prices(epic, resolution, 500), resolution, this.api.now());
    const last = candles.at(-1);
    if (!last || (seen !== null && last.t <= seen)) return;
    // Se anota antes de operar: si algo falla después, la misma vela nunca repite orden.
    this.#progress(epic, { seen: last.t, tries: 0 });
    if (seen === null) return; // al arrancar no se opera sobre una vela ya pasada
    if (this.api.now() - (last.t + ms) > ms / 2) return; // señal vieja
    const signal = signals(candles, this.config).at(-1);
    if (signal.side) await this.#open(epic, signal);
  }

  async #open(epic, { side, stopDist }) {
    const { config } = this;
    const label = side === 'BUY' ? 'compra' : 'venta';
    const skip = (why) => this.log(`${epic}: señal de ${label} no ejecutada: ${why}.`);

    if (!inSchedule(config, this.api.now())) return skip('fuera del horario elegido');
    await this.refresh();
    const brake = this.#brake();
    if (brake) return skip(`en pausa por ${brake}`);
    if (this.#today().trades >= config.maxTrades) return skip('máximo de operaciones del día alcanzado');
    if (this.positions.some((x) => x.market.epic === epic)) return skip('ya hay una posición abierta');
    if (this.positions.length >= config.maxPositions) return skip('máximo de posiciones alcanzado');

    const market = await this.api.market(epic);
    const { instrument, snapshot } = market;
    if (snapshot.marketStatus !== 'TRADEABLE') return skip('mercado cerrado');
    if (!ALLOWED_TYPES.includes(instrument.type)) return skip('tipo de instrumento no admitido');

    // En divisas el resultado se mide en la segunda moneda del par.
    const { currency, balance } = this.account;
    const pair = instrument.type === 'CURRENCIES' && /^[A-Z]{6}$/.test(epic);
    const fx = await this.#fxRate(pair ? epic.slice(3) : instrument.currency, currency);
    const { leverages } = await this.api.preferences();
    const plan = planOrder({
      side, stopDist, rr: config.rr, riskPct: config.riskPct,
      equity: balance.balance, available: balance.available,
      market, leverage: leverages?.[instrument.type]?.current, fx,
    });
    if (plan.error) return skip(plan.error);
    if (!this.running) return skip('bot detenido');

    // Se cuenta antes de enviar: si se corta la conexión, la orden puede haber entrado.
    this.#countTrade(1);
    const result = await this.api.order({
      epic, direction: side, size: plan.size, stopLevel: plan.stopLevel, profitLevel: plan.profitLevel,
    }).catch((e) => {
      if (e.status >= 400 && e.status < 500) this.#countTrade(-1); // Capital.com no la aceptó
      throw e;
    });
    if (result.dealStatus === 'ACCEPTED') {
      this.log(`${epic}: ${label} de ${plan.size} a ${result.level ?? plan.entry}. Stop ${plan.stopLevel}, objetivo ${plan.profitLevel}, riesgo ${amount(plan.risk)} ${currency}.`, 'up');
    } else if (result.dealStatus === 'UNCONFIRMED') {
      this.log(`${epic}: ${label} enviada sin confirmación. Compruébala en Capital.com.`, 'down');
    } else {
      this.#countTrade(-1);
      this.log(`${epic}: ${label} rechazada (${result.reason ?? result.dealStatus}).`, 'down');
    }
    await this.refresh().catch(() => {}); // la orden ya está enviada: se anota aunque falle la lectura
    const opened = this.positions.find((x) => x.market.epic === epic);
    const dealId = opened?.position.dealId ?? result.affectedDeals?.find((d) => d.status === 'OPENED')?.dealId;
    if (dealId) {
      this.journal.record({
        dealId, epic, name: instrument.name, side, strategy: config.strategy, openedAt: this.api.now(),
        size: opened?.position.size ?? plan.size, entry: opened?.position.level ?? result.level ?? plan.entry,
        stop: plan.stopLevel, target: plan.profitLevel, risk: plan.risk,
      });
    }
    if (opened && opened.position.stopLevel == null) {
      this.log(`${epic}: Capital.com no muestra stop en esta posición. Compruébalo allí.`, 'down');
    }
  }

  // Valor de 1 unidad de `from` en `to`, con el tipo de cambio de Capital.com.
  async #fxRate(from, to) {
    if (from === to) return 1;
    const cached = this.#fx.get(from + to);
    if (cached && this.api.now() - cached.at < 3600e3) return cached.rate;
    for (const [epic, invert] of [[from + to, false], [to + from, true]]) {
      try {
        const { bid, offer } = (await this.api.market(epic)).snapshot;
        const mid = (bid + offer) / 2;
        if (!(mid > 0)) continue;
        const rate = invert ? 1 / mid : mid;
        this.#fx.set(from + to, { rate, at: this.api.now() });
        return rate;
      } catch (e) {
        if (e.status !== 404 && e.status !== 400) throw e;
      }
    }
    throw new Error(`sin tipo de cambio ${from}/${to}`);
  }

  async close(dealId) {
    let epic = 'Posición';
    try {
      const all = await this.api.positions();
      const target = all.find((x) => x.position.dealId === dealId);
      if (!target) return this.log('La posición ya estaba cerrada.');
      const { position } = target;
      epic = target.market.epic;
      let result;
      if (this.api.canDelete) {
        result = await this.api.closeDeal(dealId);
      } else {
        // Desde el navegador, una orden opuesta del mismo tamaño cierra la posición
        // solo si el modo de cobertura está desactivado.
        if ((await this.api.preferences()).hedgingMode) {
          return this.log('Tu cuenta tiene activado el modo de cobertura: cierra la posición desde Capital.com.', 'down');
        }
        if (all.filter((x) => x.market.epic === epic).length !== 1) {
          return this.log(`${epic}: hay varias posiciones; ciérralas desde Capital.com.`, 'down');
        }
        result = await this.api.order({
          epic, direction: position.direction === 'BUY' ? 'SELL' : 'BUY', size: position.size,
        });
      }
      await this.refresh();
      const still = this.positions.some((x) => (this.api.canDelete ? x.position.dealId === dealId : x.market.epic === epic));
      if (still) this.log(`${epic}: el cierre no se ha completado (${result.reason ?? result.dealStatus}). Revísalo ya en Capital.com.`, 'down');
      else this.log(`${epic}: posición cerrada.`);
    } catch (e) {
      this.log(`Cierre de ${epic}: ${describe(e)} Compruébalo en Capital.com.`, 'down');
    }
  }

  snapshot() {
    return {
      running: this.running, config: this.config, account: this.account, positions: this.positions,
      day: this.dayChange(), trades: this.#today().trades, brake: this.#brake(),
      log: this.store.get('log', []), lastTick: this.store.get('lastTick', null),
    };
  }
}
