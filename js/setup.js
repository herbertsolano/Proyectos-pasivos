// Vista Estrategia: ajustes del bot y prueba con histórico.
import { describe } from './api.js';
import { sparkline } from './chart.js';
import { LIMITS } from './engine.js';
import { backtest, closedCandles } from './strategy.js';
import { $, number, signed, table, tone } from './ui.js';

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
    $('risk').textContent = `Con tu saldo de hoy: arriesga unos ${money(config.riskPct)} por operación, hasta ${config.maxPositions} a la vez, y deja de abrir si pierde unos ${money(config.dailyLossPct)} en el día.`;
  }

  async function run() {
    if (!form.reportValidity()) return;
    const config = { ...app.config };
    const rows = [];
    $('backtest').disabled = true;
    for (const [i, epic] of config.epics.entries()) {
      $('bt-status').textContent = `Probando ${epic} (${i + 1} de ${config.epics.length})…`;
      try {
        const { api } = app.backend;
        const candles = closedCandles(await api.prices(epic, config.resolution, 1000), config.resolution, api.now());
        if (!candles.length) throw new Error('Sin datos.');
        rows.push({ epic, since: candles[0].t, ...backtest(candles, config) });
      } catch (e) {
        rows.push({ epic, error: describe(e) });
      }
      show(rows);
    }
    $('bt-status').textContent = config.epics.length ? '' : 'Añade instrumentos en Mercado.';
    $('backtest').disabled = false;
  }

  const show = (rows) => table($('bt-rows'), [
    ['Instrumento', (r) => r.epic],
    ['Evolución', (r) => (r.error ? [r.error, 'down'] : r.trades ? sparkline(r.curve.map((p) => p.value)) : 'Sin señales')],
    ['Resultado', (r) => (r.trades ? [`${signed(r.net, 1)} R`, tone(r.net)] : null), true],
    ['Operaciones', (r) => r.trades, true],
    ['Aciertos', (r) => (r.trades ? `${number(r.winRate, 0)} %` : null), true],
    ['Peor caída', (r) => (r.trades ? `${number(r.drawdown, 1)} R` : null), true],
    ['Factor de beneficio', (r) => (r.profitFactor == null ? null : number(r.profitFactor)), true],
    ['Desde', (r) => (r.since ? new Date(r.since).toLocaleDateString('es') : null), true],
  ], rows, 'Pulsa «Probar con histórico» para ver cómo habría ido con las últimas 1000 velas de cada instrumento.');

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
