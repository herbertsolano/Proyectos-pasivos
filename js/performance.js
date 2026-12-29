// Vista Rendimiento: resultado, desglose y operaciones cerradas.
import { describe } from './api.js';
import { curveChart } from './chart.js';
import { groupItems, matchJournal, normalize, reconcile, returnPct, summarize, toCsv } from './stats.js';
import { $, chosen, dateTime, el, load, number, price, save, signed, table, tone } from './ui.js';

const DAY = 86400e3;
const CHUNK = 30 * DAY;
const MAX_ROWS = 200;
const CLOSED_BY = { SL: 'Stop', TP: 'Objetivo', USER: 'Manual', CLOSE_OUT: 'Cierre por margen', DEALER: 'Capital.com', SYSTEM: 'Sistema' };
const closedBy = (j) => CLOSED_BY[j.closedBy] ?? j.closedBy;
const sideName = (j) => (j.side === 'BUY' ? 'Compra' : 'Venta');
const percent = (n, digits = 0) => (n === null ? null : `${number(n, digits)} %`);

export function createPerformance(app) {
  const { api } = app.backend;
  const baseKey = `capital-bot.base.${api.accountId}`;
  const chart = curveChart($('perf-chart'));
  let data = null; // últimos datos cargados
  let stale = 0; // recargas pendientes
  let loading = false;

  async function reload() {
    if (loading) return;
    loading = true;
    $('perf').classList.add('loading');
    try {
      const account = await api.account();
      const { entries, pending } = await app.backend.sync(await api.positions());
      const now = api.now();
      const from = now - Number(chosen('period')) * DAY;
      const base = load(baseKey, null);
      const start = Math.max(Math.min(from, base?.at ?? from), now - 366 * DAY);
      const raw = [];
      for (let t = start; t < now; t += CHUNK) raw.push(...await api.transactions(t, Math.min(t + CHUNK, now)));
      const { items, skipped } = normalize(raw, account.currency);
      const cash = account.balance.deposit;
      const check = reconcile(base, cash, items, now);
      save(baseKey, check.base);
      data = {
        from, now, cash, check, skipped, pending, currency: account.currency,
        items: items.filter((t) => t.at >= from), matched: matchJournal(items, entries),
      };
      $('perf-error').textContent = '';
      render();
    } catch (e) {
      $('perf-error').textContent = `No se ha podido actualizar el rendimiento: ${describe(e)}`;
    }
    loading = false;
    $('perf').classList.remove('loading');
  }

  const onlyBot = () => chosen('origin') === 'bot';
  const visible = () => (onlyBot() ? data.items.filter((t) => data.matched.has(t)) : data.items);

  function render() {
    if (!data) return;
    const { currency, matched, check } = data;
    const items = visible();
    const s = summarize(items);
    const pct = onlyBot() ? null : returnPct(items, data.cash);

    $('perf-net').replaceChildren(
      el('b', `big ${tone(s.net)}`, `${signed(s.net)} ${currency}`),
      ...(pct === null ? [] : [el('span', tone(pct), `${signed(pct)} %`)]));
    const pair = (a, b) => (a === null && b === null ? '—' : `${a === null ? '—' : signed(a)} / ${b === null ? '—' : signed(b)}`);
    $('perf-stats').replaceChildren(...[
      ['Operaciones', s.trades],
      ['Aciertos', percent(s.winRate) ?? '—'],
      ['Factor de beneficio', s.profitFactor === null ? '—' : number(s.profitFactor)],
      ['Ganado / perdido', pair(s.won, s.lost)],
      ['Media ganada / perdida', pair(s.avgWin, s.avgLoss)],
      ['Mejor / peor', pair(s.best, s.worst)],
      ['Tasas y ajustes', onlyBot() ? 'No disponible' : signed(s.costs)],
      ['Peor caída', number(s.drawdown)],
    ].map(([label, value]) => el('div', '', el('dt', '', label), el('dd', '', value))));
    chart.set({ curve: s.curve, from: data.from, to: data.now, currency });

    const groups = groupItems(items, chosen('group'));
    const widest = Math.max(...groups.map((g) => Math.abs(g.net)));
    const bar = (net) => {
      const fill = el('i', tone(net));
      fill.style.width = `${(Math.abs(net) / widest) * 50}%`;
      return el('span', 'bar', fill);
    };
    table($('perf-groups'), [
      ['', (g) => g.key],
      ['Neto', (g) => [signed(g.net), tone(g.net)], true],
      ['', (g) => bar(g.net)],
      ['Operaciones', (g) => g.trades, true],
      ['Aciertos', (g) => percent(g.winRate), true],
      ['Ganado', (g) => number(g.won), true],
      ['Perdido', (g) => number(g.lost), true],
      ['Tasas', (g) => number(g.costs), true],
    ], groups, 'Sin movimientos en este periodo.');

    const trades = items.filter((t) => t.kind === 'trade').reverse();
    const bot = (fn) => (t) => (matched.has(t) ? fn(matched.get(t), t) : null);
    table($('perf-trades'), [
      ['Cierre', (t) => dateTime(t.at)],
      ['Instrumento', (t) => t.name],
      ['Resultado', (t) => [signed(t.amount), tone(t.amount)], true],
      ['R', bot((j, t) => (j.risk ? signed(t.amount / j.risk, 1) : null)), true],
      ['Origen', (t) => (matched.has(t) ? 'Bot' : 'Otra')],
      ['Lado', bot(sideName)],
      ['Tamaño', bot((j) => price(j.size)), true],
      ['Entrada', bot((j) => price(j.entry)), true],
      ['Salida', bot((j) => price(j.exit)), true],
      ['Cerrada por', bot(closedBy)],
    ], trades.slice(0, MAX_ROWS), 'Ninguna operación cerrada en este periodo.');

    const notes = [];
    if (check.state === 'ok') notes.push(`Cuadra con el saldo de Capital.com (comprobado el ${new Date(check.base.verifiedAt).toLocaleDateString('es')}).`);
    if (check.state === 'diff') notes.push(`No cuadra con el saldo de Capital.com: diferencia de ${signed(check.diff)} ${currency}. Contrasta los datos en Capital.com.`);
    if (data.skipped) notes.push(`${data.skipped} movimientos no se han podido interpretar y no están incluidos.`);
    if (data.pending) notes.push(`${data.pending} operaciones del bot aún no tienen datos de cierre y pueden figurar como «Otra».`);
    if (trades.length > MAX_ROWS) notes.push(`Se muestran las últimas ${MAX_ROWS} operaciones de ${trades.length}; el CSV las incluye todas.`);
    $('perf-check').textContent = notes.join(' ');
    $('perf-check').className = check.state === 'diff' || data.skipped ? 'error' : 'hint';
  }

  function exportCsv() {
    if (!data) return;
    const rows = [['Fecha (UTC)', 'Tipo', 'Instrumento', 'Importe', 'Divisa', 'Origen', 'Lado', 'Tamaño', 'Entrada', 'Salida', 'Stop', 'Objetivo', 'Cerrada por', 'Riesgo', 'Estrategia', 'Referencia', 'Nota']];
    for (const t of visible()) {
      const j = data.matched.get(t);
      rows.push([
        new Date(t.at).toISOString().slice(0, 19).replace('T', ' '), t.type, t.name, t.amount, data.currency,
        t.kind !== 'trade' ? '' : j ? 'Bot' : 'Otra', j && sideName(j), j?.size, j?.entry, j?.exit, j?.stop, j?.target,
        j && closedBy(j), j?.risk, j?.strategy, t.reference, t.note,
      ]);
    }
    const link = el('a');
    link.href = URL.createObjectURL(new Blob([toCsv(rows)], { type: 'text/csv' }));
    link.download = `rendimiento-${new Date(data.now).toISOString().slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }

  $('period').onchange = $('perf-refresh').onclick = reload;
  $('origin').onchange = $('group').onchange = render;
  $('perf-export').onclick = exportCsv;

  reload(); // al conectar, para fijar el saldo con el que se comprueban los movimientos

  return {
    // Dos recargas: el movimiento puede tardar unos segundos en aparecer en el historial.
    invalidate() { stale = 2; },
    async refresh() {
      if (stale <= 0 || $('app').dataset.view !== 'rendimiento') return;
      stale--;
      await reload();
    },
  };
}
