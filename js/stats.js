// Lógica pura del rendimiento (sin red ni DOM). Parte de los movimientos de Capital.com.
const COSTS = new Set([
  'SWAP', 'TRADE_COMMISSION', 'TRADE_COMMISSION_GSL', 'FX_COMMISSION', 'INACTIVITY_FEE', 'REBATE',
  'TRADE_CORRECTION', 'CORPORATE_ACTION', 'TRADE_SLIPPAGE_PROTECTION', 'NEGATIVE_BALANCE_PROTECTION',
]);
const MATCH_MS = 60e3;
const DAY = 86400e3;

// trade: operación cerrada · cost: tasa o ajuste · cash: ingreso o retirada (no es rendimiento)
const kindOf = (type) => (type === 'TRADE' ? 'trade' : COSTS.has(type) ? 'cost' : 'cash');

export function normalize(raw, currency) {
  const seen = new Set();
  const items = [];
  let skipped = 0;
  for (const t of raw) {
    const key = [t.dateUtc, t.transactionType, t.reference, t.size, t.instrumentName].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    if (t.status && t.status !== 'PROCESSED') continue;
    const at = Date.parse(/Z$/.test(t.dateUtc) ? t.dateUtc : `${t.dateUtc}Z`);
    const amount = t.size === '' || t.size == null ? NaN : Number(t.size);
    if (!Number.isFinite(at) || !Number.isFinite(amount) || t.currency !== currency) {
      skipped++;
      continue;
    }
    items.push({
      at, amount, type: t.transactionType, kind: kindOf(t.transactionType),
      name: t.instrumentName ?? '', reference: t.reference ?? '', note: t.note ?? '',
    });
  }
  return { items: items.sort((a, b) => a.at - b.at), skipped };
}

export const plain = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

// La API no enlaza movimiento y posición: se emparejan por instrumento y hora de cierre.
export function matchJournal(items, journal) {
  const pairs = [];
  for (const item of items) {
    if (item.kind !== 'trade') continue;
    for (const entry of journal) {
      if (!entry.closedAt || ![entry.epic, entry.name].some((n) => plain(n) === plain(item.name))) continue;
      const gap = Math.abs(entry.closedAt - item.at);
      if (gap <= MATCH_MS) pairs.push({ gap, item, entry });
    }
  }
  const matched = new Map();
  const used = new Set();
  for (const { item, entry } of pairs.sort((a, b) => a.gap - b.gap)) {
    if (matched.has(item) || used.has(entry)) continue;
    matched.set(item, entry);
    used.add(entry);
  }
  return matched;
}

export function summarize(items) {
  const s = {
    trades: 0, wins: 0, losses: 0, won: 0, lost: 0, costs: 0, net: 0,
    best: null, worst: null, drawdown: 0, curve: [],
  };
  let peak = 0;
  for (const { kind, amount, at, name } of items) {
    if (kind === 'cash') continue;
    if (kind === 'cost') s.costs += amount;
    else {
      s.trades++;
      if (amount > 0) { s.wins++; s.won += amount; }
      if (amount < 0) { s.losses++; s.lost += amount; }
      s.best = Math.max(s.best ?? amount, amount);
      s.worst = Math.min(s.worst ?? amount, amount);
    }
    s.net += amount;
    peak = Math.max(peak, s.net);
    s.drawdown = Math.max(s.drawdown, peak - s.net);
    s.curve.push({ at, value: s.net, amount, name });
  }
  s.winRate = s.trades ? (s.wins / s.trades) * 100 : null;
  s.avgWin = s.wins ? s.won / s.wins : null;
  s.avgLoss = s.losses ? s.lost / s.losses : null;
  s.profitFactor = s.lost ? s.won / -s.lost : null;
  return s;
}

// ¿Los resultados se distinguen del azar? Exige 3 errores estándar: con menos, al probar
// 20 instrumentos a la vez alguno parecería bueno por casualidad.
// Si gana, además tiene que ganar en todos los `cases` de la prueba de resistencia.
const MIN_TRADES = 30;
export function verdict(amounts, cases = []) {
  const n = amounts.length;
  if (n < MIN_TRADES) return 'few';
  const mean = amounts.reduce((a, b) => a + b, 0) / n;
  const margin = 3 * Math.sqrt(amounts.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (n - 1) / n);
  if (mean > margin) return cases.every(({ net }) => net > 0) ? 'good' : 'fragile';
  return mean < -margin ? 'bad' : 'luck';
}

// Resultado de cada día UTC. Varios instrumentos suelen moverse a la vez: sus operaciones
// no son pruebas independientes, y para juzgarlos juntos se comparan días.
export function daily(items) {
  const days = new Map();
  for (const { at, amount } of items) {
    const day = Math.floor(at / DAY);
    days.set(day, (days.get(day) ?? 0) + amount);
  }
  return [...days.values()];
}

// % sobre el capital al inicio del periodo más los ingresos netos posteriores.
export function returnPct(items, cashNow) {
  const total = items.reduce((sum, t) => sum + t.amount, 0);
  const deposited = items.reduce((sum, t) => sum + (t.kind === 'cash' ? t.amount : 0), 0);
  const base = cashNow - total + deposited;
  return base > 0 ? ((total - deposited) / base) * 100 : null;
}

export function groupItems(items, by) {
  const pad = (n) => String(n).padStart(2, '0');
  const keyOf = ({ at, name }) => {
    if (by === 'instrument') return name || 'Sin instrumento';
    const d = new Date(at);
    const month = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    return by === 'month' ? month : `${month}-${pad(d.getDate())}`;
  };
  const groups = new Map();
  for (const item of items) {
    if (item.kind === 'cash') continue;
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const rows = [...groups].map(([key, list]) => ({ key, ...summarize(list) }));
  return by === 'instrument'
    ? rows.sort((a, b) => b.net - a.net)
    : rows.sort((a, b) => b.key.localeCompare(a.key));
}

// Comprueba que los movimientos explican el cambio del saldo desde la última comprobación.
export function reconcile(base, cash, items, now) {
  if (!base) return { state: 'new', base: { at: now, cash } };
  const since = items.filter((t) => t.at > base.at);
  const diff = cash - base.cash - since.reduce((sum, t) => sum + t.amount, 0);
  if (Math.abs(diff) <= 0.01 * (since.length + 1)) {
    if (!since.length) {
      const { diffSince, ...clean } = base;
      return { state: base.verifiedAt ? 'ok' : 'new', base: clean };
    }
    return { state: 'ok', base: { at: now, cash, verifiedAt: now } };
  }
  const diffSince = base.diffSince ?? now;
  // Pasado un día se empieza de nuevo para no arrastrar un aviso antiguo.
  const next = now - diffSince > DAY ? { at: now, cash } : { ...base, diffSince };
  return { state: 'diff', diff, base: next };
}

export function toCsv(rows) {
  const cell = (v) => {
    if (v == null) return '';
    if (typeof v === 'number') return String(v).replace('.', ',');
    const safe = /^[=+@-]/.test(v) ? `'${v}` : v;
    return `"${safe.replaceAll('"', '""')}"`;
  };
  return `\ufeff${rows.map((r) => r.map(cell).join(';')).join('\r\n')}`;
}
