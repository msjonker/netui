import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from './clipboard';

// jsdom has neither the Clipboard API nor execCommand; a page open over plain
// HTTP has only the latter.
const doc = document as Document & { execCommand?: unknown };

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard');
  Reflect.deleteProperty(document, 'execCommand');
  document.body.innerHTML = '';
});

/** What a browser would copy: the selection of the focused field. */
function onHttp(works = true) {
  const copied: { text: string; dialog: boolean }[] = [];
  doc.execCommand = vi.fn(() => {
    const el = document.activeElement as HTMLTextAreaElement;
    copied.push({ text: el.value.slice(el.selectionStart, el.selectionEnd), dialog: !!el.closest('dialog') });
    return works;
  });
  return copied;
}

describe('copyText', () => {
  it('uses the Clipboard API where there is one', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    expect(await copyText('a')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('a');
  });

  it('copies from inside the dialog its button is in: the page behind a modal dialog is inert', async () => {
    document.body.innerHTML = '<dialog open><button>Copy</button></dialog>';
    const button = document.querySelector('button')!;
    button.focus();
    const copied = onHttp();
    expect(await copyText('secret password', button)).toBe(true);
    expect(copied).toEqual([{ text: 'secret password', dialog: true }]);
    // Nothing left behind, and the button has the focus again.
    expect(document.querySelector('textarea')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('says so when nothing was copied', async () => {
    onHttp(false);
    expect(await copyText('a')).toBe(false);
    Reflect.deleteProperty(document, 'execCommand');
    expect(await copyText('a')).toBe(false);
  });
});
