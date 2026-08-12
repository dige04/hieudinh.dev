# Deployment and recovery runbook

This runbook is for the sole owner of `dige04/hieudinh.dev`. It describes the
non-secret operating procedure for the static production site and contains no
secret or recovery material.

## Operating contract

- `main` is the production branch. A merge to `main` is the only normal
  production promotion.
- Pull requests targeting `main`, and manual GitHub Actions dispatches, run the
  `validate` job. GitHub Actions validates only; it never deploys and has no
  Cloudflare credential.
- Cloudflare Workers Builds is the sole production deployer. It builds and
  deploys only `main`; non-production branch builds are disabled, so previews
  remain local and there is no hosted preview environment.
- The production Worker is `hieudinh-dev`, serving static files from `./dist`
  at the apex `https://hieudinh.dev`. `www.hieudinh.dev` is a permanent
  redirect configured externally in Cloudflare.
- The Git commit SHA is the release identity. The Cloudflare Worker version is
  the atomic fast-rollback unit. Do not use a timestamp as release identity.
- This site has no application runtime, runtime bindings, database, request-log
  Worker, or runtime image processing. Build/deployment history and aggregate
  platform metrics are the operational history.

## First-time setup

Complete these steps once, then use the normal release flow for content and
source changes.

### GitHub repository and `main` ruleset

1. Create the public repository `dige04/hieudinh.dev` and make `main` its
   production/default branch.
2. Ensure `.github/workflows/validate.yml` is present. Its only triggers are a
   pull request targeting `main` and `workflow_dispatch`.
3. Create or update the `main` ruleset so that:
   - a pull request is required before merging;
   - the required status check is the single stable job name `validate`;
   - zero approving reviews are required during the one-person phase;
   - force-pushes and deletion of `main` are forbidden.
4. Keep the repository public so the required-check/ruleset arrangement remains
   available in the one-person phase. GitHub Actions needs only
   `contents: read`; do not add deployment credentials, environments, or
   artifact publication to the validation workflow.

### Cloudflare Workers Builds

Configure the GitHub integration with access scoped only to
`dige04/hieudinh.dev`. Do not grant it repository-wide access. In the
`hieudinh-dev` Worker project, set:

| Setting | Required value |
| --- | --- |
| Production branch | `main` |
| Non-production branch builds | Disabled |
| Dependency-install variable | `SKIP_DEPENDENCY_INSTALL=1` |
| Build command | `npm ci && npm run ci` |
| Deploy command | `npm run deploy:production` |
| Static asset directory | `./dist` |
| HTML handling | `auto-trailing-slash` |
| Missing-route handling | `404-page` |
| Worker name | `hieudinh-dev` |

The project deploy script is the locked project command
`npx --no-install wrangler deploy && npm run smoke:production`; Workers Builds
invokes it only after the build command succeeds. Keep the Worker adapter-free:
there is no `main` entry point, runtime binding, or secret in the static
configuration. Use the committed `.node-version` (`24.18.0`) for the build
runtime.

Attach the apex custom domain `hieudinh.dev` to the Worker with
Cloudflare-managed DNS and TLS. Configure `www.hieudinh.dev` as a Cloudflare
domain-level permanent redirect to `https://hieudinh.dev`; do not put a domain
redirect in `public/_redirects`. Confirm that the custom domain shows an active
certificate before the first release.

Verify setup and subsequent releases in both places:

- GitHub: the Actions validation run for the PR, or an explicitly requested
  manual dispatch, including the exact commit SHA and the `validate` result.
- Cloudflare: the `hieudinh-dev` Builds/deployments history and Worker Versions
  view for the `main` build. The selected version must show the source commit
  association where the integration provides it. The live `/version.json` and
  HTML release marker are the authoritative public SHA checks.

The Cloudflare history is a short rollback window, not an archive. Keep Git,
the committed lockfile, and the source commit as the long-term recovery record.

## Normal release flow

1. Make the change on a topic branch. Run the local preflight below from the
   repository root.
2. Open a pull request targeting `main`. Wait for the required `validate` job
   to pass. A PR run cannot deploy and does not create a Cloudflare preview.
3. Merge the approved PR through GitHub. Do not promote production from a
   local machine as part of the normal flow.
4. Workers Builds checks out the merge commit on `main`, runs
   `npm ci && npm run ci` with `SKIP_DEPENDENCY_INSTALL=1`, and only then runs
   `npm run deploy:production`.
5. The deploy script publishes one static Worker version and runs
   `npm run smoke:production` against the apex. A failed build never reaches
   deploy; a failed smoke marks the deployment job failed and does not
   automatically replace the version.
