// Utilidades de interfaz. El texto entra siempre como texto: los datos de la API nunca se interpretan como HTML.
export const $ = (id) => document.getElementById(id);
export const tone = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : '');
export const chosen = (name) => document.querySelector(`[name="${name}"]:checked`).value;

export const number = (n, digits = 2, options) => n.toLocaleString('es', {
  minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: 'always', ...options,
}).replace('-', '−');
export const signed = (n, digits) => number(n, digits, { signDisplay: 'exceptZero' });
export const price = (n, digits = String(n).split('.')[1]?.length ?? 0) => (n == null ? '—' : number(Number(n), digits));
export const dateTime = (t) => new Date(t).toLocaleString('es', { dateStyle: 'short', timeStyle: 'short' });

export function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

export function button(label, onclick, className) {
  return Object.assign(el('button', className, label), { type: 'button', onclick });
}

// columns: [título, fila => valor | [valor, clase], ¿numérica?]
export function table(target, columns, rows, empty) {
  const cell = (tag, content, numeric) => {
    const [value, className = ''] = [content].flat();
    return el(tag, `${numeric ? 'num ' : ''}${className}`.trim(), value ?? '—');
  };
  const none = el('td', 'muted', empty);
  none.colSpan = columns.length;
  target.replaceChildren(
    el('thead', '', el('tr', '', ...columns.map(([title, , numeric]) => cell('th', title, numeric)))),
    el('tbody', '', ...(rows.length
      ? rows.map((row) => el('tr', '', ...columns.map(([, value, numeric]) => cell('td', value(row), numeric))))
      : [el('tr', '', none)])));
}

export function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

export function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* sin espacio: no debe parar el bot */ }
}
