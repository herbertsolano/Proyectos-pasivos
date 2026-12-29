// Vista Estrategia: ajustes del bot y prueba con histórico.
import { describe } from './api.js';
import { sparkline } from './chart.js';
import { LIMITS } from './engine.js';
import { daily, summarize, verdict } from './stats.js';
import { backtest, closedCandles } from './strategy.js';
import { $, number, signed, table, tone } from './ui.js';

const PAGES = 3; // de 1000 velas: con una sola casi ningún instrumento llega a las operaciones que pide el veredicto
const MAX_GAP = 10 * 86400e3;
const VERDICTS = {
  few: ['Pocos datos', 'muted'], luck: ['Puede ser azar', 'muted'],
  good: ['Supera el equilibrio', 'up'], bad: ['Pierde', 'down'],
};

const form = $('config');
for (const [name, [min, max]] of Object.entries(LIMITS)) Object.assign(form.elements[name], { min, max });
const fields = [...form.elements].filter((input) => input.name);

export function createSetup(app) {
  function render() {
    const { config, view } = app;
    for (const input of fields) if (input !== document.activeElement) input.value = config[input.name];
    $('config-fields').disabled = view.running;
    const { balance } = view.account.balance;
    const money = (pct) => `${number((balance * pct) / 100)} ${view.account.currency}`;
    const reset = new Date(new Date().setUTCHours(0, 0, 0, 0)).toLocaleTimeString('es', { timeStyle: 'short' });
    $('risk').textContent = `Con tu saldo de hoy: arriesga unos ${money(config.riskPct)} por operación, hasta ${config.maxPositions} a la vez, y deja de abrir si pierde unos ${money(config.dailyLossPct)} en el día.`;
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
    const rows = [];
    $('backtest').disabled = true;
    for (const [i, epic] of config.epics.entries()) {
      $('bt-status').textContent = `Probando ${epic} (${i + 1} de ${config.epics.length})…`;
      try {
        const candles = await history(epic, config.resolution);
        if (!candles.length) throw new Error('Sin datos.');
        rows.push({ epic, since: candles[0].t, ...backtest(candles, config) });
      } catch (e) {
        rows.push({ epic, error: describe(e) });
      }
      show(rows, config.rr);
    }
    $('bt-status').textContent = config.epics.length ? '' : 'Añade instrumentos en Mercado.';
    $('backtest').disabled = false;
  }

  // Todas las operaciones juntas dicen más de la estrategia que las pocas de cada instrumento.
  function withTotal(rows) {
    const tested = rows.filter((r) => r.trades);
    if (tested.length < 2) return rows;
    const trades = tested.flatMap((r) => r.curve.map((p) => ({ ...p, kind: 'trade' }))).sort((a, b) => a.at - b.at);
    return [{ epic: 'Todos', amounts: daily(trades), since: Math.min(...tested.map((r) => r.since)), ...summarize(trades) }, ...rows];
  }

  const show = (rows, rr) => table($('bt-rows'), [
    ['Instrumento', (r) => r.epic],
    ['Veredicto', (r) => (r.trades ? VERDICTS[verdict(r.amounts ?? r.curve.map((p) => p.amount))] : null)],
    ['Evolución', (r) => (r.error ? [r.error, 'down'] : r.trades ? sparkline(r.curve.map((p) => p.value)) : 'Sin señales')],
    ['Resultado', (r) => (r.trades ? [`${signed(r.net, 1)} R`, tone(r.net)] : null), true],
    ['Operaciones', (r) => r.trades, true],
    [`Aciertos${rr ? ` (mínimo ${number(100 / (1 + rr), 0)} %)` : ''}`, (r) => (r.trades ? `${number(r.winRate, 0)} %` : null), true],
    ['Peor caída', (r) => (r.trades ? `${number(r.drawdown, 1)} R` : null), true],
    ['Factor de beneficio', (r) => (r.profitFactor == null ? null : number(r.profitFactor)), true],
    ['Desde', (r) => (r.since ? new Date(r.since).toLocaleDateString('es') : null), true],
  ], withTotal(rows), `Pulsa «Probar con histórico» para ver cómo habría ido con las últimas ${PAGES * 1000} velas de cada instrumento.`);

  form.oninput = ({ target }) => app.setConfig({ [target.name]: target.type === 'number' ? Number(target.value) : target.value });
  form.onsubmit = (event) => event.preventDefault();
  $('backtest').onclick = run;
  $('mode-hint').textContent = app.backend.remote
    ? 'El bot sigue funcionando en Cloudflare aunque cierres esta página.'
    : 'El bot opera mientras esta pestaña esté abierta y el equipo encendido. El stop y el objetivo quedan en Capital.com aunque la cierres.';
  show([]);

  // Un formulario oculto no puede señalar sus errores: primero se muestra la vista.
  function valid() {
    if (form.checkValidity()) return true;
    location.hash = 'estrategia';
    setTimeout(() => form.reportValidity(), 50);
    return false;
  }
  return { render, valid };
}
