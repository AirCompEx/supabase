// New project: name + three service toggles. No region/org/password fields (credentials are generated).
import { h } from '../lib/dom.js';
import { api, enc } from '../lib/api.js';
import { alertBox, errorMessage } from '../lib/components.js';

const SERVICES = [
  // Off by default: the stack ships with shared Realtime disabled (REALTIME_ENABLED=0) and the control plane refuses a project that asks
  // for it (422). The UI has no capabilities endpoint to learn otherwise, so the owner who runs Realtime switches it on here.
  { key: 'realtime', label: 'Realtime', desc: 'Subscribe to database changes over websockets. Needs Realtime enabled in this stack (REALTIME_ENABLED=1).', on: false },
  { key: 'storage', label: 'Storage', desc: 'Store and serve files with per-user access rules.', on: true },
  { key: 'functions', label: 'Edge Functions', desc: 'Run server-side TypeScript in its own container.', on: false },
];

const MAX_NAME = 64;

export function mount(ctx) {
  ctx.setTitle('New project');
  ctx.setCrumbs([{ label: 'Projects', href: '#/' }, { label: 'New project' }]);

  const nameInput = h('input', {
    id: 'name',
    class: 'input',
    type: 'text',
    name: 'name',
    maxlength: MAX_NAME,
    autocomplete: 'off',
    spellcheck: 'false',
    required: true,
    'aria-describedby': 'name-hint',
    placeholder: 'My project',
  });
  const nameError = h('p', { id: 'name-error', class: 'field-error', hidden: true });
  const toggles = Object.fromEntries(
    SERVICES.map((svc) => [
      svc.key,
      h('input', { id: `svc-${svc.key}`, class: 'switch', type: 'checkbox', role: 'switch', checked: svc.on, 'aria-describedby': `svc-${svc.key}-d` }),
    ]),
  );
  const formError = h('div', { class: 'slot' });
  const submit = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Create project');

  const form = h(
    'form',
    { class: 'panel form', novalidate: true },
    h(
      'div',
      { class: 'field' },
      h('label', { class: 'label', for: 'name' }, 'Project name'),
      nameInput,
      h('p', { id: 'name-hint', class: 'hint' }, 'A display name. You can use any text.'),
      nameError,
    ),
    h(
      'fieldset',
      { class: 'fieldset' },
      h('legend', { class: 'label' }, 'Services'),
      h('p', { class: 'hint' }, 'Database, Auth and the REST API are always on.'),
      SERVICES.map((svc) =>
        h(
          'label',
          { class: 'toggle-row', for: `svc-${svc.key}` },
          h('span', { class: 'toggle-text' }, h('span', { class: 'toggle-title' }, svc.label), h('span', { id: `svc-${svc.key}-d`, class: 'hint' }, svc.desc)),
          toggles[svc.key],
        ),
      ),
    ),
    formError,
    h('div', { class: 'form-actions' }, submit, h('a', { class: 'btn', href: '#/' }, 'Cancel')),
  );

  ctx.root.append(
    h('div', { class: 'page-head' }, h('h1', { tabindex: '-1' }, 'New project')),
    form,
  );

  function setNameError(msg) {
    nameError.hidden = !msg;
    nameError.textContent = msg ?? '';
    if (msg) {
      nameInput.setAttribute('aria-invalid', 'true');
      nameInput.setAttribute('aria-describedby', 'name-hint name-error');
    } else {
      nameInput.removeAttribute('aria-invalid');
      nameInput.setAttribute('aria-describedby', 'name-hint');
    }
  }

  nameInput.addEventListener('input', () => setNameError(null));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    formError.replaceChildren();
    const name = nameInput.value.trim();
    if (!name) {
      setNameError('Enter a project name.');
      nameInput.focus();
      return;
    }
    if (name.length > MAX_NAME) {
      setNameError(`Use at most ${MAX_NAME} characters.`);
      nameInput.focus();
      return;
    }
    setNameError(null);
    submit.disabled = true;
    submit.setAttribute('aria-busy', 'true');
    submit.textContent = 'Creating...';
    try {
      const project = await api.post('/projects', {
        name,
        realtime: toggles.realtime.checked,
        storage: toggles.storage.checked,
        functions: toggles.functions.checked,
      });
      if (!ctx.alive()) return;
      if (!project || typeof project.ref !== 'string') throw new Error('The server did not return a project reference.');
      ctx.navigate(`#/p/${enc(project.ref)}`);
    } catch (err) {
      if (!ctx.alive()) return;
      formError.replaceChildren(alertBox(errorMessage(err)));
      submit.disabled = false;
      submit.removeAttribute('aria-busy');
      submit.textContent = 'Create project';
    }
  });
}
