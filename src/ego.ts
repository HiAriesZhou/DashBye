import { spawn } from 'node:child_process';
import { egoConfig, egoSpaceName, type EgoConfig } from './browser.js';
import { publicErrorMessage } from './security.js';

export const EGO_RESULT_MARKER = '__DASHBYE_EGO_RESULT__:';

export type EgoProfile = {
  id: string;
  name: string;
  isDefault?: boolean;
};

export type EgoTaskSpaceSummary = {
  id: number;
  name?: string;
  ownership?: string;
  profileId?: string;
  profileName?: string;
  createdBy?: string;
};

export type EgoRunnerOptions = {
  bin?: string;
  timeoutMs?: number;
};

export type EgoRunner = (script: string, options?: EgoRunnerOptions) => Promise<unknown>;

export type EgoDoctorResult = {
  connected: boolean;
  matchingEditTabs: number;
  dashboardTabs: number;
  browser: 'ego';
  profileId?: string;
  spaceName?: string;
  userControl?: boolean;
  error?: string;
};

export type EgoLoginResult = {
  spaceName: string;
  profileId: string;
  created: boolean;
  handedOff: boolean;
};

export function resolveEgoProfile(profiles: EgoProfile[], requested?: string): EgoProfile {
  if (!profiles.length) throw new Error('ego-browser has no available profiles');
  const query = requested?.trim();
  if (query) {
    const exact = profiles.filter(profile => profile.id === query || profile.name === query);
    if (exact.length === 1) return exact[0]!;
    if (exact.length > 1) throw new Error(`ego-browser profile is ambiguous: ${query}`);
    const lower = query.toLowerCase();
    const insensitive = profiles.filter(profile => profile.id.toLowerCase() === lower || profile.name.toLowerCase() === lower);
    if (insensitive.length === 1) return insensitive[0]!;
    if (insensitive.length > 1) throw new Error(`ego-browser profile is ambiguous: ${query}`);
    throw new Error(`ego-browser profile not found: ${query}`);
  }
  const preferred = profiles.find(profile => profile.isDefault === true);
  if (preferred) return preferred;
  if (profiles.length === 1) return profiles[0]!;
  throw new Error('multiple ego-browser profiles found; set DASHBYE_EGO_PROFILE');
}

export function parseEgoOutput(stdout: string, marker = EGO_RESULT_MARKER): unknown {
  const lines = stdout.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.startsWith(marker)) continue;
    try {
      return JSON.parse(line.slice(marker.length));
    } catch {
      throw new Error('ego-browser returned invalid JSON output');
    }
  }
  throw new Error('ego-browser returned no result');
}

export function sanitizeEgoError(error: unknown, stderr = ''): Error {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : '';
  if (code === 'ENOENT') {
    return new Error('ego-browser CLI was not found; install ego-browser or set DASHBYE_EGO_BIN');
  }
  const combined = `${error instanceof Error ? error.message : ''}\n${stderr}`.trim();
  if (/ECONNREFUSED|not running|cannot connect|connection refused|socket hang up/i.test(combined)) {
    return new Error('ego-browser is not running; start ego-browser and retry');
  }
  const firstStderr = stderr
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0 && !line.startsWith(EGO_RESULT_MARKER));
  if (firstStderr) return new Error(publicErrorMessage(new Error(firstStderr)));
  return new Error(publicErrorMessage(error));
}

export async function runEgoScript(script: string, options: EgoRunnerOptions = {}): Promise<unknown> {
  const bin = options.bin ?? egoConfig().bin;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const wrapped = `async function __dashbyeMain() {\n${script}\n}\nconst __dashbyeResult = await __dashbyeMain();\nconsole.log(${JSON.stringify(EGO_RESULT_MARKER)} + JSON.stringify(__dashbyeResult ?? null));\n`;

  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    child.stdout.on('data', chunk => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr.on('data', chunk => stderrChunks.push(Buffer.from(chunk)));
    child.on('error', error => {
      clearTimeout(timer);
      reject(sanitizeEgoError(error));
    });
    child.on('close', exitCode => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        reject(new Error(`ego-browser command timed out after ${Math.round(timeoutMs / 1000)}s`));
        return;
      }
      if (exitCode !== 0) {
        reject(sanitizeEgoError(new Error(`ego-browser exited with code ${exitCode}`), stderr));
        return;
      }
      try {
        // ego-browser nodejs writes console.log output to stderr when invoked non-interactively.
        resolve(parseEgoOutput(`${stdout}\n${stderr}`));
      } catch (error) {
        reject(sanitizeEgoError(error, stderr));
      }
    });

    child.stdin.end(wrapped);
  });
}