6. Record the merge commit SHA, Cloudflare Worker version ID, build/deployment
   result, smoke result, and UTC timestamps in the release or incident record.

The build-provided commit SHA must appear in both `/version.json` (the `commit`
and `sha` fields) and the HTML release marker. A Worker version ID and a Git SHA
are different values; record both and never substitute one for the other.

## Local preflight

Run these commands from the repository root on the topic branch. A clean,
lockfile-respecting install and deterministic CI run are required before a PR
is opened:

```sh
node --version                 # must be v24.18.0
npm --version
git branch --show-current
git status --short
git diff --check
npm ci
npm run ci
```

The environment must have Node `24.18.0` selected from `.node-version`, npm
access to install the committed lockfile, and outbound access only as needed
for dependency installation. Do not put credentials in shell history, the
working tree, content, or environment files. Local preview is for inspection
only; it is not a production promotion path.

## Production smoke contract

After Workers reports a successful deployment, run the checked-in smoke command
from the repository root:

```sh
export EXPECTED_COMMIT_SHA="<main-commit-sha>"
npm run smoke:production
```

The smoke environment needs Node `24.18.0`, the installed project dependencies,
DNS resolution for `hieudinh.dev`, and outbound HTTPS with certificate
verification. It needs no secret or platform credential. The expected SHA is
the SHA of the `main` commit just built; do not replace it with a timestamp or
with the Cloudflare version ID.

For incident evidence, the following read-only checks make the contract
explicit. Replace only the non-secret placeholders with the release SHA and a
known generated page path; do not invent a feed, sitemap, or other endpoint.

```sh
SMOKE_DIR="$(mktemp -d)"
trap 'rm -rf "$SMOKE_DIR"' EXIT
export EXPECTED_COMMIT_SHA="<main-commit-sha>"
KNOWN_PAGE_PATH="/<known-generated-page>"
KNOWN_MISSING_PATH="/__smoke_missing__"

curl --fail-with-body --silent --show-error --location \
  --dump-header "$SMOKE_DIR/root.headers" \
  --output "$SMOKE_DIR/root.html" \
  --write-out 'root status=%{http_code} final=%{url_effective}\n' \
  https://hieudinh.dev/

curl --fail-with-body --silent --show-error \
  --output "$SMOKE_DIR/version.json" \
  https://hieudinh.dev/version.json

curl --silent --show-error --head --max-redirs 0 \
  https://www.hieudinh.dev/

curl --silent --show-error \
  --dump-header "$SMOKE_DIR/missing.headers" \
  --output "$SMOKE_DIR/missing.html" \
  "https://hieudinh.dev$KNOWN_MISSING_PATH"

HASHED_ASSET_PATH="$(sed -nE 's/.*(\/_astro\/[^" ]+).*/\1/p' "$SMOKE_DIR/root.html" | head -n 1)"
test -n "$HASHED_ASSET_PATH"
curl --fail-with-body --silent --show-error \
  --dump-header "$SMOKE_DIR/asset.headers" \
  --output /dev/null \
  "https://hieudinh.dev$HASHED_ASSET_PATH"

curl --silent --show-error --head --max-redirs 0 \
  "https://hieudinh.dev$KNOWN_PAGE_PATH"
curl --silent --show-error --head --max-redirs 0 \
  "https://hieudinh.dev${KNOWN_PAGE_PATH%/}/"

grep -vE '^[[:space:]]*(#|$)' public/_redirects
```

Expected results:

| Check | Expected result |
| --- | --- |
| Apex TLS and root | Valid Cloudflare-managed TLS, no loop, final host `hieudinh.dev`, HTTP `200`. |
| Root release identity | Root HTML contains the expected `EXPECTED_COMMIT_SHA` release marker; `/version.json` is `200` and both `commit` and `sha` equal `EXPECTED_COMMIT_SHA`. |
| Root freshness | HTML has `Cache-Control: public, max-age=0, must-revalidate` and an `ETag`; it is not marked `immutable`. |
| Baseline headers | Responses include `X-Content-Type-Options: nosniff` and `Referrer-Policy: strict-origin-when-cross-origin`. |
| Hashed asset | A generated `/_astro/*` asset is `200` with `Cache-Control: public, max-age=31536000, immutable`. |
| Custom missing route | `KNOWN_MISSING_PATH` is HTTP `404` and contains the generated custom 404 page, never an SPA `200`. |
| Slash handling | The known generated page follows the checked-in canonical slash behavior from `html_handling: auto-trailing-slash`; the canonical request is successful and any redirect is not a loop. |
| `www` redirect | `www.hieudinh.dev` returns a permanent `301` or `308` with `Location: https://hieudinh.dev/`. |
| Path migrations | Every non-comment entry in `public/_redirects` returns its explicit permanent status and checked-in `Location`; when the file has no entries, there is no path migration to test. |

