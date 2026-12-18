// The Find music dialog.
//
// Shows results from the configured remote MIDI catalogues with a selectable
// source picker so the player can search all catalogues at once or narrow to
// favourite providers (Internet Archive, Wikimedia Commons).
//
// Loading and saving are callbacks, so this module owns the panel and the
// source modules own the requests. The query is debounced, and a new query
// aborts the old one, so a fast typist never starts a queue of requests.

import { filterProviders, searchAll } from './midisources.js';
import { formatBytes } from './library.js';
import { REMOTE_PROVIDERS } from './sources/index.js';

const DEBOUNCE_MS = 300;
const MULTI_PROVIDER_LIMIT = 18;

function resolveInitialProviders(providers) {
  if (!providers || !providers.length) return [...REMOTE_PROVIDERS];
  // Backwards-compatible upgrade: when a caller still wires only the original
  // single Internet Archive provider, include the other verified live sources
  // automatically so the Find music picker exposes all working catalogues.
  if (providers.length === 1 && providers[0]?.id === 'internetarchive') {
    const extra = REMOTE_PROVIDERS.filter((p) => p.id !== 'internetarchive');
    return [providers[0], ...extra];
  }
  return [...providers];
}

function joinLabels(providers) {
  const labels = providers.map((p) => p.label || p.id).filter(Boolean);
  if (labels.length <= 1) return labels[0] || 'online catalogues';
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`;
}

function combineSignals(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b]);
  return b;
}

export class SearchPanel {
  /**
   * @param {{
   *   dialog: HTMLDialogElement,
   *   form: HTMLFormElement,
   *   input: HTMLInputElement,
   *   status: HTMLElement,
   *   results: HTMLElement,
   *   providers?: object[],
   *   onLoad: (result: object) => Promise<void>,
   *   onSave: (result: object) => Promise<void>,
   * }} options
   */
  constructor({ dialog, form, input, status, results, providers, onLoad, onSave }) {
    this.dialog = dialog;
    this.form = form;
    this.input = input;
    this.status = status;
    this.list = results;
    this.providers = resolveInitialProviders(providers);
    this.selectedSources = new Set(); // empty = all providers
    this.onLoad = onLoad;
    this.onSave = onSave;
    this.results = [];
    this.abort = null;
    this.timer = 0;
    this.busy = false;
    this.sourceBar = null;

    this._syncChrome();
    this._mountSourcePicker();

    form.addEventListener('submit', (e) => { e.preventDefault(); this.run(this.input.value, { now: true }); });
    input.addEventListener('input', () => this.run(this.input.value));
    this.list.addEventListener('click', (e) => this._onClick(e));
    dialog.addEventListener('close', () => {
      clearTimeout(this.timer);
      this.abort?.abort();
    });
  }

  /** Currently selected providers (all providers when no filter is pinned). */
  activeProviders() {
    return filterProviders(this.providers, this.selectedSources);
  }

  /**
   * Select specific provider ids (`'all'` or empty list selects all sources).
   * Re-runs the current search immediately when a query is present.
   */
  setSources(ids) {
    this.selectedSources.clear();
    if (ids && ids !== 'all') {
      const valid = new Set(this.providers.map((p) => p.id));
      for (const id of ids) if (valid.has(id)) this.selectedSources.add(id);
      if (this.selectedSources.size === this.providers.length) this.selectedSources.clear();
    }
    this._syncSourceButtons();
    if (this.input.value.trim()) this.run(this.input.value, { now: true });
    else this._setStatus(this._idleMessage());
  }

  /** Toggle one provider option on/off in the Find music source picker. */
  toggleSource(id) {
    if (id === 'all') {
      this.setSources('all');
      return;
    }
    const next = new Set(this.selectedSources);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.setSources(next);
  }

  open(query = '') {
    if (query) this.input.value = query;
    if (!this.dialog.open) this.dialog.showModal();
    this.input.focus();
    this.input.select();
  }

  close() {
    if (this.dialog.open) this.dialog.close();
  }

  /** Debounced search. An empty query clears the list. */
  run(query, { now = false } = {}) {
    clearTimeout(this.timer);
    const trimmed = String(query ?? '').trim();
    if (!trimmed) {
      this.abort?.abort();
      this.results = [];
      this._render();
      this._setStatus(this._idleMessage());
      return;
    }
    this.timer = setTimeout(() => this._search(trimmed), now ? 0 : DEBOUNCE_MS);
  }

  _idleMessage() {
    const active = this.activeProviders();
    const names = joinLabels(active);
    if (this.providers.length > 1) {
      return `Searching ${names}. Pick sources above to narrow results; check the licence before you publish a recording.`;
    }
    return `Results come from ${names}. Check the licence before you publish a recording.`;
  }

  _syncChrome() {
    if (this.providers.length > 1) {
      this.input.setAttribute('aria-label', 'Search online MIDI catalogues');
      this.input.placeholder = 'Composer, song, or title…';
    }
    this._setStatus(this._idleMessage());

    const footHint = this.dialog?.querySelector?.('.lib-foot .hint');
    if (footHint && typeof document !== 'undefined') {
      footHint.textContent = '';
      footHint.append(this.providers.length > 1 ? 'Sources: ' : 'Source: ');
      this.providers.forEach((provider, idx) => {
        if (idx > 0) footHint.append(' · ');
        const label = provider.label || provider.id;
        if (provider.homeUrl) {
          const link = document.createElement('a');
          link.href = provider.homeUrl;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = label;
          footHint.append(link);
        } else {
          footHint.append(label);
        }
      });
    }
  }

  _mountSourcePicker() {
    if (this.providers.length <= 1 || typeof document === 'undefined' || !this.form?.parentElement) return;
    const bar = document.createElement('div');
    bar.className = 'search-sources';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'MIDI sources');
    bar.style.display = 'flex';
    bar.style.flexWrap = 'wrap';
    bar.style.gap = '6px';
    bar.style.margin = '0 0 10px';

    const makeButton = (id, label) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn small';
      btn.dataset.source = id;
      btn.textContent = label;
      btn.style.flex = '0 0 auto';
      bar.append(btn);
    };

    makeButton('all', 'All sources');
    for (const provider of this.providers) {
      makeButton(provider.id, provider.label || provider.id);
    }

    bar.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-source]');
      if (!btn) return;
      this.toggleSource(btn.dataset.source);
    });

    this.form.after(bar);
    this.sourceBar = bar;
    this._syncSourceButtons();
  }

  _syncSourceButtons() {
    if (!this.sourceBar) return;
    const allSelected = this.selectedSources.size === 0;
    for (const btn of this.sourceBar.querySelectorAll('button[data-source]')) {
      const id = btn.dataset.source;
      const active = id === 'all' ? allSelected : this.selectedSources.has(id);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  async _search(query) {
    this.abort?.abort();
    const controller = new AbortController();
    this.abort = controller;
    const active = this.activeProviders();
    const limit = active.length > 1 ? MULTI_PROVIDER_LIMIT : 12;
    this._setStatus(`Searching ${joinLabels(active)} for “${query}”…`);
    this.list.hidden = true;

    try {
      const { results, errors } = await searchAll(
        active.map((provider) => ({
          ...provider,
          search: (q, opts) => provider.search(q, {
            ...opts,
            signal: combineSignals(opts?.signal, controller.signal),
          }),
        })),
        query,
        { limit },
      );
      if (controller.signal.aborted) return;
      this.results = results;
      this._render(query, errors);
    } catch (error) {
      if (controller.signal.aborted) return;
      this.results = [];
      this._render(query, [{ source: 'Search', message: String(error?.message || error) }]);
    }
  }

  _setStatus(text) {
    this.status.textContent = text;
  }

  _render(query = '', errors = []) {
    this.list.textContent = '';
    this.list.hidden = this.results.length === 0;

    for (const result of this.results) this.list.append(this._row(result));

    if (this.results.length) {
      const note = errors.length
        ? ` (${errors.map((e) => e.source).join(', ')} unavailable)`
        : '';
      this._setStatus(`${this.results.length} ${this.results.length === 1 ? 'result' : 'results'} for “${query}”${note}. Check the licence before you publish a recording.`);
      return;
    }
    if (errors.length) {
      this._setStatus(`The search failed: ${errors.map((e) => `${e.source}: ${e.message}`).join('. ')}. Playback of your own files still works.`);
      return;
    }
    if (query) {
      const hint = this.providers.length > 1
        ? 'Try another source, composer, or shorter title.'
        : 'Try a composer or a shorter title.';
      this._setStatus(`No pieces match “${query}”. ${hint}`);
    }
  }

  _row(result) {
    const row = document.createElement('li');
    row.className = 'lib-row';
    row.dataset.id = result.id;

    const main = document.createElement('div');
    main.className = 'lib-main';

    const title = document.createElement('span');
    title.className = 'lib-title';
    title.textContent = result.title;

    const composer = document.createElement('span');
    composer.className = 'lib-composer';
    composer.textContent = result.composer || '';
    composer.hidden = !result.composer;

    const meta = document.createElement('span');
    meta.className = 'lib-meta';
    const licence = document.createElement('a');
    licence.textContent = result.license;
    if (result.licenseUrl) {
      licence.href = result.licenseUrl;
      licence.target = '_blank';
      licence.rel = 'noopener noreferrer';
    }
    const bits = [result.source];
    if (result.size) bits.push(formatBytes(result.size));
    meta.append(`${bits.join(' · ')} · `, licence);

    main.append(title, composer, meta);

    const actions = document.createElement('div');
    actions.className = 'lib-actions';
    for (const [act, label] of [['load', 'Load'], ['save', 'Save']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn small';
      button.dataset.act = act;
      button.textContent = label;
      actions.append(button);
    }
    const source = document.createElement('a');
    source.className = 'btn small';
    source.href = result.sourceUrl;
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    source.textContent = 'Item';
    actions.append(source);

    row.append(main, actions);
    return row;
  }

  async _onClick(e) {
    const button = e.target.closest('button[data-act]');
    if (!button || this.busy) return;
    const row = button.closest('.lib-row');
    const result = this.results.find((r) => r.id === row?.dataset.id);
    if (!result) return;

    const buttons = [...row.querySelectorAll('button')];
    this.busy = true;
    buttons.forEach((b) => { b.disabled = true; });
    const original = button.textContent;
    button.textContent = button.dataset.act === 'save' ? 'Saving…' : 'Loading…';

    try {
      if (button.dataset.act === 'save') await this.onSave(result);
      else await this.onLoad(result);
      button.textContent = button.dataset.act === 'save' ? 'Saved' : 'Loaded';
    } catch (error) {
      this._setStatus(`That file did not load: ${error?.message || error}.`);
      button.textContent = original;
    } finally {
      this.busy = false;
      buttons.forEach((b) => { b.disabled = false; });
    }
  }
}
