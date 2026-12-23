import { readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { assertNoFirefoxPathOverrides, optional, type Args } from './args.js';
import { browserMode, egoConfig } from './browser.js';
import { isDashboardUrl, isExactItemEditUrl } from './dashboard-dom.js';
import { assertDraftEditable, assertPlanWritable } from './edit-lock.js';
import { formatDoctor, formatSyncResult, formatValidation } from './format.js';
import { sha256 } from './hash.js';
import { combinePlans, confirmQuestion, formatMultiPlan, parsePlanFile, planForRun, selectStores, storesToRun, type MultiPlan, type StorePlans } from './multi-plan.js';
import { projectStateDir, writePrivateFile } from './paths.js';
import { loadChromium } from './playwright.js';
import { DEFAULT_ENDPOINT, loadProject, type ProjectSetup } from './project.js';
import { applyWithRetry, settleReadBack } from './read-back.js';
import { createDesiredState, createReconciliationPlan, publicDashboardState, remainingWithinApproved, type DashboardState, type ReconciliationPlan } from './reconcile.js';
import { writeReleaseLock } from './release-lock.js';
import { normalizeLoopbackEndpoint, publicErrorMessage } from './security.js';
import { STORE_LABELS, type StoreId } from './stores/types.js';
import { isFailedResult, syncOutcome } from './sync-outcome.js';
import { formatTextChanges, type TextChange } from './text-preview.js';
import { discoverConfig, loadWorkspace, validateWorkspace, type LoadedWorkspace, type WorkspaceOverrides } from './workspace.js';
import type { EgoDoctorResult } from './ego.js';
import type { EdgePlan, EdgeUploadRecord } from './stores/edge/index.js';
import type { FirefoxPlan } from './stores/firefox/plan.js';
import type { SubmitResult } from './stores/firefox/submit.js';

const READ_BACK_ATTEMPTS = 6;
const READ_BACK_DELAY_MS = 5_000;

export const WORKSPACE_KEYS = [['project', 'project'], ['artifact', 'artifact'], ['resources', 'resources'], ['item-id', 'itemId'], ['language', 'language'], ['endpoint', 'endpoint']] as const;

export function workspaceValues(args: Args): WorkspaceOverrides {
  return Object.fromEntries(WORKSPACE_KEYS
    .map(([flag, key]) => [key, optional(args, flag)] as const)
    .filter((entry): entry is readonly [typeof entry[0], string] => entry[1] !== undefined));
}

// Readable summaries for people at a terminal; JSON for agents, pipes, and --json.
const readable = (args: Args) => args.json !== true && process.stdout.isTTY === true;
const interactive = (args: Args) => args['non-interactive'] !== true && process.stdin.isTTY === true && process.stdout.isTTY === true;
const notify = (message: string) => console.error(message);

async function selectedConfig(args: Args): Promise<string> {
  const explicit = optional(args, 'config');
  if (explicit) return resolve(explicit);
  const discovered = await discoverConfig(optional(args, 'project') ?? process.cwd());
  if (!discovered) throw new Error('no dashbye.config.yml found; run dashbye init');
  return discovered;
}

async function loadSetup(args: Args) {
  const configPath = await selectedConfig(args);
  const setup = await loadProject(configPath);
  return { configPath, setup, stores: selectStores(setup.stores, optional(args, 'store')) };
}

const statePath = (configPath: string, file: string) => join(projectStateDir(configPath), file);

async function emit(args: Args, value: unknown, summary: () => string): Promise<void> {
  const json = `${JSON.stringify(value, null, 2)}\n`;
  const output = optional(args, 'output');
  if (output) await writeFile(resolve(output), json, { mode: 0o600 });
  console.log(readable(args) ? summary() : json.trimEnd());
}

async function validate(args: Args) {
  const { configPath, setup, stores } = await loadSetup(args);
  assertNoFirefoxPathOverrides(stores, args);
  const { validateStores } = await import('./stores/validate.js');
  const checked = await validateStores(configPath, setup, stores, workspaceValues(args));
  const valid = !checked.issues.some(issue => issue.severity === 'error');
  // Chrome's summary stays at the top level for agents written against 0.3.
  const result = { ...(checked.chrome ?? {}), stores, packages: checked.packages, issues: checked.issues, hints: checked.hints, valid };
  await emit(args, result, () => formatValidation(checked));
  if (!valid) throw new Error('validation failed');
}

type DoctorBrowser = { connected: boolean; matchingEditTabs: number; dashboardTabs: number; noWindow?: boolean; error?: string } | EgoDoctorResult;

const NO_WINDOW: DoctorBrowser = { connected: false, matchingEditTabs: 0, dashboardTabs: 0, noWindow: true, error: 'running without an open window' };

function assertChromeWriteSupported(): void {
  if (browserMode() === 'ego') {
    throw new Error('DASHBYE_BROWSER=ego is read-only (doctor, plan): unset it to write the Chrome draft with the dedicated Chrome, or pass --store without chrome');
  }
}

async function doctorBrowser(endpoint: string, itemId: string | undefined): Promise<DoctorBrowser> {
  if (browserMode() === 'ego') {
    const { egoDoctor } = await import('./ego.js');
    return egoDoctor({ itemId, config: egoConfig() });
  }
  const { chromeStatus, countPageTargets, endpointReachable, isNoWindowError } = await import('./chrome.js');
  if (await chromeStatus(endpoint, { reachable: endpointReachable, pageTargets: countPageTargets }) === 'no-window') return NO_WINDOW;
  try {
    const chromium = await loadChromium();
    const connection = await chromium.connectOverCDP(endpoint, { timeout: 5_000 });
    const pages = connection.contexts().flatMap(context => context.pages());
    const tabs = itemId ? pages.filter(page => isExactItemEditUrl(page.url(), itemId)) : [];
    return { connected: true, matchingEditTabs: tabs.length, dashboardTabs: pages.filter(page => isDashboardUrl(page.url())).length };
  } catch (error) {
    if (isNoWindowError(error)) return NO_WINDOW;
    return { connected: false, matchingEditTabs: 0, dashboardTabs: 0, error: publicErrorMessage(error) };
  }
}

async function doctor(args: Args) {
  if (args.login === true) await openForLogin(args);
  const { configPath, setup } = await loadSetup(args);
  const workspace = setup.targets.chrome ? await loadWorkspace(configPath, workspaceValues(args)) : null;
  const issues = workspace ? validateWorkspace(workspace) : [];
  const endpoint = optional(args, 'endpoint') ? normalizeLoopbackEndpoint(optional(args, 'endpoint')!) : setup.endpoint;
  const browser = await doctorBrowser(endpoint, workspace?.config.target.itemId);
  const result = { config: basename(configPath), stores: setup.stores, artifactVersion: workspace?.artifact.manifest.version ?? null, issues, browser };
  await emit(args, result, () => formatDoctor({ ...result, artifactVersion: result.artifactVersion ?? 'n/a' }));
}

// Only the endpoint is needed, so a missing build or incomplete resources must not
// prevent opening Chrome for sign-in.
async function chromeEndpoint(args: Args): Promise<string> {
  const explicit = optional(args, 'endpoint');
  if (explicit) return normalizeLoopbackEndpoint(explicit);
  const config = optional(args, 'config') ? resolve(optional(args, 'config')!) : await discoverConfig(optional(args, 'project') ?? process.cwd());
  return config ? (await loadProject(config)).endpoint : DEFAULT_ENDPOINT;
}

async function bestEffortItemId(args: Args): Promise<string | undefined> {
  const explicit = optional(args, 'item-id');
  if (explicit) return explicit;
  const config = optional(args, 'config') ? resolve(optional(args, 'config')!) : await discoverConfig(optional(args, 'project') ?? process.cwd());
  if (!config) return undefined;
  try {
    return (await loadProject(config, { resolveVersions: false })).targets.chrome?.itemId;
  } catch {
    return undefined;
  }
}

// `doctor --login`: open the dedicated browser so the person can sign in to the stores.
async function openForLogin(args: Args) {
  if (browserMode() === 'ego') {
    const [{ egoOpenForLogin }, itemId] = await Promise.all([import('./ego.js'), bestEffortItemId(args)]);
    const { spaceName, profileId, handedOff } = await egoOpenForLogin({ itemId, config: egoConfig() });
    const state = handedOff
      ? `Opened ego task space "${spaceName}" (${profileId}) and handed off control`
      : `Already waiting for sign-in in ego task space "${spaceName}" (${profileId})`;
    notify(`${state}. Sign in to Chrome Web Store in ego-browser.`);
    return;
  }
  const [{ ensureChrome }, endpoint] = await Promise.all([import('./chrome.js'), chromeEndpoint(args)]);
  const { launched, windowOpened } = await ensureChrome(endpoint, { launch: true });
  const state = launched ? 'Opened the dedicated DashBye Chrome' : windowOpened ? 'Opened a Dashboard window in the running DashBye Chrome' : 'Already running: the dedicated DashBye Chrome';
  notify(`${state} at ${endpoint}. Sign in to the store dashboards in that window.`);
}

async function dashboardPage(args: Args, workspace: LoadedWorkspace) {
  const { openDashboard } = await import('./session.js');
  const { endpoint, itemId } = workspace.config.target;
  const [opened, { display }] = await Promise.all([
    openDashboard(endpoint, itemId, { launch: args['no-launch'] !== true, waitForLogin: interactive(args), notify }),
    loadProject(workspace.configPath, { resolveVersions: false }),
  ]);
  const { page } = opened;
  // Optional: keep DashBye's window on its own display (browser.display).
  if (display) {
    const { placeOnDisplay } = await import('./displays.js');
    const session = await page.context().newCDPSession(page) as unknown as Parameters<typeof placeOnDisplay>[0];
    const placed = await placeOnDisplay(session, display, { notify }).catch(error => notify(`could not move the DashBye window: ${publicErrorMessage(error)}`));
    if (placed === 'moved') notify(`Moved the DashBye window to display "${display}".`);
  }
  return page;
}

async function chromeWorkspace(args: Args, configPath: string): Promise<LoadedWorkspace> {
  const workspace = await loadWorkspace(configPath, workspaceValues(args));
  if (validateWorkspace(workspace).some(issue => issue.severity === 'error')) throw new Error('validation failed before browser access; run dashbye validate');
  return workspace;
}

async function amoClient() {
  const [{ loadAmoCredentials }, { AmoClient }] = await Promise.all([import('./credentials.js'), import('./stores/firefox/amo.js')]);
  return new AmoClient(await loadAmoCredentials());
}

const chromeTargets = (workspace: LoadedWorkspace | null) => workspace ? { chrome: workspace.config.target } : {};

const lastEdgeUpload = async (configPath: string): Promise<EdgeUploadRecord | null> =>
  JSON.parse(await readFile(statePath(configPath, 'edge-upload.json'), 'utf8').catch(() => 'null')) as EdgeUploadRecord | null;

type Planned = { combined: MultiPlan; workspace: LoadedWorkspace | null; remote: ReturnType<typeof publicDashboardState> | null };

// Waits for every concurrent store task to settle before surfacing the first error,
// so no browser launch or ego child process is abandoned mid-flight.
async function settleAll<T extends readonly unknown[]>(
  promises: { [K in keyof T]: Promise<T[K]> },
): Promise<T> {
  const results = await Promise.allSettled(promises);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
  return results.map(result => (result as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

// Plans every selected store concurrently and saves the plan (and the Chrome draft state read).
async function buildPlans(args: Args, configPath: string, setup: ProjectSetup, stores: StoreId[]): Promise<Planned> {
  const [chromePlanned, edgePlan, firefoxPlan] = await settleAll([
    stores.includes('chrome')
      ? (async () => {
          const workspace = await chromeWorkspace(args, configPath);
          const desired = await createDesiredState(workspace);
          const current = browserMode() === 'ego'
            ? await (await import('./ego-dashboard.js')).readEgoDashboardState(workspace, { config: egoConfig() })
            : await (await import('./dashboard-v2.js')).readDashboardState(await dashboardPage(args, workspace), workspace);
          return {
            workspace,
            remote: publicDashboardState(current),
            plan: createReconciliationPlan(workspace, desired, current),
          };
        })()
      : Promise.resolve(null),
    stores.includes('edge')
      ? Promise.all([import('./stores/edge/index.js'), import('./credentials.js'), lastEdgeUpload(configPath)])
          .then(async ([{ planEdge }, { loadEdgeCredentials }, last]) =>
            planEdge(setup.targets.edge!, await loadEdgeCredentials() !== null, last))
      : Promise.resolve(null),
    stores.includes('firefox')
      ? Promise.all([import('./stores/firefox/index.js'), amoClient()])
          .then(([{ planFirefox }, client]) => planFirefox(setup.targets.firefox!, setup.resources, client))
      : Promise.resolve(null),
  ]);

  const plans: StorePlans = {};
  if (chromePlanned) plans.chrome = chromePlanned.plan;
  if (edgePlan) plans.edge = edgePlan;
  if (firefoxPlan) plans.firefox = firefoxPlan;
  const workspace = chromePlanned?.workspace ?? null;
  const remote = chromePlanned?.remote ?? null;
  const combined = combinePlans(plans, []);
  await Promise.all([
    writePrivateFile(statePath(configPath, 'plan.json'), `${JSON.stringify(combined, null, 2)}\n`),
    ...(remote ? [writePrivateFile(statePath(configPath, 'inspect.json'), `${JSON.stringify(remote, null, 2)}\n`)] : []),
  ]);
  return { combined, workspace, remote };
}

// Text the person is about to approve, for the terminal only. Chrome is read as
// hashes, so it shows the new text; AMO is read as text, so it shows changed lines.
async function textChanges(planned: Planned, setup: ProjectSetup): Promise<TextChange[]> {
  const changes: TextChange[] = [];
  const chromePlan = planned.combined.stores.chrome;
  if (chromePlan && planned.workspace && chromePlan.operations.some(operation => operation.field === 'description')) {
    const locale = planned.workspace.release.listing.locales[planned.workspace.config.target.language];
    changes.push({ store: STORE_LABELS.chrome, field: 'description', local: locale?.descriptionText ?? null, remote: undefined });
  }
  const fields = (planned.combined.stores.firefox?.differences ?? []).map(difference => difference.field).filter(field => field === 'summary' || field === 'description');
  if (fields.length) {
    const [{ loadFirefoxRelease }, { amoText }, client] = await Promise.all([
      import('./stores/firefox/release.js'),
      import('./stores/firefox/plan.js'),
      amoClient(),
    ]);
    const [release, addon] = await Promise.all([loadFirefoxRelease(setup.resources), client.getAddon(setup.targets.firefox!.addon)]);
    for (const field of fields) {
      const [local, remote] = field === 'summary' ? [release.summary, addon.summary] : [release.description, addon.description];
      changes.push({ store: STORE_LABELS.firefox, field, local: amoText(local), remote: amoText(remote) });
    }
  }
  return changes;
}

const withPreview = (summary: string, changes: TextChange[]) => changes.length ? `${summary}\n\nText changes\n${formatTextChanges(changes)}` : summary;

async function plan(args: Args) {
  const { configPath, setup, stores } = await loadSetup(args);
  assertNoFirefoxPathOverrides(stores, args);
  const planned = await buildPlans(args, configPath, setup, stores);
  const { combined, workspace, remote } = planned;
  const showRemote = args.remote === true && remote !== null;
  const changes = readable(args) ? await textChanges(planned, setup) : [];
  await emit(args, showRemote ? { ...combined, remote } : combined, () => [
    withPreview(formatMultiPlan(combined, chromeTargets(workspace)), changes),
    ...(showRemote ? ['', 'Chrome Web Store draft (hashes and counts):', JSON.stringify(remote, null, 2)] : []),
    '', `Plan saved: ${statePath(configPath, 'plan.json')}`, 'Next: dashbye sync-draft, or dashbye release for the whole release',
  ].join('\n'));
}

async function loadPlan(args: Args, configPath: string): Promise<MultiPlan> {
  const path = optional(args, 'plan') ? resolve(optional(args, 'plan')!) : statePath(configPath, 'plan.json');
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error(optional(args, 'plan') ? `cannot read plan: ${path}` : 'no saved plan for this project; run dashbye plan first');
  }
  return parsePlanFile(raw);
}

// Decided before Chrome is opened, so a wrong hash or a non-terminal run fails fast.
function approvalMode(args: Args, plan: MultiPlan): 'hash' | 'prompt' {
  const hash = optional(args, 'approve-plan');
  if (hash !== undefined) {
    if (hash !== plan.approvalHash) throw new Error(`--approve-plan must equal ${plan.approvalHash}`);
    return 'hash';
  }
  if (!interactive(args)) throw new Error('--approve-plan <approvalHash> is required outside an interactive terminal');
  return 'prompt';
}

async function confirm(plan: Pick<MultiPlan, 'stores' | 'pending'>, workspace: LoadedWorkspace | null): Promise<boolean> {
  const { askYesNo } = await import('./session.js');
  console.log(formatMultiPlan(plan, chromeTargets(workspace)));
  return askYesNo(confirmQuestion(plan), { input: process.stdin, output: process.stdout });
}

type ChromeRun = { workspace: LoadedWorkspace; page: Awaited<ReturnType<typeof dashboardPage>>; desired: Awaited<ReturnType<typeof createDesiredState>>; approved: ReconciliationPlan };

// Every check that can run without writing happens before the confirmation. The
// workspace is validated again because a saved plan may predate a newer check.
async function prepareChrome(args: Args, configPath: string, approved: ReconciliationPlan): Promise<ChromeRun> {
  assertChromeWriteSupported();
  const workspace = await chromeWorkspace(args, configPath);
  if (approved.itemIdHash !== sha256(workspace.config.target.itemId)
    || approved.artifactSha256 !== workspace.artifact.sha256
    || approved.releaseHash !== workspace.release.hash) {
    throw new Error('plan is stale because the target, artifact, or resources changed; run dashbye plan again');
  }
  const desired = await createDesiredState(workspace);
  const page = await dashboardPage(args, workspace);
  return { workspace, desired, approved, page };
}

async function verifyChrome(run: ChromeRun): Promise<void> {
  const { readDashboardState } = await import('./dashboard-v2.js');
  const current = await readDashboardState(run.page, run.workspace);
  // A lock is reported as such rather than as a stale plan.
  assertDraftEditable(current.editLock);
  if (createReconciliationPlan(run.workspace, run.desired, current).approvalHash !== run.approved.approvalHash) {
    throw new Error('plan is stale because the Chrome Web Store draft changed; run dashbye plan again');
  }
}

async function syncChrome(args: Args, configPath: string, prepared: ChromeRun, recheck: boolean) {
  // Confirmation may take time. Recheck configuration, local inputs and the remote
  // snapshot after an interactive wait, before any mutation.
  const run = recheck ? await prepareChrome(args, configPath, prepared.approved) : prepared;
  if (recheck) await verifyChrome(run);
  const { applyReconciliationPlan, readDashboardState } = await import('./dashboard-v2.js');
  const plan = (state: DashboardState) => createReconciliationPlan(run.workspace, run.desired, state);
  const applied = await applyWithRetry({
    approved: run.approved,
    apply: approved => applyReconciliationPlan(run.page, run.workspace, run.desired, approved),
    read: async () => {
      notify('Save draft was not confirmed; reading the draft to retry only the remaining approved changes.');
      const state = await readDashboardState(run.page, run.workspace);
      assertDraftEditable(state.editLock);
      return state;
    },
    remaining: state => plan(state).operations,
    withinApproved: remaining => remainingWithinApproved(run.approved.operations, remaining),
    retryPlan: plan,
  });
  const { state: after, remaining } = await settleReadBack(
    applied,
    () => readDashboardState(run.page, run.workspace),
    state => createReconciliationPlan(run.workspace, run.desired, state).operations.length,
    { attempts: READ_BACK_ATTEMPTS, delayMs: READ_BACK_DELAY_MS },
  );
  if (remaining) throw new Error('draft read-back still differs from the approved desired state');
  const lockPath = await writeReleaseLock(run.workspace);
  return { result: 'saved_and_reread' as const, snapshot: publicDashboardState(after), releaseLock: basename(lockPath) };
}

type StoreResult = {
  result: string; releaseLock?: string; error?: string; errors?: number; warnings?: number; messages?: string[];
  listingChanges?: number; manualChanges?: string[]; developerHub?: string; version?: string; errorCode?: string | null;
};

function describeResult(entry: StoreResult): string {
  if (entry.result === 'failed') return `failed: ${entry.error}`;
  if (entry.result === 'draft_uploaded') return `uploaded ${entry.version} to the draft submission. Review the listing and publish in Partner Center.`;
  if (entry.result === 'unchanged') return `package ${entry.version} is already in the draft submission; nothing was uploaded.`;
  if (entry.result === 'upload_failed') return `Edge rejected the package (${entry.errorCode ?? 'no error code'}). Nothing was published.`;
  if (entry.result === 'saved_and_reread' && entry.manualChanges !== undefined) {
    const manual = entry.manualChanges.length ? ` Update by hand in AMO Developer Hub: ${entry.manualChanges.join(', ')}.` : '';
    return `updated ${entry.listingChanges} listing field${entry.listingChanges === 1 ? '' : 's'} on AMO and re-read them.${manual}`;
  }
  if (entry.result === 'saved_and_reread') return formatSyncResult({ releaseLock: entry.releaseLock ?? '' });
  const counts = `${entry.errors} errors, ${entry.warnings} warnings`;
  if (entry.result === 'validation_failed') return `AMO validation failed (${counts}). Fix the package and run dashbye plan again.`;
  const listing = entry.listingChanges ? ` and update ${entry.listingChanges} listing field${entry.listingChanges === 1 ? '' : 's'}` : '';
  return `validated by AMO (${counts}). Nothing was submitted. Next, upload this version${listing} in AMO Developer Hub: ${entry.developerHub}`;
}

type Execution = {
  result: ReturnType<typeof syncOutcome>;
  stores: Partial<Record<StoreId, StoreResult>>;
  pending: StoreId[];
  snapshot?: ReturnType<typeof publicDashboardState>;
  releaseLock?: string;
};

// Re-verifies each plan against the current drafts, asks `approve`, then writes and
// reads back. Returns null when the person declines.
async function executePlan(
  args: Args,
  configPath: string,
  approved: MultiPlan,
  run: StoreId[],
  pending: StoreId[],
  approve: (shown: Pick<MultiPlan, 'stores' | 'pending'>, workspace: LoadedWorkspace | null) => Promise<boolean>,
  options: { recheckChrome?: boolean } = {},
): Promise<Execution | null> {
  // A plan read while the item was in review is refused before Chrome is opened.
  if (run.includes('chrome') && approved.stores.chrome) {
    assertChromeWriteSupported();
    assertPlanWritable(approved.stores.chrome);
  }
  const setup = await loadProject(configPath);
  const [chrome, edgeChecked, firefoxChecked] = await settleAll([
    run.includes('chrome') && approved.stores.chrome
      ? (async () => {
          const prepared = await prepareChrome(args, configPath, approved.stores.chrome!);
          await verifyChrome(prepared);
          return prepared;
        })()
      : Promise.resolve(null),
    run.includes('edge') && approved.stores.edge
      ? (async () => {
          const [{ loadEdgeCredentials }, { verifyEdge }, last] = await Promise.all([
            import('./credentials.js'),
            import('./stores/edge/index.js'),
            lastEdgeUpload(configPath),
          ]);
          const credentials = await loadEdgeCredentials();
          const plan: EdgePlan = await verifyEdge(setup.targets.edge!, credentials !== null, approved.stores.edge!, last);
          return { credentials, plan };
        })()
      : Promise.resolve(null),
    run.includes('firefox') && approved.stores.firefox
      ? (async () => {
          const [{ verifyFirefox }, client] = await Promise.all([import('./stores/firefox/index.js'), amoClient()]);
          const plan: FirefoxPlan = await verifyFirefox(setup.targets.firefox!, setup.resources, client, approved.stores.firefox!);
          const credentials = plan.mode === 'listing' ? await (await import('./credentials.js')).loadAmoCredentials() : null;
          if (plan.mode === 'listing' && !credentials) {
            throw new Error('an AMO API key is required to update the listing; set DASHBYE_AMO_ISSUER and DASHBYE_AMO_SECRET');
          }
          return { client, plan, credentials };
        })()
      : Promise.resolve(null),
  ]);

  // Ask only after every plan is confirmed against the current drafts, so the person
  // approves exactly what will be written.
  if (!await approve(planForRun(approved, run, pending), chrome?.workspace ?? null)) return null;

  const recheckChrome = options.recheckChrome ?? true;
  const [chromeOutcome, edgeResult, firefoxResult] = await Promise.all([
    chrome
      ? syncChrome(args, configPath, chrome, recheckChrome)
          .then(chromeResult => ({
            entry: { result: chromeResult.result, releaseLock: chromeResult.releaseLock } as StoreResult,
            chromeResult,
          }))
          .catch(error => ({
            entry: { result: 'failed', error: publicErrorMessage(error) } as StoreResult,
            chromeResult: null,
          }))
      : Promise.resolve(null),
    edgeChecked
      ? (async (): Promise<StoreResult | null> => {
          if (!edgeChecked.plan.operations.length) return { result: 'unchanged', version: edgeChecked.plan.version };
          if (!edgeChecked.credentials) return null;
          try {
            const [{ EdgeClient }, { uploadEdgeDraft }] = await Promise.all([import('./stores/edge/api.js'), import('./stores/edge/index.js')]);
            const entry = await uploadEdgeDraft(setup.targets.edge!, new EdgeClient(edgeChecked.credentials), edgeChecked.plan);
            if (entry.result === 'draft_uploaded') {
              await writePrivateFile(statePath(configPath, 'edge-upload.json'), `${JSON.stringify({ productIdHash: edgeChecked.plan.productIdHash, artifactSha256: edgeChecked.plan.artifactSha256 })}\n`);
            }
            return entry;
          } catch (error) {
            return { result: 'failed', error: publicErrorMessage(error) };
          }
        })()
      : Promise.resolve(null),
    firefoxChecked
      ? (async (): Promise<StoreResult> => {
          try {
            const { applyFirefoxListing, uploadFirefoxForValidation } = await import('./stores/firefox/index.js');
            if (firefoxChecked.plan.mode === 'listing') {
              const { AmoWriter } = await import('./stores/firefox/amo-write.js');
              return await applyFirefoxListing(setup.targets.firefox!, setup.resources, firefoxChecked.client, new AmoWriter(firefoxChecked.credentials!), firefoxChecked.plan);
            }
            return await uploadFirefoxForValidation(setup.targets.firefox!, firefoxChecked.client, firefoxChecked.plan);
          } catch (error) {
            return { result: 'failed', error: publicErrorMessage(error) };
          }
        })()
      : Promise.resolve(null),
  ]);

  const results: Partial<Record<StoreId, StoreResult>> = {};
  if (chromeOutcome) results.chrome = chromeOutcome.entry;
  if (edgeResult) results.edge = edgeResult;
  if (firefoxResult) results.firefox = firefoxResult;
  const chromeResult = chromeOutcome?.chromeResult ?? null;
  return {
    result: syncOutcome(results),
    stores: results,
    pending,
    ...(chromeResult ? { snapshot: chromeResult.snapshot, releaseLock: chromeResult.releaseLock } : {}),
  };
}

const failedStores = (execution: Execution | null) => Object.entries(execution?.stores ?? {}).filter(([, entry]) => isFailedResult(entry?.result)).map(([store]) => store);

const describeStores = (stores: Execution['stores']) =>
  Object.entries(stores).map(([store, entry]) => `${STORE_LABELS[store as StoreId]}: ${describeResult(entry!)}`).join('\n');

async function syncDraft(args: Args) {
  const { configPath } = await loadSetup({ ...args, store: false });
  const approved = await loadPlan(args, configPath);
  const { run, pending } = storesToRun(approved, optional(args, 'store'));
  assertNoFirefoxPathOverrides(run, args);
  if (run.includes('chrome') && approved.stores.chrome) {
    assertChromeWriteSupported();
    assertPlanWritable(approved.stores.chrome);
  }
  const mode = run.length ? approvalMode(args, approved) : null;
  const execution = await executePlan(
    args,
    configPath,
    approved,
    run,
    pending,
    (shown, workspace) => mode === 'prompt' ? confirm(shown, workspace) : Promise.resolve(true),
    { recheckChrome: mode === 'prompt' },
  );
  if (!execution) {
    console.log('Cancelled. Nothing was written to any store.');
    return;
  }
  await emit(args, execution, () => Object.keys(execution.stores).length ? describeStores(execution.stores) : 'Only pending stores were selected. Nothing was written.');
  const failed = failedStores(execution);
  if (failed.length) throw new Error(`synchronization failed for ${failed.join(', ')}`);
}

// One command for a release: validate, plan every store, ask once for the drafts and
// once more (default no) for the irreversible Firefox submission, then run both and
// say what is left to do in the store dashboards.
async function release(args: Args) {
  const { configPath, setup, stores } = await loadSetup(args);
  const { validateStores } = await import('./stores/validate.js');
  const checked = await validateStores(configPath, setup, stores, {});
  if (checked.issues.some(issue => issue.severity === 'error')) {
    await emit(args, { stage: 'validate', issues: checked.issues }, () => formatValidation(checked));
    throw new Error('validation failed');
  }
  const planned = await buildPlans(args, configPath, setup, stores);
  const { combined, workspace } = planned;
  // A Firefox package AMO has not approved yet is submitted, not only validated.
  const pendingFirefox = combined.stores.firefox?.mode === 'validate';
  const submitModules = pendingFirefox
    ? await Promise.all([import('./credentials.js'), import('./stores/firefox/amo.js'), import('./stores/firefox/amo-write.js'), import('./stores/firefox/submit.js')])
    : null;
  const amoCredentials = submitModules ? await submitModules[0].loadAmoCredentials() : null;
  const submitDeps = submitModules ? { reader: new submitModules[1].AmoClient(amoCredentials), writer: amoCredentials ? new submitModules[2].AmoWriter(amoCredentials) : null } : null;
  const submission = submitModules && submitDeps ? await submitModules[3].planSubmission(setup.targets.firefox!, setup.resources, submitDeps) : null;
  const run = (Object.keys(combined.stores) as StoreId[]).filter(store => !(store === 'firefox' && pendingFirefox));
  const shown = planForRun(combined, run, []);
  const summary = withPreview([
    formatMultiPlan(shown, chromeTargets(workspace)),
    ...(submission && submitModules ? ['', STORE_LABELS.firefox, submitModules[3].formatSubmitPlan(submission).split('\n').map(line => `  ${line.trim()}`).join('\n')] : []),
  ].join('\n'), interactive(args) || readable(args) ? await textChanges({ ...planned, combined: { ...combined, stores: shown.stores } as MultiPlan }, setup) : []);
  const submittable = submission !== null && !submission.blocking.length;

  const draftHash = optional(args, 'approve-plan');
  const submitHash = optional(args, 'approve-submit');
  if (draftHash !== undefined && draftHash !== combined.approvalHash) throw new Error(`--approve-plan must equal ${combined.approvalHash}`);
  if (submitHash !== undefined && submitHash !== submission?.approvalHash) throw new Error(submission ? `--approve-submit must equal ${submission.approvalHash}` : '--approve-submit was given, but there is no Firefox submission');
  if (draftHash === undefined && submitHash === undefined && !interactive(args)) {
    const approve = [`--approve-plan ${combined.approvalHash}`, ...(submittable ? [`--approve-submit ${submission!.approvalHash}`] : [])].join(' ');
    await emit(args, { plan: combined, submission, approve: { plan: combined.approvalHash, submit: submittable ? submission!.approvalHash : null } },
      () => `${summary}\n\nNothing was written. To run this release: dashbye release ${approve}`);
    return;
  }
  if (draftHash === undefined && submitHash === undefined) console.log(summary);
  const { askYesNo } = draftHash === undefined || submitHash === undefined ? await import('./session.js') : { askYesNo: null };
  const draftsApproved = run.length > 0 && (draftHash !== undefined
    || (submitHash === undefined && await askYesNo!(confirmQuestion(shown), { input: process.stdin, output: process.stdout })));
  const submitApproved = submittable && (submitHash !== undefined
    || (draftHash === undefined && await askYesNo!(`Submit Firefox ${submission!.version.local} to AMO for review? This cannot be undone.`, { input: process.stdin, output: process.stdout }, { defaultYes: false })));

  // executePlan re-verifies Chrome fresh after the user prompt above, so no second
  // reload is needed inside syncChrome when approve() resolves immediately.
  const drafts = draftsApproved ? await executePlan(args, configPath, combined, run, [], async () => true, { recheckChrome: false }) : null;
  let submitted: SubmitResult | { result: 'failed'; error: string } | null = null;
  if (submitApproved && submitModules) {
    submitted = await submitModules[3].executeSubmission(setup.targets.firefox!, setup.resources, submitDeps!, submission!)
      .catch(error => ({ result: 'failed' as const, error: publicErrorMessage(error) }));
  }
  const next = [
    ...(drafts?.stores.chrome?.result === 'saved_and_reread' ? ['Chrome Web Store: review the saved draft and submit it for review in the Developer Dashboard.'] : []),
    ...(drafts?.stores.edge?.result === 'draft_uploaded' ? ['Microsoft Edge Add-ons: update the store listing if needed, then publish in Partner Center.'] : []),
    ...(submitted?.result === 'submitted' ? ['Firefox Add-ons: after AMO approves the version, run dashbye release again to update the listing.'] : []),
    ...(submission?.blocking.length ? [`Firefox Add-ons: not submitted (${submission.blocking.join('; ')}).`] : []),
  ];
  const outcome = { drafts, submission: submitted, next };
  await emit(args, outcome, () => [
    drafts ? describeStores(drafts.stores) : run.length ? 'Drafts: nothing was written.' : '',
    submitted && submitModules ? `${STORE_LABELS.firefox}: ${'error' in submitted && submitted.result === 'failed' ? `failed: ${submitted.error}` : submitModules[3].describeSubmission(submitted as SubmitResult)}` : '',
    ...(next.length ? ['', 'Next:', ...next.map(line => `  - ${line}`)] : []),
  ].filter(Boolean).join('\n'));
  const failed = [...failedStores(drafts), ...(submitted && submitted.result !== 'submitted' ? ['firefox'] : [])];
  if (failed.length) throw new Error(`release failed for ${failed.join(', ')}`);
}

// AMO has no draft, so a Firefox version is created only here and only for the plan
// the person approved: by its hash, or by answering the prompt in a terminal.
async function submit(args: Args) {
  const { configPath, setup } = await loadSetup({ ...args, store: false });
  const store = optional(args, 'store');
  if (store !== undefined && store !== 'firefox') throw new Error('submit applies only to Firefox; Chrome and Edge stop at a saved draft');
  const target = setup.targets.firefox;
  if (!target) throw new Error('Firefox is not configured; run dashbye init to add it');
  const [{ loadAmoCredentials }, { AmoClient }, { AmoWriter }, { describeSubmission, executeSubmission, formatSubmitPlan, planSubmission }] = await Promise.all([
    import('./credentials.js'),
    import('./stores/firefox/amo.js'),
    import('./stores/firefox/amo-write.js'),
    import('./stores/firefox/submit.js'),
  ]);
  const credentials = await loadAmoCredentials();
  const deps = { reader: new AmoClient(credentials), writer: credentials ? new AmoWriter(credentials) : null };
  const plan = await planSubmission(target, setup.resources, deps);
  await writePrivateFile(statePath(configPath, 'submit-plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  const hash = optional(args, 'approve-plan');
  if (plan.blocking.length) {
    await emit(args, plan, () => formatSubmitPlan(plan));
    throw new Error('submission is blocked');
  }
  if (hash === undefined && !interactive(args)) {
    await emit(args, plan, () => `${formatSubmitPlan(plan)}\n\nNothing was submitted. To submit, run: dashbye submit --approve-plan ${plan.approvalHash}`);
    return;
  }
  if (hash !== undefined && hash !== plan.approvalHash) throw new Error(`--approve-plan must equal ${plan.approvalHash}; the package, notes, or AMO state changed since it was shown`);
  if (hash === undefined) {
    const { askYesNo } = await import('./session.js');
    console.log(formatSubmitPlan(plan));
    const question = `Submit Firefox ${plan.version.local} to AMO for review? This cannot be undone.`;
    if (!await askYesNo(question, { input: process.stdin, output: process.stdout }, { defaultYes: false })) {
      console.log('Cancelled. Nothing was submitted.');
      return;
    }
  }
  const result = await executeSubmission(target, setup.resources, deps, plan);
  await emit(args, result, () => describeSubmission(result));
  if (result.result !== 'submitted') throw new Error(result.result === 'validation_failed' ? 'AMO validation failed' : 'submission is incomplete');
}

async function init(args: Args) {
  const { guideInitialization, initialize } = await import('./init.js');
  const storeFlags = Object.fromEntries(([
    ['stores', 'stores'], ['edge-artifact', 'edgeArtifact'], ['edge-product-id', 'edgeProductId'], ['edge-language', 'edgeLanguage'],
    ['firefox-artifact', 'firefoxArtifact'], ['firefox-addon', 'firefoxAddon'], ['config', 'config'],
  ] as const).flatMap(([flag, key]) => optional(args, flag) ? [[key, optional(args, flag)!]] : []));
  const options = { ...workspaceValues(args), ...storeFlags, overwrite: args.overwrite === true };
  if (args.agent === true) {
    if (args.json !== true) throw new Error('init --agent requires --json');
    console.log(JSON.stringify(await guideInitialization(options), null, 2));
    return;
  }
  const result = await initialize({ ...options, nonInteractive: args['non-interactive'] === true });
  console.log(JSON.stringify(result, null, 2));
}

const handlers: Record<string, (args: Args) => Promise<void>> = {
  init,
  doctor,
  release,
  validate,
  plan,
  'sync-draft': syncDraft,
  submit,
};

export async function runCommand(command: string, args: Args): Promise<void> {
  await handlers[command]!(args);
}
