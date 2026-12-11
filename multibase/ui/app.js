// Hash router. Each view exports mount(ctx, params); ctx.dispose() runs its cleanups on navigation.
import { h } from './lib/dom.js';
import * as listView from './views/list.js';
import * as newView from './views/new.js';
import * as projectView from './views/project.js';

const main = document.getElementById('main');
const crumbsEl = document.getElementById('crumbs');
const SITE = 'multibase';

let current = null;
let firstRender = true;

function makeCtx() {
  const cleanups = [];
  let alive = true;
  return {
    root: main,
    alive: () => alive,
    onCleanup: (fn) => cleanups.push(fn),
    dispose() {
      alive = false;
      for (const fn of cleanups.splice(0)) fn();
    },
    navigate: (hash) => {
      location.hash = hash;
    },
    setTitle: (t) => {
      if (alive) document.title = t ? `${t} | ${SITE}` : SITE;
    },
    setCrumbs(items) {
      if (!alive) return;
      crumbsEl.replaceChildren(
        ...items.map((item, i) => {
          const last = i === items.length - 1;
          return h(
            'li',
            { class: 'crumb' },
            last || !item.href
              ? h('span', { class: 'crumb-current', 'aria-current': last ? 'page' : null }, item.label)
              : h('a', { href: item.href }, item.label),
          );
        }),
      );
    },
  };
}

function notFound(ctx) {
  ctx.setTitle('Not found');
  ctx.setCrumbs([{ label: 'Not found' }]);
  main.append(
    h('div', { class: 'page-head' }, h('h1', { tabindex: '-1' }, 'Page not found')),
    h('p', { class: 'muted' }, 'That address does not match a screen. ', h('a', { href: '#/' }, 'Back to projects')),
  );
}

function parse(hash) {
  const path = hash.replace(/^#/, '') || '/';
  if (path === '/') return { view: listView };
  if (path === '/new') return { view: newView };
  const m = /^\/p\/([A-Za-z0-9_-]{1,64})\/?$/.exec(path);
  if (m) return { view: projectView, params: { ref: m[1] } };
  return { view: { mount: notFound } };
}

function route() {
  current?.dispose();
  const ctx = makeCtx();
  current = ctx;
  main.replaceChildren();
  window.scrollTo(0, 0);
  const { view, params } = parse(location.hash);
  try {
    view.mount(ctx, params ?? {});
  } catch {
    main.replaceChildren(h('div', { class: 'alert', role: 'alert' }, 'This screen failed to load. Reload the page.'));
  }
  if (!firstRender) main.querySelector('h1')?.focus({ preventScroll: true });
  firstRender = false;
}

document.getElementById('skip').addEventListener('click', (e) => {
  e.preventDefault();
  main.focus();
});
window.addEventListener('hashchange', route);
route();