// How to enter DashBye's own task space, from listTaskSpaces() ownership (ego lite
// 2.3.1 reports no separate state field): 'agent' is still ours, 'agentDelegatedToUser'
// was handed to the person (doctor --login) and must be taken back, and 'user' means
// a finished space that kept the person's pages, which ego resumes by claiming.
export type EgoSpaceEntry = 'create' | 'use' | 'takeOver' | 'claim';
export function egoSpaceEntry(space: { ownership?: string | undefined } | null): EgoSpaceEntry {
  if (!space) return 'create';
  if (space.ownership === 'agentDelegatedToUser') return 'takeOver';
  if (space.ownership === 'user') return 'claim';
  return 'use';
}

// Inline helper shared by ego scripts to resolve profiles and locate DashBye's
// dedicated task space without ever claiming or closing unrelated user spaces.
export const EGO_PROFILE_HELPER = `
const egoSpaceEntry = ${egoSpaceEntry.toString()};
async function enterDedicatedSpace(existing, spaceName, profileId) {
  const entry = egoSpaceEntry(existing);
  if (entry === 'create') return { task: await createTaskSpace(spaceName, { profileId }), created: true };
  if (entry === 'takeOver') return { task: await takeOverTaskSpace(existing.id), created: false };
  if (entry === 'claim') return { task: await claimTaskSpace(existing.id), created: false };
  return { task: await useTaskSpace(existing.id), created: false };
}
function resolveProfile(list, requested) {
  if (!Array.isArray(list) || !list.length) throw new Error('ego-browser has no available profiles');
  const query = typeof requested === 'string' ? requested.trim() : '';
  if (query) {
    const exact = list.filter(p => p.id === query || p.name === query);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) throw new Error('ego-browser profile is ambiguous: ' + query);
    const lower = query.toLowerCase();
    const insensitive = list.filter(p => String(p.id).toLowerCase() === lower || String(p.name).toLowerCase() === lower);
    if (insensitive.length === 1) return insensitive[0];
    if (insensitive.length > 1) throw new Error('ego-browser profile is ambiguous: ' + query);
    throw new Error('ego-browser profile not found: ' + query);
  }
  const preferred = list.find(p => p.isDefault === true);
  if (preferred) return preferred;
  if (list.length === 1) return list[0];
  throw new Error('multiple ego-browser profiles found; set DASHBYE_EGO_PROFILE');
}
function findDedicatedSpace(spaces, spaceName, profileId) {
  return (spaces || []).find(s => s.name === spaceName && (!profileId || !s.profileId || s.profileId === profileId)) || null;
}
function isDashUrl(value) {
  try {
    const url = new URL(value);
    return (url.hostname === 'chrome.google.com' || url.hostname === 'chromewebstore.google.com')
      && url.pathname.split('/').includes('devconsole');
  } catch { return false; }
}
function isExactEdit(value, itemId) {
  if (!itemId) return false;
  try {
    const url = new URL(value);
    const seg = url.pathname.split('/').filter(Boolean);
    const idx = seg.indexOf(itemId);
    return (url.hostname === 'chrome.google.com' || url.hostname === 'chromewebstore.google.com')
      && idx >= 0 && seg[idx + 1] === 'edit';
  } catch { return false; }
}
`;

