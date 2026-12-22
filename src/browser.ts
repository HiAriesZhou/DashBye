export type BrowserMode = 'chrome' | 'ego';

export type EgoConfig = {
  bin: string;
  profile?: string | undefined;
  space?: string | undefined;
};

export function browserMode(env: NodeJS.ProcessEnv = process.env): BrowserMode {
  const raw = env.DASHBYE_BROWSER?.trim().toLowerCase();
  if (!raw || raw === 'chrome') return 'chrome';
  if (raw === 'ego') return 'ego';
  throw new Error('DASHBYE_BROWSER must be "chrome" or "ego"');
}

export function egoConfig(env: NodeJS.ProcessEnv = process.env): EgoConfig {
  return {
    bin: env.DASHBYE_EGO_BIN?.trim() || 'ego-browser',
    profile: env.DASHBYE_EGO_PROFILE?.trim() || undefined,
    space: env.DASHBYE_EGO_SPACE?.trim() || undefined,
  };
}

export function egoSpaceName(itemId?: string, explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed;
  if (itemId) return `dashbye-${itemId.slice(0, 8)}`;
  return 'dashbye';
}
