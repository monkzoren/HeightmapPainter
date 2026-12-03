export const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) =>
  root.querySelector(sel) as T;
export const $$ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) =>
  [...root.querySelectorAll(sel)] as T[];

export function h(html: string): HTMLElement {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild as HTMLElement;
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

let toastTimer = 0;
export function toast(msg: string, kind: 'ok' | 'err' = 'ok') {
  let el = document.getElementById('toast');
  if (!el) {
    el = h('<div id="toast" role="status" aria-live="polite"></div>');
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.className = `show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el!.classList.remove('show'), 1800);
}

export function relTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

/** Close a popup menu when clicking elsewhere. */
export function popup(menu: HTMLElement, anchor: HTMLElement, onClose?: () => void) {
  document.querySelectorAll('.menu.open').forEach(m => m !== menu && m.classList.remove('open'));
  menu.classList.add('open');
  const r = anchor.getBoundingClientRect();
  // open below the anchor, or above it when there is no room (e.g. the view bar)
  const below = window.innerHeight - r.bottom - 12;
  if (menu.offsetHeight > below && r.top > below) { menu.style.top = ''; menu.style.bottom = `${window.innerHeight - r.top + 6}px`; }
  else { menu.style.bottom = ''; menu.style.top = `${r.bottom + 6}px`; }
  const right = window.innerWidth - r.right;
  if (r.left + menu.offsetWidth > window.innerWidth - 8) { menu.style.left = ''; menu.style.right = `${right}px`; }
  else { menu.style.right = ''; menu.style.left = `${r.left}px`; }
  const close = (e: Event) => {
    if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
    if (e.type === 'pointerdown' && (menu.contains(e.target as Node) || anchor.contains(e.target as Node))) return;
    menu.classList.remove('open');
    window.removeEventListener('pointerdown', close, true);
    window.removeEventListener('keydown', close, true);
    onClose?.();
  };
  setTimeout(() => {
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('keydown', close, true);
  });
  return () => { menu.classList.remove('open'); window.removeEventListener('pointerdown', close, true); window.removeEventListener('keydown', close, true); };
}

/**
 * Lets a floating panel be moved by dragging the part matched by `handle` (not its buttons or
 * fields). The panel stays inside the window, and keeps its place while the page is open.
 */
export function makeMovable(panel: HTMLElement, handle: string) {
  if (panel.dataset.movable) return;
  panel.dataset.movable = '1';
  const place = (x: number, y: number) => {
    const r = panel.getBoundingClientRect();
    panel.style.left = `${Math.max(4, Math.min(window.innerWidth - r.width - 4, x))}px`;
    panel.style.top = `${Math.max(4, Math.min(window.innerHeight - 40, y))}px`;
    panel.style.right = 'auto';
  };
  panel.addEventListener('pointerdown', e => {
    const tg = e.target as HTMLElement, h = tg.closest(handle);
    if (e.button !== 0 || !h || !panel.contains(h) || tg.closest('button, input, select, a')) return;
    e.preventDefault();
    const r = panel.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
    const move = (ev: PointerEvent) => place(ev.clientX - dx, ev.clientY - dy);
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  // keep it reachable when the window gets smaller
  window.addEventListener('resize', () => { if (panel.style.left) { const r = panel.getBoundingClientRect(); place(r.left, r.top); } });
}
