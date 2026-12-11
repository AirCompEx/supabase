// Projects list: search, sort, grid/list toggle, status, "New project".
import { h, icon } from '../lib/dom.js';
import { api } from '../lib/api.js';
import { alertBox, errorMessage, formatDate, isTransitional, serviceChips, statusBadge } from '../lib/components.js';

const LAYOUT_KEY = 'multibase.layout';
const POLL_MS = 5000;

function loadLayout() {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

function saveLayout(layout) {
  try {
    localStorage.setItem(LAYOUT_KEY, layout);
  } catch {
    // preference only; ignore storage being unavailable
  }
}

function projectCard(p) {
  return h(
    'li',
    null,
    h(
      'a',
      { class: 'card', href: `#/p/${encodeURIComponent(p.ref)}` },
      h('span', { class: 'card-name' }, p.name || p.ref),
      statusBadge(p.status),
      serviceChips(p),
      h('span', { class: 'card-meta' }, h('code', { class: 'ref' }, p.ref), h('span', { class: 'sep', 'aria-hidden': 'true' }, '/'), h('span', null, `Created ${formatDate(p.created_at)}`)),
    ),
  );
}

function skeleton() {
  return h(
    'ul',
    { class: 'cards', 'aria-hidden': 'true' },
    [0, 1, 2].map(() => h('li', null, h('div', { class: 'card skeleton' }))),
  );
}

export function mount(ctx) {
  ctx.setTitle('Projects');
  ctx.setCrumbs([{ label: 'Projects' }]);

  const s = { projects: null, error: null, q: '', sort: 'created', layout: loadLayout() };
  let timer = 0;

  const search = h('input', {
    id: 'q',
    class: 'input search-input',
    type: 'search',
    placeholder: 'Search for a project',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const sort = h(
    'select',
    { id: 'sort', class: 'input select' },
    h('option', { value: 'created' }, 'Newest first'),
    h('option', { value: 'name' }, 'Name (A-Z)'),
  );
  const gridBtn = h('button', { type: 'button', class: 'seg-btn', 'aria-label': 'Grid view' }, icon('grid'));
  const listBtn = h('button', { type: 'button', class: 'seg-btn', 'aria-label': 'List view' }, icon('list'));
  const banner = h('div', { class: 'slot' });
  const count = h('p', { class: 'muted small count' }, ' ');
  const results = h('div', { class: 'results' });

  ctx.root.append(
    h(
      'div',
      { class: 'page-head' },
      h('h1', { tabindex: '-1' }, 'Projects'),
      h('a', { class: 'btn btn-primary', href: '#/new' }, icon('plus'), 'New project'),
    ),
    h(
      'div',
      { class: 'toolbar' },
      h(
        'div',
        { class: 'search' },
        h('label', { class: 'sr-only', for: 'q' }, 'Search projects'),
        icon('search'),
        search,
      ),
      h(
        'div',
        { class: 'toolbar-right' },
        h('div', { class: 'sort' }, h('label', { class: 'small muted', for: 'sort' }, 'Sort'), sort),
        h('div', { class: 'seg', role: 'group', 'aria-label': 'Layout' }, gridBtn, listBtn),
      ),
    ),
    banner,
    count,
    results,
  );

  function visible() {
    const q = s.q.trim().toLowerCase();
    const rows = (s.projects ?? []).filter((p) => !q || `${p.name} ${p.ref}`.toLowerCase().includes(q));
    rows.sort((a, b) =>
      s.sort === 'name'
        ? String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' })
        : String(b.created_at).localeCompare(String(a.created_at)),
    );
    return rows;
  }

  function renderLayoutButtons() {
    gridBtn.setAttribute('aria-pressed', String(s.layout === 'grid'));
    listBtn.setAttribute('aria-pressed', String(s.layout === 'list'));
  }

  function renderResults() {
    banner.replaceChildren(s.error && s.projects ? alertBox(s.error) : '');
    if (s.projects === null) {
      if (s.error) {
        results.replaceChildren(
          h(
            'div',
            { class: 'empty' },
            alertBox(s.error),
            h('button', { type: 'button', class: 'btn', onclick: () => load() }, 'Try again'),
          ),
        );
        count.textContent = ' ';
      } else {
        results.replaceChildren(skeleton());
      }
      return;
    }
    const rows = visible();
    count.textContent = s.q.trim() ? `${rows.length} of ${s.projects.length} projects` : `${s.projects.length} ${s.projects.length === 1 ? 'project' : 'projects'}`;
    if (s.projects.length === 0) {
      results.replaceChildren(
        h(
          'div',
          { class: 'empty' },
          h('h2', null, 'No projects yet'),
          h('p', { class: 'muted' }, 'Create your first project to get a database, auth and an API.'),
          h('a', { class: 'btn btn-primary', href: '#/new' }, icon('plus'), 'New project'),
        ),
      );
      return;
    }
    if (rows.length === 0) {
      results.replaceChildren(
        h('div', { class: 'empty' }, h('h2', null, 'No matches'), h('p', { class: 'muted' }, `No project matches "${s.q.trim()}".`)),
      );
      return;
    }
    results.replaceChildren(h('ul', { class: `cards${s.layout === 'list' ? ' is-list' : ''}` }, rows.map(projectCard)));
  }

  function schedule() {
    clearTimeout(timer);
    if (s.projects?.some((p) => isTransitional(p.status))) timer = setTimeout(load, POLL_MS);
  }

  async function load() {
    try {
      const data = await api.get('/projects');
      if (!ctx.alive()) return;
      s.projects = Array.isArray(data) ? data : [];
      s.error = null;
    } catch (err) {
      if (!ctx.alive()) return;
      s.error = errorMessage(err);
    }
    renderResults();
    schedule();
  }

  search.addEventListener('input', () => {
    s.q = search.value;
    renderResults();
  });
  sort.addEventListener('change', () => {
    s.sort = sort.value;
    renderResults();
  });
  for (const [btn, layout] of [[gridBtn, 'grid'], [listBtn, 'list']]) {
    btn.addEventListener('click', () => {
      s.layout = layout;
      saveLayout(layout);
      renderLayoutButtons();
      renderResults();
    });
  }
  ctx.onCleanup(() => clearTimeout(timer));

  renderLayoutButtons();
  renderResults();
  load();
}
