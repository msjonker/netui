import { useState } from 'preact/hooks';

/**
 * Copies text; true only when it is on the clipboard. The Clipboard API exists
 * on HTTPS pages only. On plain HTTP the text is selected in a field and copied
 * from there. The field has to be in the open dialog `near` is in: a modal
 * dialog makes the rest of the page inert, where nothing can be selected (and
 * execCommand says true all the same).
 */
export async function copyText(text: string, near?: Element | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const back = document.activeElement;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.readOnly = true;
    ta.style.cssText = 'position:fixed;opacity:0';
    (near?.closest('dialog') ?? document.body).append(ta);
    ta.focus();
    ta.select();
    const ok = document.activeElement === ta && !!document.execCommand?.('copy');
    ta.remove();
    (back as HTMLElement | null)?.focus?.();
    return ok;
  }
}

/** For a Copy button: whether it just copied, and its click handler. */
export function useCopy(text: string): [boolean, (e: { currentTarget: Element }) => void] {
  const [copied, setCopied] = useState(false);
  return [
    copied,
    (e) =>
      void copyText(text, e.currentTarget).then((ok) => {
        if (!ok) return;
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }),
  ];
}
