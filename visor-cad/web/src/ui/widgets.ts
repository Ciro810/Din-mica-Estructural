// Componentes de interfaz: hoja inferior, avisos, indicador de trabajo y controles de formulario.
import { $, h, icon } from './dom';

let sheetOnClose: (() => void) | null = null;

export function isSheetOpen(): boolean {
  return !$('#sheet').hidden;
}

export function closeSheet() {
  const sheet = $('#sheet');
  if (sheet.hidden) return;
  sheet.hidden = true;
  $('#sheet-backdrop').hidden = true;
  $('#sheet-body').replaceChildren();
  const cb = sheetOnClose;
  sheetOnClose = null;
  cb?.();
}

/** Abre la hoja inferior con el contenido dado. */
export function openSheet(title: string, body: Node[], opts: { onClose?: () => void; actions?: Node[]; dim?: boolean } = {}) {
  closeSheet();
  $('#sheet-title').textContent = title;
  $('#sheet-actions').replaceChildren(...(opts.actions || []));
  $('#sheet-body').replaceChildren(...body);
  $('#sheet-body').scrollTop = 0;
  $('#sheet').hidden = false;
  // Las hojas de herramientas (dim: false) dejan seguir manipulando el visor
  $('#sheet-backdrop').hidden = opts.dim === false;
  sheetOnClose = opts.onClose || null;
}

export function initWidgets() {
  $('#sheet-backdrop').addEventListener('click', closeSheet);
  $('#sheet-close').append(icon('close'));
  $('#sheet-close').addEventListener('click', closeSheet);
}

let toastTimer = 0;
export function toast(message: string, ms = 2800) {
  const t = $('#toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), ms);
}

/** Muestra/actualiza el indicador de trabajo. `fraction` (0–1) dibuja una barra de avance. */
export function busy(message: string | null, fraction?: number) {
  const b = $('#busy');
  if (message === null) {
    b.hidden = true;
    return;
  }
  $('#busy-text').textContent = message;
  const bar = $('#busy-bar');
  if (fraction === undefined) bar.hidden = true;
  else {
    bar.hidden = false;
    ($('#busy-fill') as HTMLElement).style.width = Math.round(Math.max(0, Math.min(1, fraction)) * 100) + '%';
  }
  b.hidden = false;
}

export function alertDialog(title: string, message: string, detail?: string) {
  openSheet(title, [h('p', { class: 'dialog-text' }, message), detail ? h('pre', { class: 'dialog-detail' }, detail) : null, h('button', { class: 'btn primary block', onclick: closeSheet }, 'Entendido')].filter(Boolean) as Node[]);
}

// ───────────── controles ─────────────

export function field(label: string, control: Node, hint?: string): HTMLElement {
  return h('div', { class: 'field' }, h('div', { class: 'field-label' }, label), control, hint ? h('div', { class: 'field-hint' }, hint) : null);
}

export interface Option<T> {
  value: T;
  label: string;
}

export function segmented<T extends string | number>(options: Option<T>[], value: T, onChange: (v: T) => void): HTMLElement {
  const wrap = h('div', { class: 'segmented', role: 'radiogroup' });
  const buttons: HTMLButtonElement[] = [];
  options.forEach((o) => {
    const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(o.value === value) }, o.label);
    b.addEventListener('click', () => {
      buttons.forEach((x) => x.setAttribute('aria-checked', 'false'));
      b.setAttribute('aria-checked', 'true');
      onChange(o.value);
    });
    buttons.push(b);
    wrap.append(b);
  });
  return wrap;
}

export function select<T extends string | number>(options: Option<T>[], value: T, onChange: (v: T) => void): HTMLSelectElement {
  const s = h('select', { class: 'select' });
  options.forEach((o, i) => {
    const opt = h('option', { value: String(i) }, o.label);
    if (o.value === value) opt.selected = true;
    s.append(opt);
  });
  s.addEventListener('change', () => onChange(options[Number(s.value)].value));
  return s;
}

export function toggle(label: string, value: boolean, onChange: (v: boolean) => void, hint?: string): HTMLElement {
  const input = h('input', { type: 'checkbox', class: 'switch' });
  input.checked = value;
  input.addEventListener('change', () => onChange(input.checked));
  return h('label', { class: 'toggle-row' }, h('span', { class: 'toggle-text' }, h('span', null, label), hint ? h('small', null, hint) : null), input);
}

export function textInput(value: string, onChange: (v: string) => void, placeholder = ''): HTMLInputElement {
  const i = h('input', { type: 'text', class: 'input', placeholder, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  i.value = value;
  i.addEventListener('input', () => onChange(i.value));
  return i;
}
