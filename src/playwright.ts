import type { BrowserType } from 'playwright-core';

type PlaywrightLoader = () => Promise<{ chromium: BrowserType }>;

const defaultLoader: PlaywrightLoader = () => import('playwright-core');
let chromiumPromise: Promise<BrowserType> | null = null;

function isMissingPlaywrightError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return false;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('playwright-core');
}

// playwright-core is an optional dependency: ego-browser, Edge, Firefox, validate,
// and init do not need it. Only the dedicated-Chrome CDP paths load it on demand.
export async function loadChromium(loader: PlaywrightLoader = defaultLoader): Promise<BrowserType> {
  const load = () => loader()
    .then(mod => mod.chromium)
    .catch(error => {
      if (loader === defaultLoader) chromiumPromise = null;
      if (isMissingPlaywrightError(error)) {
        throw new Error(
          'playwright-core is not installed; install it ("npm install playwright-core") for Chrome mode, or set DASHBYE_BROWSER=ego for read-only ego-browser mode',
        );
      }
      throw error;
    });
  if (loader !== defaultLoader) return load();
  chromiumPromise ??= load();
  return chromiumPromise;
}
