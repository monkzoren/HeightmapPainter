// Project history strip (bottom edge) and the full gallery.

import type { App } from '../app';
import type { ProjectMeta } from '../platform';
import { icon } from './icons';
import { openNewTerrain } from './dialogs';
import { $, esc, relTime } from './dom';

export class Library {
  private urls = new Map<string, string>();
  private versions = new Map<string, number>();
  private query = '';
  private gQuery = '';

  constructor(private app: App) {
    $('#strip-search').addEventListener('input', e => { this.query = (e.target as HTMLInputElement).value.trim().toLowerCase(); this.refresh(); });
    $('#strip').addEventListener('click', e => this.onCardClick(e, false));
    $('#strip').addEventListener('wheel', e => { const s = $('#strip'); if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { s.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
    const g = $('#gallery-host');
    g.innerHTML = `<div class="gallery">
      <header>
        <h2>Projects</h2>
        <div class="search">${icon('search', 16)}<input id="gallery-search" type="search" placeholder="Search by name, size…" aria-label="Search projects"></div>
        <span class="count" id="gallery-count"></span>
        <button class="pill-btn" id="gallery-new">${icon('plus', 14)} New terrain</button>
        <button class="icon-btn" id="gallery-close" title="Close (Esc)">${icon('close')}</button>
      </header>
      <div class="grid-scroll"><div class="grid" id="gallery-grid"></div><p class="empty-msg">No projects yet. Create a terrain or open a heightmap – it is saved here automatically.</p></div>
    </div>`;
    $('#gallery-close').addEventListener('click', () => this.showGallery(false));
    $('#gallery-new').addEventListener('click', () => { this.showGallery(false); openNewTerrain(app); });
    $('#gallery-search').addEventListener('input', e => { this.gQuery = (e.target as HTMLInputElement).value.trim().toLowerCase(); this.renderGallery(); });
    $('#gallery-grid').addEventListener('click', e => this.onCardClick(e, true));
  }

  private match(m: ProjectMeta, q: string) {
    if (!q) return true;
    return `${m.title} ${m.width}x${m.height} ${m.width}×${m.height} ${new Date(m.updated).toLocaleDateString()}`.toLowerCase().includes(q);
  }

  thumbChanged(id: string) {
    const u = this.urls.get(id);
    if (u) URL.revokeObjectURL(u);
    this.urls.delete(id);
    this.versions.set(id, (this.versions.get(id) ?? 0) + 1);
  }

  private async thumb(id: string, img: HTMLImageElement) {
    let u = this.urls.get(id);
    if (!u) {
      const b = await this.app.p.readProjectFile(id, 'thumb.jpg');
      if (!b) return;
      u = URL.createObjectURL(new Blob([b], { type: 'image/jpeg' }));
      this.urls.set(id, u);
    }
    img.src = u;
  }

  private card(m: ProjectMeta, big: boolean) {
    const active = this.app.t?.id === m.id;
    return `<button class="snap-card ${big ? 'big' : 'compact'}${active ? ' active' : ''}" data-id="${m.id}" title="${esc(m.title)}">
      <img alt="" data-thumb="${m.id}">
      ${big ? `<span class="meta"><span class="t">${esc(m.title)}</span><span class="s">${m.width} × ${m.height} · ${m.layers} layer${m.layers === 1 ? '' : 's'} · ${relTime(m.updated)}</span></span>
      <span class="card-actions">
        ${this.app.p.native ? `<span class="mini" data-act="reveal" title="Show in folder">${icon('reveal', 14)}</span>` : ''}
        <span class="mini danger" data-act="delete" title="Delete">${icon('trash', 14)}</span>
      </span>` : `<span class="t">${esc(m.title)}</span>`}
    </button>`;
  }

  refresh() {
    const list = this.app.projects.filter(m => this.match(m, this.query));
    const strip = $('#strip');
    strip.innerHTML = list.length ? list.map(m => this.card(m, false)).join('') : `<p class="strip-empty">${this.query ? 'No matches' : 'Your terrains will appear here.'}</p>`;
    strip.querySelectorAll<HTMLImageElement>('img[data-thumb]').forEach(img => void this.thumb(img.dataset.thumb!, img));
    $('#history-count').textContent = this.app.projects.length ? String(this.app.projects.length) : '';
    if (document.body.classList.contains('show-gallery')) this.renderGallery();
  }

  private renderGallery() {
    const list = this.app.projects.filter(m => this.match(m, this.gQuery));
    const grid = $('#gallery-grid');
    grid.innerHTML = list.map(m => this.card(m, true)).join('');
    grid.querySelectorAll<HTMLImageElement>('img[data-thumb]').forEach(img => void this.thumb(img.dataset.thumb!, img));
    $('#gallery-count').textContent = `${list.length} project${list.length === 1 ? '' : 's'}`;
    $('.gallery').classList.toggle('none', !this.app.projects.length);
  }

  showGallery(on: boolean) {
    document.body.classList.toggle('show-gallery', on);
    $('#btn-library').classList.toggle('on', on);
    if (on) { this.renderGallery(); requestAnimationFrame(() => $<HTMLInputElement>('#gallery-search').focus()); }
  }

  private onCardClick(e: Event, inGallery: boolean) {
    const tg = e.target as HTMLElement, card = tg.closest('.snap-card') as HTMLElement | null;
    if (!card) return;
    const id = card.dataset.id!, act = (tg.closest('[data-act]') as HTMLElement | null)?.dataset.act;
    if (act === 'delete') { void this.app.deleteProject(id); return; }
    if (act === 'reveal') { void this.app.p.revealProject(id); return; }
    void this.app.openProject(id);
    if (inGallery) this.showGallery(false);
  }
}
