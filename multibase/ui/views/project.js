// Project home: status, health popover, API URL + keys, settings (pause/resume, erase user, delete).
import { h, icon } from '../lib/dom.js';
import { api, enc } from '../lib/api.js';
import { alertBox, copyRow, errorMessage, formatDate, isTransitional, openDialog, STATUS_LABEL, statusBadge } from '../lib/components.js';

const POLL_MS = 2000;
const HEALTH_ORDER = [
  ['database', 'Database'],
  ['rest', 'PostgREST'],
  ['auth', 'Auth'],
  ['realtime', 'Realtime'],
  ['storage', 'Storage'],
  ['functions', 'Edge Functions'],
];
const HEALTH_TEXT = { ok: 'OK', down: 'Not OK', disabled: 'Disabled', unknown: 'Unknown' };

function healthState(svc) {
  if (!svc) return 'unknown';
  if (!svc.enabled) return 'disabled';
  if (svc.ok === true) return 'ok';
  if (svc.ok === false) return 'down';
  return 'unknown';
}

export function mount(ctx, { ref }) {
  const base = `/projects/${enc(ref)}`;
  const s = { project: null, keys: null, keysError: null, revealed: false };
  let timer = 0;
  let renderedStatus = null;

  ctx.setTitle(ref);
  ctx.setCrumbs([{ label: 'Projects', href: '#/' }, { label: ref }]);
  ctx.onCleanup(() => clearTimeout(timer));

  // ---------- header ----------
  const title = h('h1', { tabindex: '-1' }, ref);
  const badgeSlot = h('span', { class: 'badge-slot' });
  const meta = h('p', { class: 'muted small head-meta' }, ' ');
  const health = healthControl();
  const head = h(
    'div',
    { class: 'page-head project-head' },
    h('div', { class: 'head-main' }, h('div', { class: 'head-title' }, title, badgeSlot), meta),
    health.el,
  );
  const banner = h('div', { class: 'slot' });
  const body = h('div', { class: 'stack' });
  ctx.root.append(head, banner, body);
  health.setEnabled(false);
  body.append(h('div', { class: 'panel skeleton tall', 'aria-hidden': 'true' }));

  // ---------- health popover ----------
  function healthControl() {
    const panelId = 'health-panel';
    const dot = h('span', { class: 'health-dot health-unknown', 'aria-hidden': 'true' });
    const btn = h('button', { type: 'button', class: 'btn', 'aria-expanded': 'false', 'aria-controls': panelId }, dot, 'Health', icon('chevron'));
    const refreshBtn = h('button', { type: 'button', class: 'btn btn-small' }, 'Refresh');
    const content = h('div', { class: 'pop-body' });
    const panel = h(
      'div',
      { id: panelId, class: 'popover', role: 'region', 'aria-label': 'Service health', hidden: true },
      h('div', { class: 'pop-head' }, h('strong', null, 'Service health'), refreshBtn),
      content,
    );
    let open = false;
    let seq = 0;

    function render(data) {
      const services = data && typeof data === 'object' && data.services ? data.services : {};
      const states = HEALTH_ORDER.map(([key]) => healthState(services[key]));
      dot.className = `health-dot health-${states.includes('down') ? 'down' : states.includes('ok') ? 'ok' : 'unknown'}`;
      content.setAttribute('aria-busy', 'false');
      content.replaceChildren(
        h(
          'ul',
          { class: 'health-list' },
          HEALTH_ORDER.map(([key, label], i) => {
            const svc = services[key];
            const state = states[i];
            return h(
              'li',
              { class: 'health-row' },
              h('span', { class: 'health-name' }, label),
              h('span', { class: `pill pill-${state}` }, HEALTH_TEXT[state]),
              svc && svc.detail ? h('span', { class: 'health-detail muted small' }, String(svc.detail)) : null,
            );
          }),
        ),
      );
    }

    async function load() {
      const mine = ++seq;
      content.setAttribute('aria-busy', 'true');
      content.replaceChildren(h('p', { class: 'muted small' }, 'Checking services...'));
      try {
        const data = await api.get(`${base}/health`);
        if (ctx.alive() && mine === seq) render(data);
      } catch (err) {
        if (!ctx.alive() || mine !== seq) return;
        dot.className = 'health-dot health-unknown';
        content.setAttribute('aria-busy', 'false');
        content.replaceChildren(alertBox(errorMessage(err)));
      }
    }

    const onPointer = (e) => {
      if (!panel.contains(e.target) && !btn.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setOpen(false);
        btn.focus();
      }
    };
    function setOpen(next) {
      if (next === open) return;
      open = next;
      panel.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
      if (open) {
        document.addEventListener('pointerdown', onPointer);
        document.addEventListener('keydown', onKey);
        load();
      } else {
        document.removeEventListener('pointerdown', onPointer);
        document.removeEventListener('keydown', onKey);
      }
    }
    btn.addEventListener('click', () => setOpen(!open));
    refreshBtn.addEventListener('click', load);
    ctx.onCleanup(() => setOpen(false));

    return {
      el: h('div', { class: 'pop-wrap' }, btn, panel),
      setEnabled(on) {
        btn.disabled = !on;
        if (!on) setOpen(false);
      },
      refresh: load,
    };
  }

  // ---------- body ----------
  function progressPanel(heading, text) {
    return h(
      'section',
      { class: 'panel', 'aria-busy': 'true' },
      h('h2', { class: 'panel-title' }, heading),
      h('p', { class: 'muted' }, text),
      h('div', { class: 'progress', role: 'progressbar', 'aria-label': heading }, h('span', { class: 'progress-bar' })),
      h('p', { class: 'muted small' }, 'This page refreshes every 2 seconds.'),
    );
  }

  const keysBox = h('div', { class: 'stack-sm' });

  function renderKeys() {
    if (s.project?.status !== 'ACTIVE') {
      keysBox.replaceChildren();
      return;
    }
    if (s.keysError) {
      keysBox.replaceChildren(alertBox(s.keysError), h('button', { type: 'button', class: 'btn', onclick: loadKeys }, 'Try again'));
      return;
    }
    // While loading, render the same rows with disabled controls so the page does not shift.
    const loading = !s.keys;
    const anon = copyRow({
      id: 'anon-key',
      label: 'anon key',
      value: s.keys?.anon_key ?? '',
      placeholder: loading ? 'Loading...' : undefined,
      hint: 'Safe to use in a browser or app when Row Level Security is on.',
    });
    anon.btn.disabled = loading;
    const reveal = h('button', { type: 'button', class: 'btn', 'aria-controls': 'service-key', disabled: loading }, icon('eye'), h('span', null, 'Reveal'));
    const svc = copyRow({
      id: 'service-key',
      label: 'service_role key',
      value: '',
      placeholder: 'Hidden - click Reveal',
      getValue: () => s.keys?.service_role_key ?? '',
      extra: reveal,
    });
    const syncReveal = () => {
      svc.input.value = s.revealed ? (s.keys?.service_role_key ?? '') : '';
      svc.btn.hidden = !s.revealed;
      reveal.replaceChildren(icon(s.revealed ? 'eyeOff' : 'eye'), h('span', null, s.revealed ? 'Hide' : 'Reveal'));
      reveal.setAttribute('aria-expanded', String(s.revealed));
    };
    reveal.addEventListener('click', () => {
      s.revealed = !s.revealed;
      syncReveal();
      if (s.revealed) svc.input.focus();
    });
    syncReveal();
    const warning = h(
      'div',
      { class: 'notice-warn' },
      icon('warn'),
      h('span', null, 'The service_role key bypasses Row Level Security and has full access to this project. Keep it on servers only; never ship it in browser or mobile code.'),
    );
    keysBox.replaceChildren(anon.el, svc.el, warning);
  }

  async function loadKeys() {
    s.keysError = null;
    renderKeys();
    try {
      const data = await api.get(`${base}/keys`);
      if (!ctx.alive()) return;
      s.keys = data;
    } catch (err) {
      if (!ctx.alive()) return;
      s.keysError = errorMessage(err);
    }
    renderKeys();
  }

  function settingRow({ title: t, desc, control }) {
    const msg = h('div', { class: 'slot', role: 'status' });
    return {
      msg,
      el: h(
        'div',
        { class: 'setting' },
        h('div', { class: 'setting-text' }, h('h3', { class: 'setting-title' }, t), h('p', { class: 'muted small' }, desc)),
        h('div', { class: 'setting-ctl' }, control),
        msg,
      ),
    };
  }

  function setMsg(slot, text, kind) {
    slot.replaceChildren(text ? (kind === 'ok' ? h('p', { class: 'ok-text small' }, text) : alertBox(text)) : '');
  }

  async function lifecycle(action, btn, slot) {
    btn.disabled = true;
    setMsg(slot, '');
    try {
      await api.post(`${base}/${action}`);
      if (!ctx.alive()) return;
      applyProject({ ...s.project, status: action === 'pause' ? 'PAUSING' : 'RESUMING' });
      poll();
    } catch (err) {
      if (!ctx.alive()) return;
      btn.disabled = false;
      setMsg(slot, errorMessage(err));
    }
  }

  function settingsPanel(p) {
    const busy = isTransitional(p.status);
    const status = (STATUS_LABEL[p.status] ?? String(p.status)).toLowerCase();

    // pause / resume
    const paused = p.status === 'PAUSED';
    const pauseBtn = h(
      'button',
      { type: 'button', class: `btn${paused ? ' btn-primary' : ''}`, disabled: !(p.status === 'ACTIVE' || paused) },
      paused ? 'Resume project' : 'Pause project',
    );
    const pauseRow = settingRow({
      title: paused ? 'Resume project' : 'Pause project',
      desc: paused
        ? 'Starts the project containers again. Data was kept while paused.'
        : p.status === 'ACTIVE'
          ? 'Stops the project containers. Its API answers 503; the database and files are kept.'
          : `Not available while the project is ${status}.`,
      control: pauseBtn,
    });
    pauseBtn.addEventListener('click', () => lifecycle(paused ? 'resume' : 'pause', pauseBtn, pauseRow.msg));

    // erase user
    const userInput = h('input', {
      id: 'erase-user',
      class: 'input mono',
      type: 'text',
      maxlength: 128,
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: 'User ID (UUID)',
      disabled: p.status !== 'ACTIVE',
    });
    const eraseBtn = h('button', { type: 'button', class: 'btn btn-danger', disabled: p.status !== 'ACTIVE' }, 'Erase user...');
    const eraseRow = settingRow({
      title: 'Erase a user',
      desc: 'Permanently deletes one end user, their stored files and their sign-in records. Use it to answer an erasure request.',
      control: h(
        'div',
        { class: 'erase' },
        h('label', { class: 'sr-only', for: 'erase-user' }, 'User ID to erase'),
        userInput,
        eraseBtn,
      ),
    });
    eraseBtn.addEventListener('click', () => {
      const userId = userInput.value.trim();
      setMsg(eraseRow.msg, '');
      if (!userId) {
        setMsg(eraseRow.msg, 'Enter the ID of the user to erase.');
        userInput.focus();
        return;
      }
      openDialog({
        title: 'Erase this user?',
        description: `This permanently deletes user ${userId} from ${p.name}, along with their files and sign-in records. It cannot be undone.`,
        confirmLabel: 'Erase user',
        danger: true,
        onConfirm: async () => {
          await api.del(`${base}/users/${enc(userId)}`);
          if (!ctx.alive()) return;
          userInput.value = '';
          setMsg(eraseRow.msg, `User ${userId} was erased.`, 'ok');
        },
      });
    });

    // delete
    const delBtn = h('button', { type: 'button', class: 'btn btn-danger', disabled: busy }, 'Delete project');
    const delRow = settingRow({
      title: 'Delete project',
      desc: busy
        ? `Not available while the project is ${status}.`
        : 'Permanently removes the database, files, containers and keys. This cannot be undone.',
      control: delBtn,
    });
    delBtn.addEventListener('click', () => {
      const confirmInput = h('input', {
        id: 'confirm-name',
        class: 'input',
        type: 'text',
        autocomplete: 'off',
        spellcheck: 'false',
        'aria-describedby': 'confirm-name-hint',
      });
      openDialog({
        title: 'Delete this project?',
        description: 'The database, Storage files, containers and keys are removed for good.',
        body: h(
          'div',
          { class: 'field' },
          h('label', { class: 'label', for: 'confirm-name' }, 'Type the project name to confirm'),
          h('p', { id: 'confirm-name-hint', class: 'hint' }, h('code', { class: 'mono' }, p.name)),
          confirmInput,
        ),
        confirmLabel: 'Delete project',
        danger: true,
        isReady: () => confirmInput.value === p.name,
        onConfirm: async () => {
          await api.del(base);
          if (ctx.alive()) ctx.navigate('#/');
        },
      });
    });

    return h(
      'section',
      { class: 'panel', 'aria-labelledby': 'settings-title' },
      h('h2', { id: 'settings-title', class: 'panel-title' }, 'Settings'),
      h('div', { class: 'settings' }, pauseRow.el, eraseRow.el, delRow.el),
    );
  }

  function renderBody() {
    const p = s.project;
    const parts = [];
    if (p.status === 'CREATING') {
      parts.push(progressPanel('Creating your project', 'Provisioning the database, Auth and API. This usually takes less than a minute.'));
      body.replaceChildren(...parts);
      return;
    }
    if (p.status === 'FAILED') {
      parts.push(
        h(
          'section',
          { class: 'panel' },
          alertBox('Creating this project failed. Delete it and try again.'),
        ),
      );
    } else if (isTransitional(p.status)) {
      parts.push(progressPanel(`${STATUS_LABEL[p.status]} project`, 'Hold on, this will finish in a moment.'));
    }
    if (p.status === 'ACTIVE' || p.status === 'PAUSED') {
      const url = copyRow({ id: 'api-url', label: 'API URL', value: p.url ?? '', hint: 'Base URL for the REST, Auth, Storage and Realtime endpoints.' });
      parts.push(
        h(
          'section',
          { class: 'panel', 'aria-labelledby': 'connect-title' },
          h('h2', { id: 'connect-title', class: 'panel-title' }, 'Connect'),
          p.status === 'PAUSED' ? h('p', { class: 'muted' }, 'This project is paused. Resume it to use the API.') : null,
          h('div', { class: 'stack-sm' }, url.el, keysBox),
        ),
      );
    }
    parts.push(settingsPanel(p));
    body.replaceChildren(...parts);
    renderKeys();
  }

  // ---------- state ----------
  function applyProject(p) {
    s.project = p;
    title.textContent = p.name || p.ref || ref;
    badgeSlot.replaceChildren(statusBadge(p.status));
    meta.replaceChildren(h('code', { class: 'ref' }, p.ref ?? ref), h('span', { class: 'sep', 'aria-hidden': 'true' }, '/'), `Created ${formatDate(p.created_at)}`);
    ctx.setTitle(p.name || ref);
    ctx.setCrumbs([{ label: 'Projects', href: '#/' }, { label: p.name || ref }]);
    health.setEnabled(p.status !== 'CREATING');
    if (p.status !== renderedStatus) {
      renderedStatus = p.status;
      s.revealed = false;
      renderBody();
      if (p.status === 'ACTIVE') {
        if (!s.keys) loadKeys();
        health.refresh();
      }
    }
  }

  function poll() {
    clearTimeout(timer);
    if (s.project && isTransitional(s.project.status)) timer = setTimeout(refresh, POLL_MS);
  }

  async function refresh() {
    try {
      const p = await api.get(base);
      if (!ctx.alive()) return;
      banner.replaceChildren();
      applyProject(p);
    } catch (err) {
      if (!ctx.alive()) return;
      if (err.status === 404) {
        if (s.project?.status === 'DELETING') {
          ctx.navigate('#/');
          return;
        }
        body.replaceChildren(
          h('section', { class: 'panel' }, h('h2', { class: 'panel-title' }, 'Project not found'), h('p', { class: 'muted' }, 'It may have been deleted. '), h('a', { class: 'btn', href: '#/' }, 'Back to projects')),
        );
        badgeSlot.replaceChildren();
        health.setEnabled(false);
        return;
      }
      banner.replaceChildren(alertBox(errorMessage(err)));
      if (!s.project) {
        body.replaceChildren(h('button', { type: 'button', class: 'btn', onclick: refresh }, 'Try again'));
        return;
      }
    }
    poll();
  }

  refresh();
}
