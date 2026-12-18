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
import { joinLocalizedLabels, translateLicence } from './i18n.js';
import { i18n } from './i18nui.js';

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
  return joinLocalizedLabels(i18n.lang, labels);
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
    this._lastQuery = '';
    this._lastErrors = [];
    this._searching = false;

    this._syncChrome();
    this._mountSourcePicker();

    form.addEventListener('submit', (e) => { e.preventDefault(); this.run(this.input.value, { now: true }); });
    input.addEventListener('input', () => this.run(this.input.value));
    this.list.addEventListener('click', (e) => this._onClick(e));
    dialog.addEventListener('close', () => {
      clearTimeout(this.timer);
      this.abort?.abort();
    });

    i18n.onChange(() => {
      this._syncChrome();
      this._syncSourceLabels();
      if (this._searching && this._lastQuery) {
        this._setStatus(i18n.t('search.searching', {
          names: joinLabels(this.activeProviders()),
          query: this._lastQuery,
        }));
      } else if (this._lastQuery || this.results.length || this._lastErrors.length) {
        this._render(this._lastQuery, this._lastErrors);
      } else {
        this._setStatus(this._idleMessage());
      }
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
      this._searching = false;
      this._lastQuery = '';
      this._lastErrors = [];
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
      return i18n.t('search.idleMulti', { names });
    }
    return i18n.t('search.idleSingle', { names });
  }

  _syncChrome() {
    this.input.setAttribute('aria-label', i18n.t('search.inputAria'));
    this.input.placeholder = i18n.t('search.inputPlaceholder');
    if (!this._lastQuery && !this.results.length && !this._lastErrors.length) {
      this._setStatus(this._idleMessage());
    }

    const footHint = this.dialog?.querySelector?.('.lib-foot .hint');
    if (footHint && typeof document !== 'undefined') {
      footHint.textContent = '';
      footHint.append(this.providers.length > 1 ? i18n.t('search.sourcesLabel') : i18n.t('search.sourceLabel'));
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
    bar.setAttribute('aria-label', i18n.t('search.sourcesAria'));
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

    makeButton('all', i18n.t('search.allSources'));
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

  _syncSourceLabels() {
    if (!this.sourceBar) return;
    this.sourceBar.setAttribute('aria-label', i18n.t('search.sourcesAria'));
    const allBtn = this.sourceBar.querySelector('button[data-source="all"]');
    if (allBtn) allBtn.textContent = i18n.t('search.allSources');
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
    this._searching = true;
    this._lastQuery = query;
    this._lastErrors = [];
    const active = this.activeProviders();
    const limit = active.length > 1 ? MULTI_PROVIDER_LIMIT : 12;
    this._setStatus(i18n.t('search.searching', { names: joinLabels(active), query }));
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
      this._searching = false;
      this.results = results;
      this._lastErrors = errors;
      this._render(query, errors);
    } catch (error) {
      if (controller.signal.aborted) return;
      this._searching = false;
      this.results = [];
      this._lastErrors = [{ source: i18n.t('search.button'), message: String(error?.message || error) }];
      this._render(query, this._lastErrors);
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
        ? i18n.t('search.unavailableNote', { sources: errors.map((e) => e.source).join(', ') })
        : '';
      this._setStatus(this.results.length === 1
        ? i18n.t('search.resultsOne', { query, note })
        : i18n.t('search.resultsMany', { count: this.results.length, query, note }));
      return;
    }
    if (errors.length) {
      this._setStatus(i18n.t('search.failed', {
        errors: errors.map((e) => `${e.source}: ${e.message}`).join('. '),
      }));
      return;
    }
    if (query) {
      this._setStatus(this.providers.length > 1
        ? i18n.t('search.noMatchMulti', { query })
        : i18n.t('search.noMatchSingle', { query }));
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
    licence.textContent = translateLicence(i18n.lang, result.license);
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
    for (const [act, label] of [['load', i18n.t('search.load')], ['save', i18n.t('search.save')]]) {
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
    source.textContent = i18n.t('search.item');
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
    const isSave = button.dataset.act === 'save';
    button.textContent = isSave ? i18n.t('search.saving') : i18n.t('search.loading');

    try {
      if (isSave) await this.onSave(result);
      else await this.onLoad(result);
      button.textContent = isSave ? i18n.t('search.saved') : i18n.t('search.loaded');
    } catch (error) {
      this._setStatus(i18n.t('search.loadError', { message: error?.message || error }));
      button.textContent = isSave ? i18n.t('search.save') : i18n.t('search.load');
    } finally {
      this.busy = false;
      buttons.forEach((b) => { b.disabled = false; });
    }
  }
}
