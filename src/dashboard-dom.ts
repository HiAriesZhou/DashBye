// DOM and URL helpers shared by the Chrome (Playwright) and ego adapters. Each
// function may be serialized into a page or an ego script, so it must stay
// self-contained: no imports, no references to other module-level names.

export type DashboardSection = 'Package' | 'Store listing' | 'Privacy';

export function isDashboardUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.hostname === 'chrome.google.com' || url.hostname === 'chromewebstore.google.com')
      && url.pathname.split('/').includes('devconsole');
  } catch {
    return false;
  }
}

export function isExactItemEditUrl(value: string, itemId: string): boolean {
  if (!itemId) return false;
  try {
    const url = new URL(value);
    const segments = url.pathname.split('/').filter(Boolean);
    const itemIndex = segments.indexOf(itemId);
    return (url.hostname === 'chrome.google.com' || url.hostname === 'chromewebstore.google.com')
      && itemIndex >= 0 && segments[itemIndex + 1] === 'edit';
  } catch {
    return false;
  }
}

export function itemEditUrlFromDashboardUrl(value: string, itemId: string): string | null {
  try {
    const url = new URL(value);
    if (url.hostname !== 'chrome.google.com' && url.hostname !== 'chromewebstore.google.com') return null;
    const segments = url.pathname.split('/').filter(Boolean);
    const dashboardIndex = segments.indexOf('devconsole');
    const publisherId = segments[dashboardIndex + 1];
    if (dashboardIndex < 0 || !publisherId || publisherId === itemId) return null;
    url.pathname = `/${[...segments.slice(0, dashboardIndex + 2), itemId, 'edit'].join('/')}`;
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

// Section URL for the exact item only, built from the current edit URL on a
// Dashboard host. Query and fragment are dropped.
export function itemSectionUrl(value: string, itemId: string, name: DashboardSection): string | null {
  const suffixes: Record<DashboardSection, string> = { Package: '/package', 'Store listing': '/listing', Privacy: '/privacy' };
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || (url.hostname !== 'chrome.google.com' && url.hostname !== 'chromewebstore.google.com')) return null;
    const segments = url.pathname.split('/').filter(Boolean);
    const itemIndex = segments.indexOf(itemId);
    if (!segments.includes('devconsole') || itemIndex < 0 || segments[itemIndex + 1] !== 'edit') return null;
    return `${url.origin}/${segments.slice(0, itemIndex + 2).join('/')}${suffixes[name]}`;
  } catch {
    return null;
  }
}

// The Dashboard renders some comboboxes as an aria-labelled <input> whose value is
// the selection (Official URL), and others as Material selects whose innerText
// repeats the floating label ("Category Category Category Tools").
export function readSelectedCombo(prefix: string): string {
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const combos = Array.from(document.querySelectorAll<HTMLElement>('[role="combobox"]')).filter(element => {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && getComputedStyle(element).visibility === 'visible';
  });
  const combo = combos.find(element => normalize(element.getAttribute('aria-label') ?? '') === prefix)
    ?? combos.find(element => normalize(element.innerText).includes(prefix));
  if (!combo) throw new Error(`Dashboard combobox not found: ${prefix}`);
  if (combo.tagName === 'INPUT') return normalize((combo as HTMLInputElement).value);
  let text = normalize(combo.innerText);
  while (text.startsWith(prefix)) {
    const rest = text.slice(prefix.length).trim();
    if (!rest) break;
    text = rest;
  }
  return text;
}

export function clickCombo(prefix: string): void {
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const combos = Array.from(document.querySelectorAll<HTMLElement>('[role="combobox"]')).filter(element => {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && getComputedStyle(element).visibility === 'visible';
  });
  const combo = combos.find(element => normalize(element.getAttribute('aria-label') ?? '') === prefix)
    ?? combos.find(element => normalize(element.innerText).includes(prefix));
  if (!combo) throw new Error(`Dashboard combobox not found: ${prefix}`);
  combo.click();
}

type RemoteCodeCard = {
  innerText?: string;
  querySelector: (selector: string) => unknown;
  querySelectorAll: (selector: string) => ArrayLike<{ checked?: boolean }>;
};

// "Remote code" also appears in permission justifications, so only a card with the
// yes/no radios counts. The Dashboard omits the card for some items; that reads as
// "no remote code". More than one candidate is ambiguous and stops the read.
export function readRemoteCode(cards: RemoteCodeCard[]): { remoteUses: boolean; remoteJustification: string } {
  const remoteCards = cards.filter(el =>
    (el.innerText || '').toLowerCase().includes('remote code')
    && Boolean(el.querySelector('input[type="radio"]')),
  );
  if (remoteCards.length > 1) throw new Error('Dashboard section is ambiguous: Remote code');
  const remoteCard = remoteCards[0];
  if (!remoteCard) return { remoteUses: false, remoteJustification: '' };
  const radios = remoteCard.querySelectorAll('input[type="radio"]');
  const remoteUses = Boolean(radios[1] && radios[1].checked);
  const textarea = remoteCard.querySelector('textarea') as { value?: string } | null;
  const remoteJustification = textarea ? (textarea.value || '') : '';
  return { remoteUses, remoteJustification };
}
