export const $ = (id) => document.getElementById(id);
export const signClass = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : '');
export const decimals = (n, digits = 2) =>
  n.toLocaleString('es', { minimumFractionDigits: digits, maximumFractionDigits: digits });

// Todo el texto entra con textContent: los datos de la API nunca se interpretan como HTML.
export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function row(cells) {
  const tr = el('tr');
  tr.append(...cells.map((c) => (Array.isArray(c) ? el('td', c[0], c[1]) : el('td', c))));
  return tr;
}

export function emptyRow(text) {
  const tr = row([text]);
  tr.firstChild.colSpan = 20;
  return tr;
}

export function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

export function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* sin espacio: no debe parar el bot */ }
}
