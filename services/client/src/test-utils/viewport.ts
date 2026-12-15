import { vi } from 'vitest';

// jsdom 31.1+ matches media queries against a fixed 1024px-wide screen, which
// compact breakpoints treat as narrow; wide-layout tests match no query.
export function stubWideViewport() {
  vi.stubGlobal('matchMedia', (media: string): MediaQueryList => ({
    media,
    matches: false,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }));
}
