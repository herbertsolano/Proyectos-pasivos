// Panel de rendimiento y diario de operaciones del bot.
import { drawChart } from './chart.js';
import { groupItems, matchJournal, normalize, reconcile, returnPct, summarize, toCsv } from './stats.js';
import { $, decimals, el, emptyRow, load, row, save, signClass } from './ui.js';

const DAY = 86400e3;
const CHUNK = 30 * DAY;
const MAX_SEARCH_DAYS = 60;
const MAX_SEARCHES = 5;
const MAX_ROWS = 200;
const CLOSED_BY = { SL: 'Stop', TP: 'Objetivo', USER: 'Manual', CLOSE_OUT: 'Cierre por margen', DEALER: 'Capital.com', SYSTEM: 'Sistema' };

export function createPerformance({ api, exclusive, describe }) {
  const journalKey = `capital-bot.journal.${api.accountId}`;
  const baseKey = `capital-bot.base.${api.accountId}`;
  let journal = load(journalKey, []);
  let view = null; // últimos datos cargados

  // Se relee antes de escribir: otra pestaña puede haber anotado operaciones.
  function recordOpen(trade) {
    journal = [...load(journalKey, []).filter((j) => j.dealId !== trade.dealId), trade];
    save(journalKey, journal);
  }

  // Busca precio, hora y motivo de cierre. La API solo admite rangos de un día.
  async function findClose(entry) {
    const end = Math.min(api.now(), entry.openedAt + MAX_SEARCH_DAYS * DAY);
    for (let from = entry.openedAt - 60e3; from < end; from += DAY) {
      const close = (await api.activity(entry.dealId, from, Math.min(from + DAY, end))).find(
        (a) => a.type === 'POSITION' && a.status !== 'REJECTED'
          && a.details?.direction && a.details.direction !== entry.side);
      if (close) {
        return { closedAt: Date.parse(`${close.dateUTC}Z`), exit: close.details.level, closedBy: close.source };
      }
    }
    return { searches: (entry.searches ?? 0) + 1 };
  }

  async function resolveClosed(openIds) {
    journal = load(journalKey, []);
    for (const entry of journal) {
      if (entry.closedAt || openIds.has(entry.dealId) || entry.searches >= MAX_SEARCHES) continue;
      try {
        recordOpen({ ...entry, ...await findClose(entry) });
      } catch { /* se reintenta en la próxima recarga; queda avisado como pendiente */ }
    }
    return journal.filter((j) => !j.closedAt && !openIds.has(j.dealId)).length;
  }

  async function reload() {
    $('perf').classList.add('loading');
    try {
      const account = await api.account();
      const positions = await api.positions();
      const pending = await resolveClosed(new Set(positions.map((x) => x.position.dealId)));
      const now = api.now();
      const from = now - Number($('perf-period').value) * DAY;
      const base = load(baseKey, null);
      const start = Math.max(Math.min(from, base?.at ?? from), now - 366 * DAY);
      const raw = [];
      for (let t = start; t < now; t += CHUNK) {
        raw.push(...await api.transactions(t, Math.min(t + CHUNK, now)));
      }
      const { items, skipped } = normalize(raw, account.currency);
      const cash = account.balance.deposit;
      const check = reconcile(base, cash, items, now);
      save(baseKey, check.base);
      view = {
        from, now, cash, check, skipped, pending, currency: account.currency,
        items: items.filter((t) => t.at >= from), matched: matchJournal(items, journal),
      };
      $('perf-error').textContent = '';
      render();
    } catch (e) {
      $('perf-error').textContent = `No se ha podido actualizar el rendimiento: ${describe(e)}`;
    } finally {
      $('perf').classList.remove('loading');
    }
  }

  const visible = () => ($('perf-origin').value === 'bot'
    ? view.items.filter((t) => view.matched.has(t))
    : view.items);

  function render() {
    if (!view) return;
    const { currency, matched } = view;
    const onlyBot = $('perf-origin').value === 'bot';
    const items = visible();
    const s = summarize(items);
    const money = (n) => (n === null ? '—' : `${decimals(n)} ${currency}`);
    const pct = onlyBot ? null : returnPct(items, view.cash);

    const tiles = [
      ['Resultado neto', money(s.net), signClass(s.net)],
      ['Rentabilidad', pct === null ? '—' : `${decimals(pct)} %`, signClass(pct)],
      ['Ganado', money(s.won), signClass(s.won)],
      ['Perdido', money(s.lost), signClass(s.lost)],
      ['Tasas y ajustes', onlyBot ? '—' : money(s.costs), onlyBot ? '' : signClass(s.costs)],
      ['Operaciones', s.trades],
      ['Aciertos', s.winRate === null ? '—' : `${decimals(s.winRate, 0)} %`],
      ['Factor de beneficio', s.profitFactor === null ? '—' : decimals(s.profitFactor)],
      ['Ganancia media', money(s.avgWin)],
      ['Pérdida media', money(s.avgLoss)],
      ['Mejor / peor', s.trades ? `${decimals(s.best)} / ${decimals(s.worst)}` : '—'],
      ['Peor caída', money(s.drawdown)],
    ];
    $('perf-stats').replaceChildren(...tiles.map(([label, value, className]) => {
      const div = el('div');
      div.append(el('dt', label), el('dd', value, className));
      return div;
    }));

    $('perf-chart').hidden = !s.curve.length;
    if (s.curve.length) drawChart($('perf-chart'), s.curve, view.from, view.now, currency);

    const groups = groupItems(items, $('perf-group').value);
    $('perf-groups').replaceChildren(...(groups.length ? groups.map((g) => row([
      g.key, g.trades, g.winRate === null ? '—' : `${decimals(g.winRate, 0)} %`,
      decimals(g.won), decimals(g.lost), decimals(g.costs), [decimals(g.net), signClass(g.net)],
    ])) : [emptyRow('Sin datos en este periodo')]));

    const trades = items.filter((t) => t.kind === 'trade').reverse();
    $('perf-trades').replaceChildren(...(trades.length ? trades.slice(0, MAX_ROWS).map((t) => {
      const j = matched.get(t);
      return row([
        new Date(t.at).toLocaleString('es', { dateStyle: 'short', timeStyle: 'short' }), t.name,
        [`${t.amount > 0 ? '+' : ''}${decimals(t.amount)}`, signClass(t.amount)],
        j ? 'Bot' : 'Otra', j ? (j.side === 'BUY' ? 'Compra' : 'Venta') : '—', j?.size ?? '—',
        j?.entry ?? '—', j?.exit ?? '—', j ? CLOSED_BY[j.closedBy] ?? j.closedBy : '—',
        j?.risk ? `${decimals(t.amount / j.risk, 1)} R` : '—',
      ]);
    }) : [emptyRow('Ninguna operación cerrada en este periodo')]));
    $('perf-more').textContent = trades.length > MAX_ROWS
      ? `Se muestran las últimas ${MAX_ROWS} de ${trades.length}; el CSV las incluye todas.` : '';

    const notes = [];
    if (view.check.state === 'ok') notes.push(`Cuadra con el saldo de Capital.com (comprobado el ${new Date(view.check.base.verifiedAt).toLocaleDateString('es')}).`);
    if (view.check.state === 'diff') notes.push(`No cuadra con el saldo de Capital.com: diferencia de ${money(view.check.diff)}. Contrasta los datos en Capital.com.`);
    if (view.skipped) notes.push(`${view.skipped} movimientos no se han podido interpretar y no están incluidos.`);
    if (view.pending) notes.push(`${view.pending} operaciones del bot aún no tienen datos de cierre y pueden figurar como «Otra».`);
    $('perf-check').textContent = notes.join(' ');
    $('perf-check').className = view.check.state === 'diff' || view.skipped ? 'error' : 'hint';
  }

  function exportCsv() {
    if (!view) return;
    const rows = [['Fecha (UTC)', 'Tipo', 'Instrumento', 'Importe', 'Divisa', 'Origen', 'Lado', 'Tamaño', 'Entrada', 'Salida', 'Stop', 'Objetivo', 'Cerrada por', 'Riesgo', 'Estrategia', 'Referencia', 'Nota']];
    for (const t of visible()) {
      const j = view.matched.get(t);
      rows.push([
        new Date(t.at).toISOString().slice(0, 19).replace('T', ' '), t.type, t.name, t.amount, view.currency,
        t.kind !== 'trade' ? '' : j ? 'Bot' : 'Otra', j?.side, j?.size, j?.entry, j?.exit, j?.stop, j?.target,
        j && (CLOSED_BY[j.closedBy] ?? j.closedBy), j?.risk, j?.strategy, t.reference, t.note,
      ]);
    }
    const link = el('a');
    link.href = URL.createObjectURL(new Blob([toCsv(rows)], { type: 'text/csv' }));
    link.download = `rendimiento-${new Date(view.now).toISOString().slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }

  $('perf-period').onchange = $('perf-refresh').onclick = () => exclusive(reload);
  $('perf-origin').onchange = $('perf-group').onchange = render;
  $('perf-export').onclick = exportCsv;
  let width = 0;
  new ResizeObserver(([entry]) => {
    if (entry.contentRect.width === width) return;
    width = entry.contentRect.width;
    render();
  }).observe($('perf'));

  return { recordOpen, reload };
}
