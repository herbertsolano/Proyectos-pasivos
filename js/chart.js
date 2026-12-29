// Gráficos SVG: velas, resultado acumulado y miniaturas. Ratón, táctil y teclado.
import { dateTime, number, price, signed } from './ui.js';

const AXIS = 64; // ancho del eje de precios, a la derecha
const FOOT = 22; // alto del eje de tiempo
const TAG = 18;
const RSI_HEIGHT = 96;
const FREE = 84; // hueco a la derecha de la última vela, para los nombres de los niveles
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  node.append(...children);
  return node;
}

const tag = (x, y, text, className) => svg('g', { class: `tag ${className}`, transform: `translate(${x} ${y})` },
  svg('rect', { y: -TAG / 2, width: AXIS, height: TAG }), svg('text', { x: 6, y: 4 }, text));

// Rejilla y etiquetas de un panel. Devuelve la conversión entre valor y píxel.
function axis(root, { top, bottom, right, min, max, digits = 0, at, zero }) {
  const raw = (max - min) / Math.max(2, (bottom - top) / 52);
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw);
  const ticks = at ?? [];
  if (!at) for (let i = Math.ceil(min / step); i * step <= max; i++) ticks.push(i * step || 0);
  const shown = Math.max(digits, Math.ceil(-Math.log10(step) - 1e-9), 0);
  const y = (v) => top + ((max - v) / (max - min)) * (bottom - top);
  for (const t of ticks) {
    root.append(
      svg('path', { d: `M0 ${y(t)}H${right}`, class: zero && t === 0 ? 'zero' : 'grid' }),
      svg('text', { x: right + 6, y: y(t) + 4, class: 'tick' }, number(t, at ? 0 : shown)));
  }
  return { y, value: (py) => max - ((py - top) / (bottom - top)) * (max - min) };
}

function crosshair(root, right, bottom) {
  const hair = svg('path', { class: 'hair' });
  const group = svg('g', { visibility: 'hidden' }, hair);
  root.append(group);
  return {
    move(x, y, value, time) {
      const label = svg('text', { x: clamp(x, 48, right - 48), y: bottom + 15, 'text-anchor': 'middle', class: 'time' }, time);
      hair.setAttribute('d', `M${x} 0V${bottom}M0 ${y}H${right}`);
      group.replaceChildren(hair, tag(right, y, value, 'cursor'), label);
      group.setAttribute('visibility', 'visible');
    },
    hide: () => group.setAttribute('visibility', 'hidden'),
  };
}

function canvas(container, draw) {
  const root = svg('svg', { tabindex: 0, role: 'img' });
  container.replaceChildren(root);
  new ResizeObserver(draw).observe(container);
  return root;
}