export async function egoDoctor(options: { itemId?: string | undefined; config?: EgoConfig; runner?: EgoRunner } = {}): Promise<EgoDoctorResult> {
  const config = options.config ?? egoConfig();
  const runner = options.runner ?? runEgoScript;
  const spaceName = egoSpaceName(options.itemId, config.space);
  const payload = { itemId: options.itemId ?? null, requestedProfile: config.profile ?? null, spaceName };
  const script = `
${EGO_PROFILE_HELPER}
const input = ${JSON.stringify(payload)};
const profs = await profiles();
const profile = resolveProfile(profs, input.requestedProfile);
const spaces = await listTaskSpaces();
const space = findDedicatedSpace(spaces, input.spaceName, profile.id);
if (!space) {
  return { connected: true, matchingEditTabs: 0, dashboardTabs: 0, browser: 'ego', profileId: profile.id, spaceName: input.spaceName };
}
const entry = egoSpaceEntry(space);
if (entry === 'takeOver') {
  return { connected: true, matchingEditTabs: 0, dashboardTabs: 0, browser: 'ego', profileId: profile.id, spaceName: input.spaceName, userControl: true };
}
// doctor only looks: it never claims a space the person holds.
if (entry !== 'use') {
  return { connected: true, matchingEditTabs: 0, dashboardTabs: 0, browser: 'ego', profileId: profile.id, spaceName: input.spaceName };
}
let task;
try {
  task = await useTaskSpace(space.id);
} catch {
  return { connected: true, matchingEditTabs: 0, dashboardTabs: 0, browser: 'ego', profileId: profile.id, spaceName: input.spaceName };
}
const tabs = await task.tabs();
const urls = tabs.map(t => String(t.url || ''));
return {
  connected: true,
  matchingEditTabs: urls.filter(u => isExactEdit(u, input.itemId)).length,
  dashboardTabs: urls.filter(u => isDashUrl(u)).length,
  browser: 'ego',
  profileId: profile.id,
  spaceName: input.spaceName,
};
`;
  try {
    const raw = await runner(script, { bin: config.bin, timeoutMs: 30_000 }) as EgoDoctorResult;
    return {
      connected: Boolean(raw?.connected),
      matchingEditTabs: Number(raw?.matchingEditTabs ?? 0),
      dashboardTabs: Number(raw?.dashboardTabs ?? 0),
      browser: 'ego',
      ...(raw?.profileId ? { profileId: raw.profileId } : {}),
      ...(raw?.spaceName ? { spaceName: raw.spaceName } : {}),
      ...(raw?.userControl ? { userControl: true } : {}),
    };
  } catch (error) {
    return {
      connected: false,
      matchingEditTabs: 0,
      dashboardTabs: 0,
      browser: 'ego',
      spaceName,
      error: publicErrorMessage(error),
    };
  }
}

export async function egoOpenForLogin(options: { itemId?: string | undefined; config?: EgoConfig; runner?: EgoRunner } = {}): Promise<EgoLoginResult> {
  const config = options.config ?? egoConfig();
  const runner = options.runner ?? runEgoScript;
  const spaceName = egoSpaceName(options.itemId, config.space);
  const payload = { requestedProfile: config.profile ?? null, spaceName };
  const script = `
${EGO_PROFILE_HELPER}
const input = ${JSON.stringify(payload)};
const profs = await profiles();
const profile = resolveProfile(profs, input.requestedProfile);
const spaces = await listTaskSpaces();
const existing = findDedicatedSpace(spaces, input.spaceName, profile.id);
if (egoSpaceEntry(existing) === 'takeOver') {
  return { spaceName: input.spaceName, profileId: profile.id, created: false, handedOff: false };
}
const { task, created } = await enterDedicatedSpace(existing, input.spaceName, profile.id);
const tabs = await task.tabs();
const agentTab = tabs.find(t => t.openedBy !== 'unknown') || null;
const page = agentTab ? agentTab.page : await task.newPage();
const currentUrl = await page.url();
const onGoogleAuth = (() => { try { return new URL(currentUrl).hostname === 'accounts.google.com'; } catch { return false; } })();
if (!isDashUrl(currentUrl) && !onGoogleAuth) {
  await page.goto('https://chromewebstore.google.com/devconsole');
}
await task.handOff();
return { spaceName: input.spaceName, profileId: profile.id, created, handedOff: true };
`;
  return await runner(script, { bin: config.bin, timeoutMs: 45_000 }) as EgoLoginResult;
}
