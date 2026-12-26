// Small helpers shared by the page's scripts.
export const matchId = new URLSearchParams(location.search).get('match') ?? 'demo';
export const matchApi = `/api/matches/${encodeURIComponent(matchId)}`;
export const $ = (id) => document.getElementById(id);

// Text is always set as text, never as HTML.
export function el(tag, { text, ...props } = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  if (text !== undefined) node.textContent = text;
  node.append(...children);
  return node;
}

export function table(caption, heads, rows) {
  const cells = ([name, note, ...figures]) => [el('th', { scope: 'row', text: name }, el('small', { text: note })), ...figures.map((text) => el('td', { text }))];
  return el('table', {}, el('caption', { className: 'sr', text: caption }),
    el('thead', {}, el('tr', {}, ...heads.map((text) => el('th', { scope: 'col', text })))),
    el('tbody', {}, ...rows.map((row) => el('tr', {}, ...cells(row)))));
}