// data: { candles, lines, signals, trades, rsi, digits, bid, label }. onCursor recibe el índice de la vela señalada.
export function priceChart(container, onCursor) {
  const root = canvas(container, () => draw());
  const pointers = new Map();
  let data = null;
  let view = null; // geometría del último dibujo
  let size = 8; // píxeles por vela
  let offset = null; // velas ocultas por la derecha
  let cursor = null; // { index, y }
  const fit = (px, right) => clamp(px, Math.max(2.5, right / (data.candles.length + 30)), right / 20);

  function draw() {
    const [width, height] = [container.clientWidth, container.clientHeight];
    root.replaceChildren();
    if (!data?.candles.length || width < 150 || height < 120) return;
    const { candles, lines, signals, trades, rsi, digits, bid } = data;
    const right = width - AXIS;
    const bottom = height - FOOT;
    const floor = rsi ? bottom - RSI_HEIGHT : bottom;
    const step = size = fit(size, right);
    const count = right / step;
    offset = clamp(offset ?? -Infinity, -FREE / step, candles.length - 10);
    const first = candles.length - offset - count;
    const x = (i) => (i - first + 0.5) * step;
    const from = Math.max(0, Math.floor(first));
    const visible = candles.slice(from, Math.ceil(first + count));

    let min = Math.min(...visible.map((c) => c.low.bid));
    let max = Math.max(...visible.map((c) => c.high.bid));
    const reach = (max - min) * 1.2; // un stop muy lejano no debe aplastar las velas
    for (const level of trades.flatMap((t) => [t.entry, t.stop, t.target])) {
      if (level > min - reach && level < max + reach) [min, max] = [Math.min(min, level), Math.max(max, level)];
    }
    const margin = (max - min || max * 0.001 || 1) * 0.07;
    const { y, value } = axis(root, { top: 0, bottom: floor, right, min: min - margin, max: max + margin, digits });
    const plot = svg('g', { 'clip-path': 'url(#plot)' });
    root.append(svg('clipPath', { id: 'plot' }, svg('rect', { width: right, height: floor })), plot);

    const tags = [{ at: bid, className: 'last' }];
    for (const { entry, stop, target, opened, name } of trades) {
      const start = clamp(x(candles.findLastIndex((c) => c.t <= opened)), 0, right - step);
      for (const [level, className, label] of [[target, 'target', 'Objetivo'], [stop, 'stop', 'Stop'], [entry, 'entry', name]]) {
        if (level == null) continue;
        if (level !== entry) plot.append(svg('rect', { x: start, width: right - start, y: Math.min(y(level), y(entry)), height: Math.abs(y(level) - y(entry)), class: `zone ${className}` }));
        plot.append(svg('path', { d: `M${start} ${y(level)}H${right}`, class: `level ${className}` }),
          svg('text', { x: right - 6, y: y(level) - 5, 'text-anchor': 'end', class: 'halo' }, label));
        tags.push({ at: level, className });
      }
    }

    // Vela alcista hueca y bajista rellena: se distinguen también sin color.
    const body = Math.max(1, Math.round(step * 0.68));
    const paths = { up: '', down: '' };
    visible.forEach(({ open, high, low, close }, k) => {
      const [cx, top, base] = [x(from + k), y(Math.max(open.bid, close.bid)), y(Math.min(open.bid, close.bid))];
      paths[close.bid >= open.bid ? 'up' : 'down'] += `M${cx} ${y(high.bid)}V${top}M${cx} ${base}V${y(low.bid)}M${cx - body / 2} ${top}h${body}V${Math.max(base, top + 1)}h${-body}z`;
    });
    for (const side of ['up', 'down']) plot.append(svg('path', { d: paths[side], class: `candles ${side}` }));

    const trace = (values, scale) => visible.reduce((d, _, k) => {
      const v = values[from + k];
      return v == null ? d : `${d}${d ? 'L' : 'M'}${x(from + k)} ${scale(v)}`;
    }, '');
    for (const { values, className } of lines) plot.append(svg('path', { d: trace(values, y), class: `trace ${className}` }));

    const marks = { up: '', down: '' };
    visible.forEach(({ high, low }, k) => {
      const side = signals[from + k]?.side;
      if (side === 'BUY') marks.up += `M${x(from + k)} ${y(low.bid) + 6}l5 9h-10z`;
      if (side === 'SELL') marks.down += `M${x(from + k)} ${y(high.bid) - 6}l5 -9h-10z`;
    });
    for (const side of ['up', 'down']) plot.append(svg('path', { d: marks[side], class: `signal ${side}` }));

    if (rsi) {
      const scale = axis(root, { top: floor + 12, bottom: bottom - 6, right, min: 0, max: 100, at: [30, 70] });
      root.append(svg('path', { d: `M0 ${floor}H${width}`, class: 'zero' }), svg('path', { d: trace(rsi, scale.y), class: 'trace fast' }));
    }

    const every = Math.ceil(90 / step);
    let day = '';
    for (let i = Math.ceil(from / every) * every; i < from + visible.length; i += every) {
      const date = new Date(candles[i].t);
      const today = date.toLocaleDateString('es', { day: 'numeric', month: 'short' });
      const text = today === day ? date.toLocaleTimeString('es', { timeStyle: 'short' }) : today;
      day = today;
      if (x(i) > 24 && x(i) < right - 20) root.append(svg('text', { x: x(i), y: bottom + 15, 'text-anchor': 'middle' }, text));
    }

    // Las etiquetas del eje se separan para no taparse.
    let previous = -Infinity;
    for (const t of tags.map((t) => ({ ...t, y: y(t.at) })).filter((t) => t.y >= 0 && t.y <= floor).sort((a, b) => a.y - b.y)) {
      previous = Math.max(t.y, previous + TAG + 1);
      for (const tick of root.querySelectorAll('.tick')) if (Math.abs(tick.getAttribute('y') - 4 - previous) < TAG) tick.remove();
      root.append(tag(right, previous, price(t.at, digits), t.className));
      if (t.className === 'last') plot.append(svg('path', { d: `M0 ${t.y}H${right}`, class: 'level last' }));
    }

    root.setAttribute('viewBox', `0 0 ${width} ${height}`);
    root.setAttribute('aria-label', `${data.label}. Flechas para recorrer las velas, + y − para ampliar o reducir.`);
    view = { x, y, value, step, count, first, right, floor, hair: crosshair(root, right, bottom) };
    point();
  }

  function point() {
    if (cursor) {
      const index = cursor.index = clamp(cursor.index, 0, data.candles.length - 1);
      const y = cursor.y ?? view.y(data.candles[index].close.bid);
      view.hair.move(view.x(index), y, price(view.value(y), data.digits), dateTime(data.candles[index].t));
    } else view?.hair.hide();
    onCursor(cursor?.index ?? data.candles.length - 1);
  }

  const place = (event) => {
    const box = root.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  const zoom = (factor, px = view.right) => {
    size = fit(size / factor, view.right);
    offset += (view.count - view.right / size) * (1 - px / view.right); // se amplía alrededor del puntero
    draw();
  };

  const aim = ({ x, y }) => {
    cursor = x < view.right && y < view.floor ? { index: Math.floor(x / view.step + view.first), y } : null;
  };

  root.onpointerdown = (event) => {
    if (!view) return;
    root.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, place(event));
    aim(place(event));
    point();
  };
  root.onpointermove = (event) => {
    if (!view) return;
    const now = place(event);
    const before = pointers.get(event.pointerId);
    if (before) {
      const other = [...pointers].find(([id]) => id !== event.pointerId)?.[1];
      pointers.set(event.pointerId, now);
      if (other) return zoom(Math.max(10, Math.abs(before.x - other.x)) / Math.max(10, Math.abs(now.x - other.x)), (now.x + other.x) / 2);
      offset += (now.x - before.x) / view.step;
    }
    aim(now);
    if (before) draw(); else point();
  };
  root.onpointerup = root.onpointercancel = (event) => pointers.delete(event.pointerId);
  root.onpointerleave = root.onblur = (event) => {
    if (!view || event.pointerType === 'touch') return; // al levantar el dedo se conserva la vela señalada
    cursor = null;
    point();
  };
  root.addEventListener('wheel', (event) => {
    if (!view) return;
    event.preventDefault();
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      offset -= event.deltaX / view.step;
      draw();
    } else zoom(event.deltaY > 0 ? 1.12 : 1 / 1.12, place(event).x);
  }, { passive: false });
  root.onkeydown = (event) => {
    const move = { ArrowLeft: -1, ArrowRight: 1, PageUp: -20, PageDown: 20 }[event.key];
    const factor = { '+': 1 / 1.3, '-': 1.3 }[event.key];
    if (!view || (!move && !factor)) return;
    event.preventDefault();
    if (factor) return zoom(factor);
    cursor = { index: clamp((cursor?.index ?? data.candles.length) + move, 0, data.candles.length - 1) };
    if (cursor.index < view.first + 1) offset += view.first + 1 - cursor.index;
    if (cursor.index > view.first + view.count - 1) offset -= cursor.index - view.first - view.count + 1;
    draw();
  };

  return {
    zoom: (factor) => view && zoom(factor),
    set(next, reset) {
      if (reset) [size, offset, cursor, view] = [8, null, null, null];
      data = next;
      draw();
    },
  };
}

