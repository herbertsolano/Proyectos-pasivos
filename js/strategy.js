// Lógica pura (sin red ni DOM): indicadores, señales, tamaño de posición y prueba histórica.
import { summarize } from './stats.js';

export const RESOLUTIONS = {
  MINUTE_15: 15 * 60e3,
  MINUTE_30: 30 * 60e3,
  HOUR: 60 * 60e3,
  HOUR_4: 4 * 60 * 60e3,
};

const TREND_PERIOD = 200;
const MAX_SPREAD_RATIO = 0.2; // el spread no puede superar el 20 % del stop
const MARGIN_USE = 0.5; // una operación usa como mucho el 50 % del margen disponible

export function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function wilder(values, period, start) {
  const out = new Array(values.length).fill(null);
  if (values.length < start + period) return out;
  let prev = values.slice(start, start + period).reduce((a, b) => a + b, 0) / period;
  out[start + period - 1] = prev;
  for (let i = start + period; i < values.length; i++) {
    prev = (prev * (period - 1) + values[i]) / period;
    out[i] = prev;
  }
  return out;
}

export function rsi(values, period = 14) {
  const diff = values.map((v, i) => (i ? v - values[i - 1] : 0));
  const up = wilder(diff.map((d) => Math.max(d, 0)), period, 1);
  const down = wilder(diff.map((d) => Math.max(-d, 0)), period, 1);
  return up.map((u, i) => {
    if (u === null) return null;
    if (down[i] === 0) return u === 0 ? 50 : 100;
    return 100 - 100 / (1 + u / down[i]);
  });
}

export function atr(candles, period = 14) {
  const tr = candles.map((c, i) => {
    const range = c.high.bid - c.low.bid;
    if (!i) return range;
    const prev = candles[i - 1].close.bid;
    return Math.max(range, Math.abs(c.high.bid - prev), Math.abs(c.low.bid - prev));
  });
  return wilder(tr, period, 0);
}

export function closedCandles(candles, resolution, now) {
  const ms = RESOLUTIONS[resolution];
  return candles.filter((c) => c.t + ms <= now);
}

// Lo que mira cada estrategia: RSI 14, o medias de 9 y 21. La EMA 200 marca la tendencia en ambas.
export function indicators(candles, strategy) {
  const close = candles.map((c) => c.close.bid);
  const lines = strategy === 'rsi' ? { fast: rsi(close), slow: null } : { fast: ema(close, 9), slow: ema(close, 21) };
  return { close, trend: ema(close, TREND_PERIOD), ...lines };
}

// Para cada vela cerrada: { side: 'BUY' | 'SELL' | null, stopDist }.
// Solo compra por encima de la EMA 200 y solo vende por debajo.
export function signals(candles, { strategy, atrMult }) {
  const { close, trend, fast, slow } = indicators(candles, strategy);
  const volatility = atr(candles);
  return candles.map((_, i) => {
    if (!i || trend[i] === null || !volatility[i]) return { side: null, stopDist: 0 };
    const crossed = (level, prevLevel) => {
      if (fast[i - 1] <= prevLevel && fast[i] > level) return 'BUY';
      if (fast[i - 1] >= prevLevel && fast[i] < level) return 'SELL';
      return null;
    };
    let side;
    if (strategy === 'rsi') {
      side = crossed(30, 30) === 'BUY' ? 'BUY' : crossed(70, 70) === 'SELL' ? 'SELL' : null;
    } else {
      side = crossed(slow[i], slow[i - 1]);
    }
    if (side === 'BUY' && close[i] <= trend[i]) side = null;
    if (side === 'SELL' && close[i] >= trend[i]) side = null;
    return { side, stopDist: volatility[i] * atrMult };
  });
}

let clock = null; // crear el formato es lento: se reutiliza
// ¿Se puede abrir a esta hora? «Hasta» no se incluye; el tramo puede cruzar la medianoche.
export function inSchedule({ openFrom, openTo, timeZone }, time) {
  if (openFrom === openTo) return true;
  if (clock?.timeZone !== timeZone) {
    clock = { timeZone, formatter: new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }) };
  }
  const now = clock.formatter.format(time);
  return openFrom < openTo ? now >= openFrom && now < openTo : now >= openFrom || now < openTo;
}

const ruleDistance = (rule, price) =>
  !rule ? 0 : rule.unit === 'PERCENTAGE' ? (price * rule.value) / 100 : rule.value;