Do not add checks for endpoints that do not exist. Feed and site-index smoke
checks join this contract only when those features are implemented. Do not add
request logging or a runtime invocation solely for this runbook.

## Failed pre-deploy build: isolation and diagnosis

A failed `npm ci`, `npm run ci`, or Cloudflare build step is isolated before
deployment. The active Worker version and public SHA remain unchanged because
Workers Builds does not reach `npm run deploy:production` after a failed build.
No manual bypass is permitted.

Use this diagnostic sequence:

1. In GitHub Actions or Cloudflare Builds, identify the failing stage and
   commit SHA. Save the URL and timestamp in the release/incident record.
2. Compare the active Worker version and `/version.json` SHA with the last
   known-good evidence. A failed pre-deploy build must show no new active
   version.
3. Reproduce from the failing commit with `node --version`, `npm ci`, and
   `npm run ci`. Inspect the first actionable dependency, content, Astro/type,
   generated-output, link, 404, or size error.
4. Fix the source or lockfile on a new topic branch, open a new PR, and wait
   for `validate`. Never skip CI, edit the built output by hand, or promote a
   failed commit locally.
5. If the dashboard shows an unexpected deployment despite a reported build
   failure, stop promotion and use the owner/Supervisor authorization gate
   below; do not guess or overwrite the active version.

## Smoke-failure decision tree

First preserve the failing commit SHA, active and candidate Worker version IDs,
UTC timestamps, response headers/bodies, and the exact smoke command output.
Then classify the evidence:

### Content or application release

Examples are a wrong release SHA, broken HTML, missing hashed asset, incorrect
404, wrong slash/path redirect, or an unexpected header caused by the new
static output. Compare the public SHA with the merge commit and inspect the
build artifact evidence. If visitor impact is material, use the authorization
gate to roll back to the newest previously verified Worker version. Then fix
forward through a new PR.

### DNS, TLS, or network transient

Repeat the bounded public checks and inspect DNS/TLS from the owner’s available
network before changing a Worker version:

```sh
curl --silent --show-error --head --max-redirs 0 https://hieudinh.dev/
curl --silent --show-error --head --max-redirs 0 https://www.hieudinh.dev/
dig +short hieudinh.dev
```

Check whether the failure is intermittent and whether the Worker build/version
history is healthy. Do not roll back a healthy content release merely because a
transient external observation failed; roll back only when the prior version is
expected to remove the observed failure.

### Cloudflare platform outage

Check Cloudflare’s public status and the Worker build/deployment history. If the
provider is the failing layer, do not churn DNS, certificates, custom-domain
settings, or Worker versions. Communicate the incident and preserve evidence;
the 15-minute recovery target is an owner operation target, not a Cloudflare
outage SLA.

### Credential or integration compromise

Pause automatic builds, revoke the affected GitHub integration or Cloudflare
authentication through the owning platform, inspect repository and deployment
history, restore least-privilege access, and obtain owner/Supervisor approval
before resuming builds. Do not copy, print, or record credential values in the
repository or incident notes.

### DNS/TLS configuration error

If the custom-domain or redirect configuration changed, restore the last-known
correct zone/custom-domain configuration through Cloudflare. A Worker version
rollback cannot repair a DNS or certificate routing error unless the evidence
shows that the version itself changed the relevant routing configuration.

## Rollback authorization and procedure

### Authorization gate

Only the owner or Supervisor may authorize a production rollback to an exact
prior verified Worker version. The Lead may gather evidence and identify a
candidate; an implementation peer has no production authority. Before acting,
the authorizer must confirm:

- the bad Worker version ID and its Git commit SHA;
- the exact target Worker version ID and its Git commit SHA;
- that the target passed the full production smoke contract previously;
- the observed failure and why the target is expected to remove it; and
- the rollback timestamp, evidence, and notification path.

### Identify the current and prior verified version

In the Cloudflare dashboard, open **Workers & Pages → `hieudinh-dev` →
Deployments/Versions**. Record the currently active version ID, creation time,
deployment status, and associated commit SHA. Inspect the newest older versions
in descending order and select the newest one with recorded successful full
smoke evidence. Do not select solely by age, and do not assume the newest
listed version is verified.

The following commands are read-only and use the project-locked Wrangler. Run
them from the repository root; inspect the version ID, timestamps, deployment
status, and commit association before asking for authorization:

```sh
npx --no-install wrangler deployments list --name hieudinh-dev
npx --no-install wrangler versions list --name hieudinh-dev
```

The CLI lists recent entries; use the dashboard and the release record for the
full available history. Confirm that the target commit still exists in Git:

```sh
TARGET_COMMIT_SHA="<target-commit-sha>"
git cat-file -e "$TARGET_COMMIT_SHA^{commit}"
git show --no-patch --format=fuller "$TARGET_COMMIT_SHA"
```

### Dashboard rollback

After explicit authorization, open the selected target version in the
Cloudflare Worker Versions/Deployments view, choose **Rollback**, verify the
displayed target version ID and commit SHA a second time, and confirm. This
selects the already-published version; it does not rebuild or reinstall the
old commit. Record the bad version, target version, both SHAs, reason, evidence,
authorizer, and UTC timestamps before and after confirmation.

### Locked CLI rollback

Use the same exact target chosen in the dashboard. Replace the placeholders
with the verified non-secret IDs; do not paste credentials into the command:

```sh
BAD_VERSION_ID="<bad-worker-version-id>"
TARGET_VERSION_ID="<target-worker-version-id>"
BAD_COMMIT_SHA="<bad-commit-sha>"
TARGET_COMMIT_SHA="<target-commit-sha>"

npx --no-install wrangler rollback "$TARGET_VERSION_ID" \
  --name hieudinh-dev \
  --message "Rollback ${BAD_VERSION_ID} to ${TARGET_VERSION_ID}"
npm run smoke:production
```

The command rolls back to an existing Worker version and performs no rebuild.
Do not run it until the owner/Supervisor has authorized the exact target. If
the target is not present in the retained version window, stop and escalate;
recover from Git through a new PR instead of guessing at a version.

### Recovery target and fix-forward

Target recovery within 15 minutes of detecting a bad release when the prior
verified Worker version is available. Immediately after rollback, run the full
`npm run smoke:production` contract, including root, version SHA, headers,
hashed asset, 404, slash, and redirect checks. Recovery is not complete until
the restored SHA and Worker version are recorded with passing evidence.

After service is restored, fix the underlying content or application problem
through a new PR and a new `validate` run. Never force-push or rewrite `main`
history, and never rebuild the old version as the rollback path.

## Approved recovery drills

Run drills only with owner approval and preserve the evidence. They must not
introduce a permanent preview, staging, canary, automatic rollback, new
monitoring service, or runtime logging path.

### Broken unmerged branch/PR

1. Capture the current production `/version.json` SHA, active Worker version,
   and smoke result.
2. On a throwaway branch, make a deliberately invalid build/content change and
   open a PR targeting `main`; do not merge it.
3. Confirm that `validate` fails, no Cloudflare non-production build or preview
   appears, and production continues to serve the captured SHA and version.
4. Preserve the failed run and before/after smoke evidence. Close the PR and
   remove the throwaway branch through the normal GitHub interface if desired;
   never force-push or alter `main` to clean up the drill.

### Test release and authorized rollback

1. Prepare a harmless, reviewed test release through the normal PR path. Merge
   only with owner approval, and record its merge SHA, Worker version, build
   result, and full smoke result.
2. Identify the prior verified version using the dashboard and the read-only
   Wrangler commands above. Obtain explicit owner/Supervisor authorization for
   that exact target.
3. Roll back through the dashboard or locked CLI command, without rebuilding.
   Run the full production smoke command and record the restored SHA/version.
4. Remove any test-only content or behavior with a new PR after the drill. Keep
   the release and rollback records; do not rewrite `main` history.

The drill cleanup is recoverable because the unmerged failure is discarded by
closing its PR, and the merged test change is removed by a normal fix-forward
PR. Retain enough run output to prove production was unchanged during the
failed-build drill and that the restored version passed smoke.

## Account recovery and retention

- Git and the committed lockfile are the long-term source of truth for source,
  configuration, and reproducible recovery.
- Cloudflare’s 100-version window is a fast rollback window, not an archive.
  Record release SHAs and smoke evidence outside the dashboard as part of the
  release/incident record.
- GitHub and Cloudflare two-factor authentication must remain enabled. Recovery
  material and recovery codes stay in the owner’s password manager outside Git,
  Obsidian, the runbook, and task packets.
- Any future secret, API, database, or runtime binding requires a new
  architecture decision and a new owner-approved implementation scope.

<!-- disposable: ci/gate-proof-20260812 — temporary proof that the validate check runs; delete with the PR -->
