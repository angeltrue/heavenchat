export type IconName = string;

/** ASCII skin hides decorative icons; emit a lightweight hidden placeholder. */
export function icon(_name: IconName, _size = 18): HTMLElement {
  const span = document.createElement('span');
  span.className = 'icon';
  span.setAttribute('aria-hidden', 'true');
  return span;
}
