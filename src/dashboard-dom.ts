// DOM readers shared by the Chrome (Playwright) and ego adapters. Each function is
// serialized into the page (page.evaluate or an ego script), so it must stay
// self-contained: no imports, no references to other module-level names.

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
