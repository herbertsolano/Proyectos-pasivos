// Vista Estrategia: ajustes del bot y prueba con histórico.
import { describe } from './api.js';
import { sparkline } from './chart.js';
import { LIMITS } from './engine.js';
import { daily, summarize, verdict } from './stats.js';
import { closedCandles, stressTest } from './strategy.js';
import { $, chosen, number, signed, table, tone } from './ui.js';

const PAGES = 3; // de 1000 velas: con una sola casi ningún instrumento llega a las operaciones que pide el veredicto
const MAX_GAP = 10 * 86400e3;
const VERDICTS = {
  few: ['Pocos datos', 'muted'], luck: ['Puede ser azar', 'muted'],
  fragile: ['Frágil', 'muted'], good: ['Supera el equilibrio', 'up'], bad: ['Pierde', 'down'],
};

const form = $('config');
for (const [name, [min, max]] of Object.entries(LIMITS)) Object.assign(form.elements[name], { min, max });
const fields = [...form.elements].filter((input) => input.name);

export function createSetup(app) {
  let tested = []; // última prueba, y el objetivo con que se hizo
  let { rr } = app.config;

  function render() {
    const { config, view } = app;
    for (const input of fields) if (input !== document.activeElement) input.value = config[input.name];
    $('config-fields').disabled = view.running;
    const { balance } = view.account.balance;
    const money = (pct) => `${number((balance * pct) / 100)} ${view.account.currency}`;
    const reset = new Date(new Date().setUTCHours(0, 0, 0, 0)).toLocaleTimeString('es', { timeStyle: 'short' });
    $('risk').textContent = `Con tu saldo de hoy: arriesga unos ${money(config.riskPct)} por operación, hasta ${config.maxPositions} a la vez, y deja de abrir si pierde unos ${money(config.dailyLossPct)} en el día o ${money(config.weeklyLossPct)} en la semana. Tras ${config.maxLosses} pérdidas seguidas descansa 24 horas.`;
    $('brake').textContent = view.brake ? `En pausa por ${view.brake}.` : '';
    $('schedule').textContent = `Hoy lleva ${view.trades} de ${config.maxTrades} operaciones; el día empieza a las ${reset}. ${config.openFrom === config.openTo
      ? 'Abre a cualquier hora: para limitarlo, pon horas distintas.'
      : `Solo abre de ${config.openFrom} a ${config.openTo} (${config.timeZone}); lo ya abierto sigue con su stop y su objetivo.`}`;
  }

  // Si no hay más historia, o llega con un hueco, se prueba con lo que haya.
  async function history(epic, resolution) {
    const { api } = app.backend;
    let candles = await api.prices(epic, resolution, 1000);
    for (let page = 1; page < PAGES && candles.length; page++) {
      const [first] = candles;
      const older = (await api.prices(epic, resolution, 1000, first.t - 1000).catch(() => [])).filter((c) => c.t < first.t);
      if (!older.length || first.t - older.at(-1).t > MAX_GAP) break;
      candles = [...older, ...candles];
    }
    return closedCandles(candles, resolution, api.now());
  }

  async function run() {
    if (!form.reportValidity()) return;
    const config = { ...app.config };
    tested = [];
    rr = config.rr;
    $('backtest').disabled = true;
    for (const [i, epic] of config.epics.entries()) {
      $('bt-status').textContent = `Probando ${epic} (${i + 1} de ${config.epics.length})…`;
      try {
        const candles = await history(epic, config.resolution);
        if (!candles.length) throw new Error('Sin datos.');
        const overnight = (await app.backend.api.market(epic).catch(() => null))?.instrument?.overnightFee;
        const cases = stressTest(candles, { ...config, overnight });
        tested.push({ epic, since: candles[0].t, cases, noFee: !overnight, ...cases[0] });
      } catch (e) {
        tested.push({ epic, error: describe(e) });
      }
      show();
    }
    const noFee = tested.filter((r) => r.noFee).map((r) => r.epic);
    $('bt-status').textContent = !config.epics.length ? 'Añade instrumentos en Mercado.'
      : noFee.length ? `Sin tasa nocturna publicada: ${noFee.join(', ')}.` : '';
    $('backtest').disabled = false;
  }

  // Todas las operaciones juntas dicen más de la estrategia que las pocas de cada instrumento.
  function total() {
    const rows = tested.filter((r) => r.trades);
    if (!rows.length) return null;
    const cases = rows[0].cases.map(({ name }, i) => ({
      name, winners: rows.filter((r) => r.cases[i].net > 0).length, of: rows.length,
      ...summarize(rows.flatMap((r) => r.cases[i].curve).sort((x, y) => x.at - y.at)),
    }));
    return { epic: 'Todos', cases, amounts: daily(cases[0].curve), since: Math.min(...rows.map((r) => r.since)), ...cases[0] };
  }

  const result = ['Resultado', (r) => (r.trades ? [`${signed(r.net, 1)} R`, tone(r.net)] : null), true];
  const judge = ({ trades, amounts, curve, cases }) => (trades ? VERDICTS[verdict(amounts ?? curve.map((p) => p.amount), cases)] : null);

  function show() {
    const all = total();
    const empty = `Pulsa «Probar con histórico» para ver cómo habría ido con las últimas ${PAGES * 1000} velas de cada instrumento.`;
    if (chosen('bt-view') === 'stress') {
      return table($('bt-rows'), [
        ['Caso', (r) => r.name], result,
        ['Media por operación', (r) => (r.trades ? [`${signed(r.net / r.trades)} R`, tone(r.net)] : null), true],
        ['Operaciones', (r) => r.trades, true],
        ['Peor caída', (r) => (r.trades ? `${number(r.drawdown, 1)} R` : null), true],
        ['Instrumentos que ganan', (r) => `${r.winners} de ${r.of}`, true],
      ], all?.cases ?? [], empty);
    }
    table($('bt-rows'), [
      ['Instrumento', (r) => r.epic],
      ['Veredicto', judge],
      ['Evolución', (r) => (r.error ? [r.error, 'down'] : r.trades ? sparkline(r.curve.map((p) => p.value)) : 'Sin señales')],
      result,
      ['Casos que gana', (r) => (r.trades ? `${r.cases.slice(1).filter((c) => c.net > 0).length} de ${r.cases.length - 1}` : null), true],
      ['Operaciones', (r) => r.trades, true],
      [`Aciertos (mínimo ${number(100 / (1 + rr), 0)} %)`, (r) => (r.trades ? `${number(r.winRate, 0)} %` : null), true],
      ['Peor caída', (r) => (r.trades ? `${number(r.drawdown, 1)} R` : null), true],
      ['Desde', (r) => (r.since ? new Date(r.since).toLocaleDateString('es') : null), true],
    ], tested.length > 1 && all ? [all, ...tested] : tested, empty);
  }

  form.oninput = ({ target }) => app.setConfig({ [target.name]: target.type === 'number' ? Number(target.value) : target.value });
  form.onsubmit = (event) => event.preventDefault();
  $('backtest').onclick = run;
  $('bt-view').onchange = show;
  $('mode-hint').textContent = app.backend.remote
    ? 'El bot sigue funcionando en Cloudflare aunque cierres esta página.'
    : 'El bot opera mientras esta pestaña esté abierta y el equipo encendido. El stop y el objetivo quedan en Capital.com aunque la cierres.';
  show();

  // Un formulario oculto no puede señalar sus errores: primero se muestra la vista.
  function valid() {
    if (form.checkValidity()) return true;
    location.hash = 'estrategia';
    setTimeout(() => form.reportValidity(), 50);
    return false;
  }
  return { render, valid };
}