// Línea escalonada del resultado acumulado.
export function curveChart(container) {
  const root = canvas(container, () => draw());
  let data = null;
  let points = [];
  let move = null;
  let index = 0;

  function draw() {
    const [width, height] = [container.clientWidth, container.clientHeight];
    root.replaceChildren();
    if (!data?.curve.length || width < 150) return;
    const { curve, from, to, currency } = data;
    const [right, bottom] = [width - AXIS, height - FOOT];
    points = [{ at: from, value: 0 }, ...curve];
    const values = points.map((p) => p.value);
    const [min, max] = [Math.min(0, ...values), Math.max(0, ...values)];
    const margin = (max - min || 1) * 0.08;
    const { y } = axis(root, { top: 0, bottom, right, min: min - margin, max: max + margin, zero: true });
    const x = (t) => ((t - from) / (to - from)) * right;
    const steps = Math.max(4, Math.floor(right / 130));
    for (let i = 1; i < steps; i++) {
      const t = from + ((to - from) * i) / steps;
      root.append(svg('text', { x: x(t), y: bottom + 15, 'text-anchor': 'middle' }, new Date(t).toLocaleDateString('es', { day: 'numeric', month: 'short' })));
    }
    const path = curve.reduce((d, p) => `${d}H${x(p.at)}V${y(p.value)}`, `M0 ${y(0)}`);
    const last = points.at(-1);
    root.append(svg('path', { d: `${path}H${right}`, class: 'trace fast' }), tag(right, y(last.value), number(last.value), 'last'));
    const info = svg('text', { x: 8, y: 16, class: 'halo' });
    root.append(info);
    const hair = crosshair(root, right, bottom);
    move = (i) => {
      index = clamp(i, 0, points.length - 1);
      const p = points[index];
      hair.move(x(p.at), y(p.value), number(p.value), dateTime(p.at));
      info.textContent = p.amount === undefined ? '' : `${p.name || 'Movimiento'}: ${signed(p.amount)} ${currency}`;
    };
    root.onpointermove = root.onpointerdown = (event) => {
      const t = from + ((event.clientX - root.getBoundingClientRect().left) / right) * (to - from);
      move(points.reduce((best, p, i) => (Math.abs(p.at - t) < Math.abs(points[best].at - t) ? i : best), 0));
    };
    root.onpointerleave = root.onblur = () => { hair.hide(); info.textContent = ''; };
    root.setAttribute('viewBox', `0 0 ${width} ${height}`);
    root.setAttribute('aria-label', `Resultado acumulado: ${number(last.value)} ${currency}. Flechas para recorrerlo.`);
    index = points.length;
  }
  root.onkeydown = (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step || !move) return;
    event.preventDefault();
    move(index + step);
  };

  return { set(next) { data = next; draw(); } };
}

export function sparkline(values) {
  const [w, h] = [96, 22];
  const [min, max] = [Math.min(0, ...values), Math.max(0, ...values)];
  const y = (v) => 1 + ((max - v) / (max - min || 1)) * (h - 2);
  const d = values.map((v, i) => `L${((i + 1) / values.length) * w} ${y(v)}`).join('');
  return svg('svg', { class: 'spark', viewBox: `0 0 ${w} ${h}`, width: w, height: h, 'aria-hidden': true },
    svg('path', { d: `M0 ${y(0)}H${w}`, class: 'zero' }), svg('path', { d: `M0 ${y(0)}${d}`, class: 'trace fast' }));
}