// Calcula la orden o devuelve { error }. fx: 1 unidad de la divisa del activo en la de la cuenta.
export function planOrder({ side, stopDist, rr, riskPct, equity, available, market, leverage, fx }) {
  const { instrument, dealingRules: rules, snapshot } = market;
  const { bid, offer } = snapshot;
  const entry = side === 'BUY' ? offer : bid;
  const minDist = ruleDistance(rules.minStopOrProfitDistance ?? rules.minNormalStopOrLimitDistance, entry);
  const maxDist = ruleDistance(rules.maxStopOrProfitDistance ?? rules.maxStopOrLimitDistance, entry);
  const stop = Math.max(stopDist, minDist * 1.1);
  const profit = Math.max(stop * rr, minDist * 1.1);
  if (offer - bid > stop * MAX_SPREAD_RATIO) return { error: 'spread demasiado alto' };
  if (maxDist && Math.max(stop, profit) > maxDist) return { error: 'stop u objetivo fuera del máximo permitido' };

  const lot = instrument.lotSize || 1;
  const marginPct = Math.max(
    instrument.marginFactorUnit === 'PERCENTAGE' ? instrument.marginFactor : 0,
    leverage ? 100 / leverage : 0);
  if (!marginPct) return { error: 'margen del instrumento desconocido' };
  const riskPerUnit = stop * lot * fx;
  const marginPerUnit = entry * lot * fx * (marginPct / 100);
  const min = rules.minDealSize.value;
  const raw = Math.min(
    (equity * riskPct) / 100 / riskPerUnit,
    (available * MARGIN_USE) / marginPerUnit,
    rules.maxDealSize?.value ?? Infinity);
  const step = rules.minSizeIncrement?.value || min;
  const size = Number((Math.floor(raw / step + 1e-9) * step).toFixed(8));
  if (!(size >= min)) {
    return { error: `el tamaño mínimo (${min}) arriesgaría ${(min * riskPerUnit).toFixed(2)} o excede el margen` };
  }
  const dir = side === 'BUY' ? 1 : -1;
  const round = (x) => Number(x.toFixed(snapshot.decimalPlacesFactor ?? 5));
  const stopLevel = round(entry - dir * stop);
  const profitLevel = round(entry + dir * profit);
  if (stopLevel <= 0 || profitLevel <= 0) return { error: 'niveles de stop u objetivo no válidos' };
  return { size, entry, stopLevel, profitLevel, risk: size * riskPerUnit };
}

// Parte del valor de la posición que cobra Capital.com por las noches entre dos momentos.
// La tasa es un % por noche; negativa: se paga. Las que serían a favor no se suman: pueden cambiar.
export function nightCost({ longRate, shortRate, swapChargeTimestamp, swapChargeInterval } = {}, dir, from, to) {
  const rate = dir === 1 ? longRate : shortRate;
  const ms = swapChargeInterval * 60e3;
  if (!(rate < 0 && ms > 0)) return 0;
  const charges = (t) => Math.floor((t - swapChargeTimestamp) / ms);
  return ((charges(to) - charges(from)) * -rate) / 100;
}

// Simula una operación a la vez. Entra en la apertura siguiente y respeta el horario. Cuenta el spread
// (× `spread`) y las noches (`overnight`: overnightFee de Capital.com). Si una vela toca stop y objetivo,
// cuenta como stop. Resultado en R (1 R = lo arriesgado).
export function backtest(candles, params) {
  const { rr, spread = 1, overnight } = params;
  const sig = signals(candles, params);
  const trades = [];
  let pos = null;
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const prev = sig[i - 1];
    if (!pos && prev.side && inSchedule(params, c.t) && c.open.ask - c.open.bid <= prev.stopDist * MAX_SPREAD_RATIO) {
      const dir = prev.side === 'BUY' ? 1 : -1;
      const entry = dir === 1 ? c.open.bid + (c.open.ask - c.open.bid) * spread : c.open.bid;
      pos = {
        dir, entry, dist: prev.stopDist, since: c.t,
        stop: entry - dir * prev.stopDist, target: entry + dir * prev.stopDist * rr,
      };
    }
    if (!pos) continue;
    const quote = pos.dir === 1 ? ({ bid }) => bid : ({ bid, ask }) => bid + (ask - bid) * spread;
    const [worst, best] = pos.dir === 1 ? [quote(c.low), quote(c.high)] : [quote(c.high), quote(c.low)];
    let exit = null;
    if ((worst - pos.stop) * pos.dir <= 0) {
      exit = (quote(c.open) - pos.stop) * pos.dir < 0 ? quote(c.open) : pos.stop;
    } else if ((best - pos.target) * pos.dir >= 0) {
      exit = pos.target;
    }
    if (exit !== null) {
      const cost = nightCost(overnight, pos.dir, pos.since, c.t) * pos.entry;
      trades.push({ kind: 'trade', amount: ((exit - pos.entry) * pos.dir - cost) / pos.dist, at: c.t });
      pos = null;
    }
  }
  return summarize(trades);
}

// Prueba de resistencia: [tus ajustes, ...casos]. Una estrategia que solo gana con unos valores
// exactos, o en una sola época, probablemente acertó por suerte.
const VARIANTS = [
  ['Doble de spread', { spread: 2 }],
  ['Stop un 25 % más corto', { atrMult: 0.75 }], ['Stop un 25 % más largo', { atrMult: 1.25 }],
  ['Objetivo un 25 % más cerca', { rr: 0.75 }], ['Objetivo un 25 % más lejos', { rr: 1.25 }],
];
const PERIODS = ['Primer tercio del histórico', 'Segundo tercio', 'Último tercio'];
export function stressTest(candles, params) {
  const base = backtest(candles, params);
  const from = candles[Math.min(TREND_PERIOD, candles.length - 1)].t; // antes no puede haber señales
  const length = (candles.at(-1).t - from + 1) / PERIODS.length;
  return [
    { name: 'Tus ajustes', ...base },
    ...VARIANTS.map(([name, factors]) => {
      const changed = Object.entries(factors).map(([key, factor]) => [key, (params[key] ?? 1) * factor]);
      return { name, ...backtest(candles, { ...params, ...Object.fromEntries(changed) }) };
    }),
    ...PERIODS.map((name, i) => ({ name, ...summarize(base.curve.filter(({ at }) => Math.floor((at - from) / length) === i)) })),
  ];
}
