// Línea escalonada del resultado acumulado, con cursor para ratón, táctil y teclado.
import { decimals, el } from './ui.js';

const NS = 'http://www.w3.org/2000/svg';
const PAD = { top: 16, right: 16, bottom: 26, left: 60 };
const HEIGHT = 220;

function svg(tag, attrs, text) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

function niceTicks(min, max) {
  const raw = (max - min || 1) / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw);
  const ticks = [];
  for (let i = Math.floor(min / step); i <= Math.ceil(max / step); i++) ticks.push(i * step);
  return { ticks, digits: step < 0.1 ? 2 : step < 1 ? 1 : 0 };
}

export function drawChart(container, curve, from, to, currency) {
  const width = container.clientWidth;
  if (!width) return;
  const points = [{ at: from, value: 0 }, ...curve];
  const values = points.map((p) => p.value);
  const { ticks, digits } = niceTicks(Math.min(0, ...values), Math.max(0, ...values));
  const [lo, hi] = [ticks[0], ticks.at(-1)];
  const x = (t) => PAD.left + ((t - from) / (to - from)) * (width - PAD.left - PAD.right);
  const y = (v) => PAD.top + ((hi - v) / (hi - lo)) * (HEIGHT - PAD.top - PAD.bottom);
  const last = points.at(-1);

  const root = svg('svg', {
    width, height: HEIGHT, tabindex: 0, role: 'img',
    'aria-label': `Resultado acumulado: ${decimals(last.value)} ${currency}. Usa las flechas para recorrerlo.`,
  });
  for (const t of ticks) {
    root.append(
      svg('line', { x1: PAD.left, x2: width - PAD.right, y1: y(t), y2: y(t), class: t === 0 ? 'zero' : 'grid' }),
      svg('text', { x: PAD.left - 8, y: y(t) + 4, 'text-anchor': 'end' }, decimals(t, digits)));
  }
  const labels = width < 500 ? 3 : 5;
  for (let i = 0; i < labels; i++) {
    const t = from + ((to - from) * i) / (labels - 1);
    root.append(svg('text', {
      x: x(t), y: HEIGHT - 6, 'text-anchor': i === 0 ? 'start' : i === labels - 1 ? 'end' : 'middle',
    }, new Date(t).toLocaleDateString('es', { day: 'numeric', month: 'short' })));
  }
  let path = `M${x(from)} ${y(0)}`;
  for (const p of curve) path += `H${x(p.at)}V${y(p.value)}`;
  root.append(svg('path', { d: `${path}H${x(to)}`, class: 'series' }));
  root.append(svg('circle', { cx: x(to), cy: y(last.value), r: 4, class: 'dot' }));

  const cursor = svg('g', { visibility: 'hidden' });
  const hair = svg('line', { y1: PAD.top, y2: HEIGHT - PAD.bottom, class: 'hair' });
  const dot = svg('circle', { r: 5, class: 'dot' });
  cursor.append(hair, dot);
  root.append(cursor);
  const tip = el('div', undefined, 'tip');
  tip.hidden = true;

  let index = points.length - 1;
  const show = (i) => {
    index = Math.max(0, Math.min(points.length - 1, i));
    const p = points[index];
    cursor.setAttribute('visibility', 'visible');
    hair.setAttribute('x1', x(p.at));
    hair.setAttribute('x2', x(p.at));
    dot.setAttribute('cx', x(p.at));
    dot.setAttribute('cy', y(p.value));
    tip.replaceChildren(el('strong', `${decimals(p.value)} ${currency}`));
    if (p.amount !== undefined) {
      tip.append(el('span', `Movimiento: ${p.amount > 0 ? '+' : ''}${decimals(p.amount)}`));
    }
    tip.append(el('span', new Date(p.at).toLocaleString('es', { dateStyle: 'short', timeStyle: 'short' })));
    tip.hidden = false;
    tip.style.left = `${Math.max(0, Math.min(width - tip.offsetWidth, x(p.at) - tip.offsetWidth / 2))}px`;
  };
  const hide = () => {
    cursor.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  };
  root.onpointermove = root.onpointerdown = (event) => {
    const mouse = event.clientX - root.getBoundingClientRect().left;
    let nearest = 0;
    points.forEach((p, i) => {
      if (Math.abs(x(p.at) - mouse) < Math.abs(x(points[nearest].at) - mouse)) nearest = i;
    });
    show(nearest);
  };
  root.onpointerleave = root.onblur = hide;
  root.onfocus = () => show(index);
  root.onkeydown = (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    show(index + step);
  };
  container.replaceChildren(root, tip);
}
