// Page-side: draws on a results page before its screenshot. Only the picture changes: nothing is requested,
// and nothing of Google's is clicked or removed.
//
// `decoratePage` is sent to the browser as source text, so it must be self-contained. Styles are set through
// the CSSOM, which a page's Content Security Policy does not block.
import type { Decoration, SerpDecorateSource } from '../contracts/index.ts';

function decoratePage(d: Decoration): void {
  const own = 'data-rankcheck-decoration';
  const outlined = 'data-rankcheck-outlined';
  const css = (el: HTMLElement, styles: Record<string, string>): void => {
    for (const [name, value] of Object.entries(styles)) el.style.setProperty(name, value, 'important');
  };
  const create = (tag: string, kind: string, text: string, styles: Record<string, string>): HTMLElement => {
    const el = document.createElement(tag);
    el.setAttribute(own, kind);
    el.textContent = text;
    css(el, styles);
    return el;
  };

  // Calling again replaces the earlier decoration.
  for (const old of document.querySelectorAll(`[${own}]`)) old.remove();
  for (const old of document.querySelectorAll<HTMLElement>(`[${outlined}]`)) {
    old.style.removeProperty('outline');
    old.style.removeProperty('outline-offset');
    old.removeAttribute(outlined);
  }

  const numbers = d.fallbackNumbers;
  if (numbers) {
    // Where the extension draws its numbers (just left of the result), but as a coloured badge.
    document.querySelectorAll(numbers.resultSelector).forEach((item, index) => {
      const badge = create('span', 'number', String(numbers.start + index + 1), {
        position: 'absolute',
        'margin-inline-start': '-1.9rem',
        padding: '0 4px',
        border: '1px dashed #ffffff',
        'border-radius': '3px',
        background: '#7b1fa2',
        color: '#ffffff',
        font: 'bold 12px/16px Arial, sans-serif',
        'z-index': '2147483646',
      });
      badge.title = numbers.label;
      item.prepend(badge);
    });
  }

  if (d.highlightIndex !== null) {
    // The element `analyse` read at this index; the selector is the fallback when only numbers were asked for.
    const target =
      document.querySelector<HTMLElement>(`[data-rankcheck-index="${d.highlightIndex}"]`) ??
      (numbers ? document.querySelectorAll<HTMLElement>(numbers.resultSelector)[d.highlightIndex] : undefined);
    if (target) {
      target.setAttribute(outlined, '');
      css(target, { outline: '3px solid #d93025', 'outline-offset': '2px' });
    }
  }

  const lines = [d.banner, numbers?.label].filter((line): line is string => Boolean(line));
  if (lines.length > 0) {
    const banner = create('div', 'banner', lines.join('\n'), {
      display: 'block',
      position: 'relative',
      'z-index': '2147483647',
      'box-sizing': 'border-box',
      width: '100%',
      margin: '0',
      padding: '6px 12px',
      background: '#202124',
      color: '#ffffff',
      font: '13px/18px Arial, sans-serif',
      'text-align': 'left',
      'white-space': 'pre-wrap',
      'overflow-wrap': 'anywhere',
    });
    // In the document flow above <body>, so a full-page screenshot includes it and it covers nothing. <body>
    // becomes the containing block, which moves Google's absolutely positioned header down with the page.
    document.documentElement.insertBefore(banner, document.body);
    document.body.setAttribute('data-rankcheck-shifted', '');
    document.body.style.setProperty('position', 'relative', 'important');
  } else if (document.body.hasAttribute('data-rankcheck-shifted')) {
    document.body.removeAttribute('data-rankcheck-shifted');
    document.body.style.removeProperty('position');
  }
}

export const SERP_DECORATE_SOURCE: SerpDecorateSource = decoratePage.toString();
