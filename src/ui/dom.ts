export function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: {
    class?: string;
    text?: string;
    title?: string;
    id?: string;
    onClick?: (ev: MouseEvent) => void;
    type?: string;
    placeholder?: string;
    value?: string;
    disabled?: boolean;
    hidden?: boolean;
    role?: string;
    tabIndex?: number;
    attrs?: Record<string, string | number | boolean | undefined>;
    dataset?: Record<string, string>;
    on?: Partial<Record<keyof HTMLElementEventMap, (ev: Event) => void>>;
  },
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    if (props.class) el.className = props.class;
    if (props.text !== undefined) el.textContent = props.text;
    if (props.title !== undefined) el.title = props.title;
    if (props.id !== undefined) el.id = props.id;
    if (props.role !== undefined) el.setAttribute('role', props.role);
    if (props.tabIndex !== undefined) el.tabIndex = props.tabIndex;
    if (props.attrs) {
      for (const [k, v] of Object.entries(props.attrs)) {
        if (v === undefined || v === false) continue;
        el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    if (props.dataset) for (const [k, v] of Object.entries(props.dataset)) el.dataset[k] = v;
    if ('type' in el && props.type !== undefined) (el as HTMLInputElement | HTMLButtonElement).type = props.type;
    if ('placeholder' in el && props.placeholder !== undefined) (el as HTMLInputElement).placeholder = props.placeholder;
    if ('value' in el && props.value !== undefined) (el as HTMLInputElement).value = props.value;
    if ('disabled' in el && props.disabled) (el as HTMLButtonElement).disabled = true;
    if (props.hidden) (el as HTMLElement).hidden = true;
    if (props.onClick) el.addEventListener('click', props.onClick as (ev: Event) => void);
    if (props.on) {
      for (const [ev, fn] of Object.entries(props.on)) {
        if (fn) el.addEventListener(ev, fn);
      }
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    el.append(child);
  }
  return el;
}

export function button(label: string, opts: {
  class?: string;
  title?: string;
  icon?: Node;
  iconOnly?: boolean;
  onClick?: (ev: MouseEvent) => void;
  disabled?: boolean;
  type?: 'button' | 'submit';
  attrs?: Record<string, string | number | boolean | undefined>;
  dataset?: Record<string, string>;
}): HTMLButtonElement {
  const btn = createEl('button', {
    class: opts.class ?? 'btn',
    type: opts.type ?? 'button',
    title: opts.title,
    disabled: opts.disabled,
    attrs: { 'aria-label': opts.iconOnly ? label : opts.attrs?.['aria-label'], ...(opts.attrs ?? {}) },
    dataset: opts.dataset,
    on: opts.onClick ? { click: opts.onClick as (ev: Event) => void } : undefined,
  });
  if (opts.icon) btn.append(opts.icon);
  if (!opts.iconOnly) btn.append(createEl('span', { class: 'btn-label', text: label }));
  else btn.setAttribute('aria-label', label);
  return btn;
}

export function clearEl(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function setText(el: Element, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

export function focusFirst(root: ParentNode, selector = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'): void {
  const el = root.querySelector<HTMLElement>(selector);
  el?.focus({ preventScroll: true });
}

/** Small focus trap for dialogs. Returns a cleanup function. */
export function trapFocus(container: HTMLElement): () => void {
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== 'Tab') return;
    const nodes = Array.from(
      container.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (!nodes.length) {
      ev.preventDefault();
      return;
    }
    const first = nodes[0]!;
    const last = nodes[nodes.length - 1]!;
    if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  };
  container.addEventListener('keydown', onKey);
  return () => container.removeEventListener('keydown', onKey);
}

export function isMobileViewport(): boolean {
  return window.matchMedia('(max-width: 760px)').matches;
}
