// Shared presentational pieces.
import { h, icon, copyText } from './dom.js';

export const STATUS_LABEL = {
  CREATING: 'Creating',
  ACTIVE: 'Active',
  PAUSING: 'Pausing',
  PAUSED: 'Paused',
  RESUMING: 'Resuming',
  DELETING: 'Deleting',
  FAILED: 'Failed',
};

const TRANSITIONAL = new Set(['CREATING', 'PAUSING', 'RESUMING', 'DELETING']);
export const isTransitional = (status) => TRANSITIONAL.has(status);

export function statusBadge(status) {
  const known = Object.hasOwn(STATUS_LABEL, status);
  return h(
    'span',
    { class: `badge badge-${known ? status.toLowerCase() : 'unknown'}` },
    h('span', { class: 'badge-dot', 'aria-hidden': 'true' }),
    known ? STATUS_LABEL[status] : String(status ?? 'Unknown'),
  );
}

export function serviceChips(project) {
  const chips = [];
  if (project.realtime && project.realtime !== 'off') chips.push('Realtime');
  if (project.storage && project.storage !== 'off') chips.push('Storage');
  if (project.functions && project.functions !== 'off') chips.push('Edge Functions');
  return h(
    'ul',
    { class: 'chips', 'aria-label': 'Enabled services' },
    chips.length
      ? chips.map((label) => h('li', { class: 'chip' }, label))
      : h('li', { class: 'chip chip-muted' }, 'Core only'),
  );
}

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
export function formatDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '-' : dateFmt.format(d);
}

export function errorMessage(err) {
  return err instanceof Error && err.message ? err.message : 'Something went wrong.';
}

export function alertBox(message) {
  return h('div', { class: 'alert', role: 'alert' }, icon('warn'), h('span', null, message));
}

/** A labelled read-only field with a Copy button. `getValue` is read at click time. */
export function copyRow({ id, label, value, getValue, hint, placeholder, extra }) {
  const input = h('input', {
    id,
    class: 'input mono',
    type: 'text',
    readonly: true,
    spellcheck: 'false',
    autocomplete: 'off',
    value: value ?? '',
    placeholder,
  });
  const btnText = h('span', null, 'Copy');
  const status = h('span', { class: 'sr-only', role: 'status' });
  const btn = h('button', { type: 'button', class: 'btn btn-copy' }, icon('copy'), btnText);
  let timer = 0;
  btn.addEventListener('click', async () => {
    const text = getValue ? getValue() : input.value;
    if (!text) return;
    const ok = await copyText(text);
    btnText.textContent = ok ? 'Copied' : 'Copy failed';
    status.textContent = ok ? `${label} copied` : `Could not copy ${label}`;
    clearTimeout(timer);
    timer = setTimeout(() => {
      btnText.textContent = 'Copy';
      status.textContent = '';
    }, 1800);
  });
  const el = h(
    'div',
    { class: 'field' },
    h('label', { class: 'label', for: id }, label),
    h('div', { class: 'copy-row' }, input, extra ?? null, btn),
    status,
    hint ? h('p', { class: 'hint' }, hint) : null,
  );
  return { el, input, btn };
}

/**
 * In-page modal built on <dialog> (focus trap, Escape, inert background come with it).
 * `isReady` gates the confirm button; `onConfirm` may throw to show an inline error.
 */
export function openDialog({ title, description, body, confirmLabel, danger = false, isReady, onConfirm }) {
  const titleId = `dlg-${Math.random().toString(36).slice(2, 8)}`;
  const errorSlot = h('div', { class: 'slot' });
  const cancelBtn = h('button', { type: 'button', class: 'btn' }, 'Cancel');
  const confirmBtn = h('button', { type: 'submit', class: `btn ${danger ? 'btn-danger-solid' : 'btn-primary'}` }, confirmLabel);
  const form = h(
    'form',
    { class: 'dialog-form', novalidate: true },
    h('h2', { id: titleId, class: 'dialog-title' }, title),
    description ? h('p', { class: 'dialog-desc' }, description) : null,
    body ?? null,
    errorSlot,
    h('div', { class: 'dialog-actions' }, cancelBtn, confirmBtn),
  );
  const dlg = h('dialog', { class: 'dialog', 'aria-labelledby': titleId }, form);
  let busy = false;

  const sync = () => {
    confirmBtn.disabled = busy || (isReady ? !isReady() : false);
    cancelBtn.disabled = busy;
  };
  form.addEventListener('input', sync);
  cancelBtn.addEventListener('click', () => dlg.close());
  dlg.addEventListener('cancel', (e) => {
    if (busy) e.preventDefault();
  });
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg && !busy) dlg.close();
  });
  dlg.addEventListener('close', () => dlg.remove());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy || (isReady && !isReady())) return;
    busy = true;
    errorSlot.replaceChildren();
    confirmBtn.setAttribute('aria-busy', 'true');
    sync();
    try {
      await onConfirm();
      busy = false;
      dlg.close();
    } catch (err) {
      busy = false;
      errorSlot.replaceChildren(alertBox(errorMessage(err)));
      confirmBtn.removeAttribute('aria-busy');
      sync();
    }
  });

  document.body.append(dlg);
  sync();
  dlg.showModal();
  return dlg;
}
