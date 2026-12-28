export interface ClipboardReadResult {
  ok: boolean;
  text?: string;
  errorMessage?: string;
}

/**
 * Reads text from the browser clipboard ONLY when explicitly triggered by a user click.
 * Never polls, monitors, or silently reads the clipboard.
 */
export async function readClipboardText(): Promise<ClipboardReadResult> {
  const clipboard = globalThis.navigator?.clipboard;
  if (!clipboard || typeof clipboard.readText !== 'function') {
    return {
      ok: false,
      errorMessage:
        'Clipboard API is unavailable in this browser context. Please paste your CBP package manually into the input box.',
    };
  }

  try {
    const text = await clipboard.readText();
    if (!text || text.trim().length === 0) {
      return {
        ok: false,
        errorMessage:
          'Your clipboard appears to be empty. Copy an explicitly marked CBP package first, or paste manually.',
      };
    }
    return { ok: true, text };
  } catch {
    return {
      ok: false,
      errorMessage:
        'Clipboard permission was denied. Allow clipboard access in your browser settings or paste manually into the input box.',
    };
  }
}

/**
 * Copies text to the clipboard with an Android/fallback textarea path.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  const clipboard = globalThis.navigator?.clipboard;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy
    }
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.top = '-9999px';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    el.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}
