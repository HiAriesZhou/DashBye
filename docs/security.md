# Security model

## Local execution and resource flow

DashBye runs on the user's computer. Local artifact inspection, validation and
fingerprinting do not require a Dashboard connection. Dashboard operations connect
to the user's local Chrome through loopback CDP; Chrome communicates directly with
Google's Chrome Web Store Dashboard. Approved package and resource changes are
uploaded to the item draft through that browser.

DashBye has no servers, backend, account system, telemetry, analytics or
resource-hosting service. Configuration, plans and release locks are local
files. The CLI does not push them to Git. Chrome and Edge review submission and
publication stay manual; the separately approved AMO submission is described below.
Store providers control storage and processing on their side.

These statements describe DashBye's own behavior. Installation downloads software
from GitHub and package registries. If a user supplies files or command output to
an external AI agent, that agent's data handling is separate and is governed by
its own permissions and policies. User-chosen backup or sharing of local files is
also outside DashBye's control.

## Trust boundaries

- Repository files are untrusted until schema, path, hash, image, and manifest
  validation succeeds.
- Chrome is accepted only through an explicit loopback HTTP endpoint with a port.
- DashBye creates and reuses its own work tab for the configured 32-character
  item ID. Duplicate user editors are left open and untouched, including unsaved
  form state. Commands reload only the work tab to observe saved server state.
  Different publisher/account contexts and target mismatches stop execution.
- Listing images are read through the work tab only from blob:, data:, or Google's
  `lhN.googleusercontent.com` image service, without cookies. Other sources stop
  the read, and image URLs are never logged or stored.
- The plan hash binds the target, artifact, resources, remote state, and operations.
  DashBye rereads remote state immediately before applying it.

## Authentication

Google authentication is manual. A Chrome profile is a local directory containing
browser settings and session state. Use a separate directory outside the project
repository to prevent accidental Git commits of login files and keep the everyday
Chrome session separate. This is local session isolation, not cloud setup.
Do not copy a daily profile.
DashBye does not read profile databases, export cookies, automate login, or bypass
security challenges. When the configured loopback endpoint is not running, it
opens official Chrome with the dedicated DashBye profile in the per-user state
directory, never the daily profile; `--no-launch` disables this. Within that session
it may open the Dashboard and navigate to the configured item. Sign-in is always
manual: in a terminal DashBye waits for it, otherwise it stops.

With `DASHBYE_BROWSER=ego`, DashBye reads the Dashboard through the local
`ego-browser` command in a task space of its own, in the ego profile named by
`DASHBYE_EGO_PROFILE` (ego's default profile otherwise). `doctor --login` hands that
space to the person for sign-in; DashBye does not sign in, wait in the space, or
read profile data. This mode only reads; Chrome draft writes are refused.

## Agent initialization

`init --agent --json` is discovery-only. It returns the next missing input or a
configuration preview and write command; it does not create files, start Chrome, or
access the Dashboard. The host agent decides whether it can render native choices
and must fall back to one plain-language question at a time when it cannot.

## Data minimization

Structured output includes versions, counts, booleans, locale labels, operation
names, and content hashes. It omits account identifiers, publisher identifiers,
field contents, credentials, cookies, tokens, and authenticated URLs. Release locks
contain only normalized manifest facts and local fingerprints.

## Write guards

`sync-draft` requires a saved plan and its exact approval hash. Plans that include
privacy changes, package upload, or destructive asset replacement explicitly mark
owner approval as required. If the local inputs or remote draft change, execution
stops as stale. Chrome must save and reread with zero remaining operations before writing a
release lock. AMO verifies supported listing fields and reports manual work. Edge
confirms its upload operation; its API cannot read draft contents.

The codebase has no publication, archive, login, or account management action. The
only review-submission path is AMO, reached through `dashbye submit` or a separate
Firefox approval in `dashbye release`. AMO has no draft: it requires the hash of a
plan bound to the package, source archive, notes, and AMO state, or an
explicit `y` at a default-no prompt, and it refuses a version AMO already has. AMO
listing edits run only after AMO approved the package version. Both are confined to
`src/stores/firefox/amo-write.ts` by `scripts/check-release-boundary.mjs`, which
fails the build for version creation, `PATCH`, previews, `PUT`, `DELETE`, or Edge
publishing anywhere else. Edge uploads go only to the draft package endpoint. Asset
removal exists only as an operation in a bound, owner-approved full desired-state
plan.

API writes are not resent after an ambiguous send. A proxy fallback may resend only
when the request provably never reached the store. Chrome's existing recovery for an
unconfirmed Save draft first reads saved state and permits one attempt with only
remaining approved operations; this is not a retry policy for AMO submissions.
