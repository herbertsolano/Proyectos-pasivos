// Vista Mercado: lista de instrumentos, gráfico con lo que mira el bot y posiciones abiertas.
import { describe } from './api.js';
import { priceChart } from './chart.js';
import { DEFAULTS } from './engine.js';
import { plain } from './stats.js';
import { RESOLUTIONS, indicators, signals } from './strategy.js';
import { $, button, chosen, el, number, price, signed, table, tone } from './ui.js';

const GROUPS = { INDICES: 'Índices', COMMODITIES: 'Materias primas', CURRENCIES: 'Divisas', CRYPTOCURRENCIES: 'Criptomonedas' };
const HISTORY = 500;
// El nombre solo aporta si no repite el código: «EUR/USD» y EURUSD son lo mismo.
const nameOf = (q) => (plain(q?.name) === plain(q?.epic) ? '' : q?.name ?? '');
const sideName = (side) => (side === 'BUY' ? 'Compra' : 'Venta');

export function createMarket(app) {
  const { api } = app.backend;
  const quotes = new Map(); // epic → ficha y precio
  const unavailable = new Set(); // lo que Capital.com no ofrece en esta cuenta
  let selected = app.view.positions[0]?.market.epic ?? app.config.epics[0];
  let loaded = ''; // instrumento y duración de las velas en memoria
  let candles = [];
  let traces = null; // indicadores de esas velas
  let busy = false;
  let pausedUntil = 0;

  const chart = priceChart($('price-chart'), renderCandle);
  const resolution = () => chosen('timeframe');
  const positionsOf = (epic) => app.view.positions.filter((x) => x.market.epic === epic);

  async function loadQuotes() {
    const found = await api.markets([...new Set([...app.config.epics, selected])]);
    for (const { instrument, snapshot } of found) quotes.set(instrument.epic, { ...instrument, ...snapshot });
    // Capital.com no ofrece lo mismo en todos los países: fuera los que esta cuenta no tenga.
    const missing = app.config.epics.filter((epic) => !quotes.has(epic));
    if (!found.length || !missing.length || app.view.running) return;
    missing.forEach((epic) => unavailable.add(epic));
    app.setEpics(app.config.epics.filter((epic) => quotes.has(epic)));
    if (missing.includes(selected)) selected = app.config.epics[0];
    app.notify(`No disponibles en tu cuenta, quitados de la lista: ${missing.join(', ')}.`);
  }

  async function loadCandles() {
    const [epic, size] = [selected, resolution()];
    const key = `${epic} ${size}`;
    const fresh = loaded !== key;
    if (!fresh && quotes.get(epic)?.marketStatus !== 'TRADEABLE') return;
    // Después de la primera carga solo se piden las velas que hayan podido cambiar.
    const missing = fresh ? HISTORY : Math.ceil((api.now() - candles.at(-1).t) / RESOLUTIONS[size]) + 1;
    const next = await api.prices(epic, size, Math.min(HISTORY, Math.max(2, missing)));
    if (key !== `${selected} ${resolution()}`) return; // se ha cambiado de instrumento mientras tanto
    if (fresh && !next.length) throw new Error(`${epic}: Capital.com no tiene velas de este instrumento.`);
    candles = fresh ? next : [...candles.filter((c) => c.t < (next[0]?.t ?? Infinity)), ...next].slice(-HISTORY);
    loaded = key;
    drawChart(fresh);
  }

  async function refresh() {
    if (busy || !selected || Date.now() < pausedUntil || document.hidden || $('app').dataset.view !== 'mercado') return;
    busy = true;
    try {
      await loadQuotes();
      render();
      await loadCandles();
      $('chart-error').textContent = '';
    } catch (e) {
      $('chart-error').textContent = describe(e);
      if (e.status === 401) pausedUntil = Date.now() + 5 * 60e3; // no agotar el límite de inicios de sesión
    }
    busy = false;
    if (loaded !== `${selected} ${resolution()}` && !$('chart-error').textContent) refresh();
  }

  function select(epic) {
    selected = epic;
    pausedUntil = 0;
    if (!loaded.startsWith(`${epic} `)) reset();
    render();
    refresh();
  }

  function reset() {
    [candles, loaded] = [[], ''];
    chart.set(null, true);
    $('candle').replaceChildren();
    $('chart-error').textContent = '';
  }

  function drawChart(fresh) {
    if (!candles.length || !selected) return;
    const { config } = app;
    const quote = quotes.get(selected);
    const lines = indicators(candles, config.strategy);
    const isRsi = config.strategy === 'rsi';
    traces = isRsi
      ? [['RSI 14', lines.fast, 'fast'], ['EMA 200', lines.trend, 'trend']]
      : [['EMA 9', lines.fast, 'fast'], ['EMA 21', lines.slow, 'slow'], ['EMA 200', lines.trend, 'trend']];
    // La última vela sigue abierta: el bot solo cuenta señales de velas cerradas.
    const closed = candles.filter((c) => c.t + RESOLUTIONS[resolution()] <= api.now());
    chart.set({
      candles, digits: quote?.decimalPlacesFactor, bid: quote?.bid ?? candles.at(-1).close.bid,
      label: `${selected}, último precio ${price(quote?.bid)}`,
      signals: signals(closed, config), rsi: isRsi ? lines.fast : null,
      lines: traces.filter(([name]) => name.startsWith('EMA')).map(([, values, className]) => ({ values, className })),
      trades: positionsOf(selected).map(({ position: p }) => ({
        entry: p.level, stop: p.stopLevel, target: p.profitLevel,
        opened: Date.parse(`${p.createdDateUTC}Z`) || Infinity, name: `${sideName(p.direction)} ${price(p.size)}`,
      })),
    }, fresh);
  }

  // Datos de la vela señalada, o de la última. Sirve también de leyenda.
  function renderCandle(index) {
    const c = candles[index];
    if (!c || !traces) return;
    const digits = quotes.get(selected)?.decimalPlacesFactor;
    const item = (label, value, className) => el('span', className, label, ' ', el('b', '', value));
    $('candle').replaceChildren(
      ...[['Apertura', c.open], ['Máx.', c.high], ['Mín.', c.low], ['Cierre', c.close]].map(([label, v]) => item(label, price(v.bid, digits))),
      ...traces.map(([label, values, className]) => item(label, values[index] == null ? '—' : price(values[index], label.startsWith('RSI') ? 0 : digits), `key ${className}`)),
      el('span', 'key signals', 'Señal'));
  }

  function watchRow(epic) {
    const q = quotes.get(epic);
    const [held] = positionsOf(epic);
    const status = held ? `${sideName(held.position.direction)} ${price(held.position.size)}`
      : q && q.marketStatus !== 'TRADEABLE' ? 'Cerrado' : nameOf(q);
    const row = button('', () => select(epic), 'quote-row');
    row.setAttribute('aria-pressed', epic === selected);
    row.append(el('b', '', epic), el('span', 'num', price(q?.bid, q?.decimalPlacesFactor)),
      el('small', held ? 'held' : 'muted', status), el('small', `num ${tone(q?.percentageChange)}`, q ? `${signed(q.percentageChange)} %` : ''));
    if (q?.high > q?.low) { // dónde está el precio entre el mínimo y el máximo del día
      const dot = el('i');
      dot.style.left = `${Math.max(0, Math.min(1, (q.bid - q.low) / (q.high - q.low))) * 100}%`;
      const range = el('span', 'range', dot);
      range.title = `Mínimo ${price(q.low, q.decimalPlacesFactor)}, máximo ${price(q.high, q.decimalPlacesFactor)}`;
      row.append(range);
    }
    return el('li', '', row);
  }

  function render() {
    const { config, view } = app;
    const list = [...new Set([...config.epics, ...(selected ? [selected] : [])])];
    const typeOf = (epic) => quotes.get(epic)?.type;
    const groups = Object.entries(GROUPS).map(([type, title]) => [title, list.filter((epic) => typeOf(epic) === type)]);
    groups.push(['Sin datos', list.filter((epic) => !Object.hasOwn(GROUPS, typeOf(epic) ?? ''))]);
    const focused = $('watch').contains(document.activeElement);
    const { scrollTop, scrollLeft } = $('watch');
    $('watch').replaceChildren(...groups.filter(([, epics]) => epics.length)
      .flatMap(([title, epics]) => [el('li', 'group', title), ...epics.map(watchRow)]));
    Object.assign($('watch'), { scrollTop, scrollLeft });
    if (focused) $('watch').querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
    $('list-edit').disabled = view.running;
    $('defaults').hidden = view.running || DEFAULTS.epics.every((epic) => config.epics.includes(epic) || unavailable.has(epic));
    const inList = config.epics.includes(selected);
    $('list-toggle').hidden = view.running || !selected;
    $('list-toggle').textContent = inList ? 'Quitar de la lista' : 'Añadir a la lista';

    const q = quotes.get(selected);
    $('quote').replaceChildren(el('h2', '', selected ?? 'Añade un instrumento'), ...(q ? [
      ...(nameOf(q) ? [el('span', 'muted', nameOf(q))] : []),
      el('b', 'big', price(q.bid, q.decimalPlacesFactor)),
      el('span', tone(q.percentageChange), `${signed(q.percentageChange)} %`),
      el('span', 'muted', `Compra a ${price(q.offer, q.decimalPlacesFactor)}`),
      el('span', 'muted', `Spread ${price(q.offer - q.bid, q.decimalPlacesFactor)}`),
      ...(q.marketStatus === 'TRADEABLE' ? [] : [el('span', 'muted', 'Mercado cerrado')]),
    ] : []));

    const level = (value, { epic }) => price(value, value == null ? 0 : quotes.get(epic)?.decimalPlacesFactor);
    table($('positions'), [
      ['Instrumento', ({ market: m }) => button(m.instrumentName, () => select(m.epic), 'link')],
      ['Lado', ({ position: p }) => sideName(p.direction)],
      ['Tamaño', ({ position: p }) => price(p.size), true],
      ['P/L', ({ position: p }) => [signed(Number(p.upl ?? 0)), tone(p.upl)], true],
      ['Entrada', ({ position: p, market: m }) => level(p.level, m), true],
      ['Precio', ({ position: p, market: m }) => level(p.direction === 'BUY' ? m.bid : m.offer, m), true],
      ['Stop', ({ position: p, market: m }) => level(p.stopLevel, m), true],
      ['Objetivo', ({ position: p, market: m }) => level(p.profitLevel, m), true],
      ['', ({ position: p, market: m }) => button('Cerrar', () => {
        if (confirm(`¿Cerrar ${m.instrumentName} (${price(p.size)})?`)) app.act(() => app.backend.close(p.dealId));
      })],
    ], view.positions, 'Ninguna posición abierta.');
  }

  function countdown() {
    const left = candles.length ? candles.at(-1).t + RESOLUTIONS[resolution()] - api.now() : 0;
    const s = Math.floor(left / 1000);
    const two = (n) => String(n).padStart(2, '0');
    $('countdown').textContent = s > 0 ? `Vela cierra en ${s >= 3600 ? `${Math.floor(s / 3600)}:` : ''}${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : '';
  }

  async function search() {
    const term = $('search').value.trim();
    if (!term) return $('results').replaceChildren();
    try {
      const found = (await api.search(term)).filter((m) => Object.hasOwn(GROUPS, m.instrumentType)).slice(0, 12);
      $('results').replaceChildren(...(found.length ? found.map((m) => el('li', '', button(`${m.instrumentName} (${m.epic})`, () => {
        $('results').replaceChildren();
        $('search').value = '';
        app.setEpics([...app.config.epics, m.epic]);
        select(m.epic);
      }))) : [el('li', 'muted', 'Sin resultados. Las acciones no están admitidas.')]));
    } catch (e) {
      app.notify(`Búsqueda: ${describe(e)}`);
    }
  }

  $('search-form').onsubmit = (event) => { event.preventDefault(); search(); };
  $('defaults').onclick = () => { app.setEpics([...app.config.epics, ...DEFAULTS.epics]); refresh(); };
  $('list-toggle').onclick = () => {
    const { epics } = app.config;
    if (!epics.includes(selected)) return app.setEpics([...epics, selected]);
    const next = epics[epics.indexOf(selected) + 1] ?? epics.at(-2);
    app.setEpics(epics.filter((epic) => epic !== selected));
    if (next) return select(next);
    selected = undefined;
    reset();
    render();
  };
  $('timeframe').onchange = () => { reset(); refresh(); };
  $('zoom-in').onclick = () => chart.zoom(1 / 1.4);
  $('zoom-out').onclick = () => chart.zoom(1.4);
  document.querySelector(`[name=timeframe][value=${app.config.resolution}]`).checked = true;
  setInterval(countdown, 1000);
  setInterval(refresh, app.backend.remote ? 10000 : 5000);

  return { refresh, render() { render(); drawChart(); } };
}
