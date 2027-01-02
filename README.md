# monkilabs/.github

Shared GitHub Actions for MonkiLabs repositories: reusable workflows and
composite actions, so a fix to the CI they share lands once. The organization
profile is `profile/README.md`.

Pin what you use here by its full commit SHA, with its version in a comment,
which is what [`pin-check.yml`](#pin-checkyml) asks of every pin by default. A
tag or a branch can move; a SHA cannot.

```yaml
uses: monkilabs/.github/actions/setup-nx@<40-character SHA> # v1.0.0
```

Until this repository has release tags, the comment names the pull request
that added what you pin, such as `# monkilabs/.github#7`, and pin-check needs a
`comment-pattern` that accepts it (see its section).

The actions' scripts are TypeScript that Node runs as it is: nothing is built or
installed, and the Node that runs them must be 22.18 or later. The one on
GitHub's own Ubuntu and macOS runners is. A job that sets up an older one, or a
self-hosted runner that has one, needs a newer Node before it moves its pin to a
version with these scripts; Node 20 stops with `Unknown file extension ".ts"`.

setup-nx and nx-ci expect the Nx workspace and `package-lock.json` at the
repository root: neither has a working-directory input.

| Name | Kind | What it does |
| --- | --- | --- |
| [`nx-ci.yml`](#nx-ciyml) | reusable workflow | Lints, typechecks, tests and builds the Nx projects a change affects |
| [`setup-nx`](#setup-nx) | composite action | Base branch, Node, npm dependencies and the Nx cache for a CI job |
| [`convex-e2e.yml`](#convex-e2eyml) | reusable workflow | Runs the Playwright e2e projects a change affects against a throwaway Convex backend, and fails when they ran no test |
| [`convex-local-backend`](#convex-local-backend) | composite action | Starts a throwaway Convex backend in the job, pushes the functions to it, and exposes its URL and admin key |
| [`e2e-gate`](#e2e-gate) | composite action | Decides which Nx e2e projects a change affects before setup, and fails when a chosen one ran no test |
| [`pin-check.yml`](#pin-checkyml) | reusable workflow | Fails when an action is not pinned to a commit SHA with a version comment |
| [`pr-title`](#pr-title) | composite action | Fails a pull request whose title or commit subjects have no conventional-commit type |
| [`checked-commit`](#checked-commit) | composite action | Says whether the pre-push hook already passed on the pull request's commit, so a job can skip those checks |
| [`changed-since-green`](#changed-since-green) | composite action | Says whether the branch changed since this workflow last passed, so a scheduled run can skip a quiet day |
| [`docker-check.yml`](#docker-checkyml) | reusable workflow | Builds a Dockerfile on a pull request, pushing nothing |
| [`i18n-check.yml`](#i18n-checkyml) | reusable workflow and composite action | Checks next-intl JSON catalogs against the source locale: keys, empty messages, ICU syntax and arguments |
| [`build-web-image`](#build-web-image) | composite action | Builds a web image natively, pushes it to GHCR by digest and signs the digest with keyless cosign |
| [`deploy-convex`](#deploy-convex) | composite action | Pushes Convex functions with a timeout and gateway-error retries, after an optional plane check |
| [`deploy-dokku`](#deploy-dokku) | composite action | Verifies an image's signature and deploys it to a Dokku app by digest over SSH |
| [`smoke-check`](#smoke-check) | composite action | Probes a deployed web app and its Convex backend, and fails naming every problem |
| `notify-webhook` | composite action | Posts a message to a webhook; see the header of `actions/notify-webhook/action.yml` |
| `secret-scan.yml` | reusable workflow | Scans commits for secrets; see the header of `.github/workflows/secret-scan.yml` |
| [`mutation-score.yml`](#mutation-scoreyml) | reusable workflow and composite action | Report only: how many small mistakes in a unit's code its tests would notice, for the units a pull request changed or for all |
| [`coverage-ratchet`](#coverage-ratchet) | composite action | Checks each project's coverage against a committed baseline file, or raises the baseline and pushes it |
| [`coverage-ratchet.yml`](#coverage-ratchetyml) | reusable workflow | After a merge, measures every project and pushes the raised coverage baseline |
| [`spec-check`](#spec-check) | composite action | Checks each unit's `SPEC.md` against its acceptance tests: requirements no test names, tests that name none, open questions |
| [`unit-record`](#unit-record) | composite action | Fills in each unit's `unit.json` after a merge, or fails a pull request on a blank record or on one session writing both code and acceptance tests |
| [`unit-record.yml`](#unit-recordyml) | reusable workflow | After a merge, records who built the changed units and pushes the records |

## nx-ci.yml

`.github/workflows/nx-ci.yml`. One job, `Nx`. On a pull request it runs
`nx affected` against the pull request's base for each target; on any other
event it runs every project. It saves the Nx cache on the default branch only,
which every pull request can read, so call it on pushes to the default branch
too. Built on [`setup-nx`](#setup-nx); a job that needs steps of its own
between the targets uses that action instead.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `targets` | `lint typecheck test build` | Nx targets, separated by spaces. A project without one skips it. |
| `runner` | `ubuntu-24.04-arm` | Runner label. |
| `timeout-minutes` | `30` | The job's time limit. |
| `node-version-file` | `.nvmrc` | The file that names the Node version. |
| `dependency-cache` | `npm` | `npm` or `node-modules`, as in `setup-nx`. |
| `cache-key-prefix` | `nx-ci` | The Nx cache key's prefix. Give each call its own when one workflow calls this twice. Empty: no Nx cache. |
| `parallel` | `3` | How many Nx tasks run at once. |
| `env` | empty | Extra environment for the targets, one `NAME=value` per line. Not for secrets. |

Secrets: none. Permissions: `contents: read`. The check is named
`<your job's name> / Nx`. Concurrency and draft pull requests are yours to
handle, as below.

```yaml
name: CI

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: [main]

concurrency:
  group: ci-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  nx:
    name: CI
    if: github.event.pull_request.draft != true
    uses: monkilabs/.github/.github/workflows/nx-ci.yml@<sha> # v1.0.0
    with:
      env: |
        NEXT_PUBLIC_SITE_URL=https://example.com
```

## setup-nx

`actions/setup-nx`. Fetches the base branch for `nx affected`, sets up Node and
npm dependencies, and restores the Nx cache into the checkout. Use it in a job
that runs its own steps around the Nx targets. The header of
`actions/setup-nx/action.yml` says why each Nx cache step is there.

Check out first. Save the Nx cache yourself, as the last step: a composite
action has no post step of its own, and when to save is your policy.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `base-ref` | the pull request's base | Fetched as `origin/<base-ref>`. Empty means the default branch, which is fetched too when it differs. |
| `node-version` | empty | A Node version spec, such as `24`. Wins over `node-version-file`. |
| `node-version-file` | `.nvmrc` | The file that names the Node version. |
| `dependency-cache` | `npm` | `npm`: npm's download cache, and `npm ci` on every run. `node-modules`: node_modules itself, keyed by runner, Node major and `package-lock.json`; `npm ci` runs only on a miss. |
| `nx-cache-key-prefix` | empty | Restores the Nx cache when set. Give each job its own. |

Outputs: `nx-cache-key`, the key to save the Nx cache under (empty without a
prefix), and `default-branch`, the repository's default branch, from the event
or, when the event does not name it (a schedule), from origin. Secrets: none.
npm only: the action runs `npm ci` and keys on `package-lock.json`.

```yaml
jobs:
  test:
    name: Test
    runs-on: ubuntu-24.04-arm
    timeout-minutes: 20
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@<sha> # v7.0.1
        with:
          fetch-depth: 1

      - name: Set up the Nx workspace
        id: nx
        uses: monkilabs/.github/actions/setup-nx@<sha> # v1.0.0
        with:
          nx-cache-key-prefix: nx-test

      # Pull requests only: github.base_ref is empty on any other event.
      - name: Lint, test and build the affected projects
        if: github.event_name == 'pull_request'
        env:
          BASE_REF: ${{ github.base_ref }}
        run: npx nx affected -t lint test build --base="origin/$BASE_REF" --head=HEAD

      - name: A check of your own
        run: ./scripts/check-something.sh

      - name: Save the Nx cache
        if: ${{ !cancelled() && steps.nx.outputs.nx-cache-key != '' }}
        uses: actions/cache/save@<sha> # v6.1.0
        with:
          path: |
            .nx/cache
            .nx/workspace-data
          key: ${{ steps.nx.outputs.nx-cache-key }}
```

## convex-e2e.yml

`.github/workflows/convex-e2e.yml`. One job, `Playwright`: the Playwright e2e
projects a change affects, against a throwaway Convex backend started inside
the job. In order: the gate's files stage (git only, so a change to CI files
alone costs a checkout and seconds), setup-nx, the gate's nx stage, the
backend with the checkout's functions, your `prepare-command`, the Playwright
browsers (cached per Playwright version and browser set), your
`build-command`, the chosen projects' e2e target, by name and uncached, and
the check that each ran a test. The reports are uploaded when the job fails.
Built on [`e2e-gate`](#e2e-gate) and
[`convex-local-backend`](#convex-local-backend). A job with steps of its own
(two projects that need different environments, a second lane against a stub,
a check between the build and the run) uses those directly: a reusable
workflow cannot take steps.

Each e2e project's Playwright config must write a JSON report in CI to
`report-path` (see [`e2e-gate`](#e2e-gate)). The calling workflow's file
counts as machinery: a change to it runs every e2e project. No Nx cache is
restored or saved.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `build-command` | empty | Builds what the specs serve, such as `npx nx build web --skip-nx-cache`. Runs after the backend and the browsers, with the backend's URL in the variables `convex-url-env` names. Empty: no build step. |
| `prepare-command` | empty | Runs after the backend is up, before the browsers and the build: seed data, fakes of outside services, files the build reads. `npx convex run` reaches the backend. |
| `target` | `e2e` | The e2e target. The gate chooses among the projects that have it. |
| `configuration` | empty | The target's configuration, such as `ci`. Empty: the target's default. |
| `e2e-args` | empty | Arguments for Playwright after `--`, such as `--max-failures=5`. Split on spaces. |
| `parallel` | `1` | How many e2e projects run at once. Each usually starts the app on the same port. |
| `browsers` | `chromium` | Playwright browsers to install, separated by spaces. |
| `all-projects` | `false` | Run every e2e project, whatever changed. Off a pull request, every project runs anyway. |
| `machinery` | empty | Regular expressions, one per line, for files that decide how E2E runs but that no e2e project owns. A change to one runs every e2e project. |
| `skip` | `^\.github/` | Regular expressions, one per line. When every changed file matches one, E2E is skipped. |
| `scope-command` | empty | As in [`e2e-gate`](#e2e-gate): prints `all <reason>` or `affected <reason>`. |
| `env` | empty | Extra environment for every step from the backend on, one `NAME=value` per line. Not for secrets. |
| `convex-url-env` | empty | Variables to set to the backend's URL, such as `NEXT_PUBLIC_CONVEX_URL VITE_CONVEX_URL`. |
| `convex-site-url-env` | empty | Variables to set to its HTTP actions URL. |
| `convex-env` | empty | Variables to set on the backend before the push, one `NAME=value` per line. Not for secrets. |
| `convex-auth-keys` | `false` | Sets `JWT_PRIVATE_KEY` and `JWKS` on the backend, a key pair made for this run, for Convex Auth. |
| `convex-version` | empty | The backend version. Empty: the latest. |
| `convex-function-logs` | `false` | Streams the functions' logs and prints them when the job fails. |
| `report-path` | `dist/.playwright/apps/{project}/results.json` | Where each project's JSON report is; `{project}` stands for the project. |
| `report-dir` | `dist/.playwright/apps/` | The directory uploaded when the job fails. |
| `artifact-name` | `playwright-report` | The uploaded report's name. Give each call its own when one workflow calls this twice. |
| `runner` | `ubuntu-24.04-arm` | Runner label. |
| `timeout-minutes` | `20` | The job's time limit. |
| `node-version` | empty | A Node version spec, such as `24`. Wins over `node-version-file`. |
| `node-version-file` | `.nvmrc` | The file that names the Node version. |
| `dependency-cache` | `npm` | `npm` or `node-modules`, as in `setup-nx`. |

Secrets: one, `secret-env`, optional. A reusable workflow reads only the
secrets it names, and `secrets: inherit` would hand every secret you have to a
shared job, so you compose this one from your own secrets, one `NAME=value`
per line, as below. The first step masks each value. The prepare, build and
test steps export them to your commands and unset the variable that carried
them; they are never written to the job's environment, so setup-nx, the
caches, the backend action and the upload never get them. Limits:

- A value cannot hold a line break; such a secret is refused. Store a PEM key
  on one line, or base64-encoded, and decode it in your command.
- An empty value, which is what a pull request from a fork or Dependabot
  gets, leaves the variable unset. A command that needs it must check.
- Every process your commands start inherits them, the app under test
  included.
- A secret your Convex functions read goes on the backend from
  `prepare-command`, with `npx convex env set`, not in `convex-env`.

Public values (a site URL, a test key) go in `env`, which is not masked.
Permissions: `contents: read`. The check is named
`<your job's name> / Playwright`.

```yaml
name: E2E

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: [main]

concurrency:
  group: e2e-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  e2e:
    name: E2E
    if: github.event.pull_request.draft != true
    uses: monkilabs/.github/.github/workflows/convex-e2e.yml@<sha> # v1.0.0
    with:
      convex-auth-keys: true
      convex-env: |
        SITE_URL=http://localhost:3000
      convex-url-env: NEXT_PUBLIC_CONVEX_URL
      prepare-command: npx convex run seed:e2e
      build-command: npx nx build web --skip-nx-cache
      configuration: ci
      machinery: |
        ^convex/seed\.ts$
      env: |
        NEXT_PUBLIC_SITE_URL=http://localhost:3000
    secrets:
      secret-env: |
        ANALYTICS_KEY=${{ secrets.ANALYTICS_KEY }}
```

## convex-local-backend

`actions/convex-local-backend`. Starts a throwaway Convex backend inside the
job, listening on 127.0.0.1 only, and pushes the checkout's functions to it, so
E2E specs can sign in and write data with no deployment and no stored Convex
secret. It runs the backend binary from Convex's GitHub release, the version
the Convex CLI would download, and keeps it in the Actions cache once per
version, runner OS and architecture. The instance secret is random for each
run, and the admin key made from it is masked. The header of
`actions/convex-local-backend/action.yml` lists the steps.

Check out and install your dependencies first (setup-nx does both): the push
runs the `convex` package from your `node_modules`, version 1.33 or later,
whose `--env-file` reliably names the deployment. The push reads its
deployment from that env file only, so neither a `.env.local` nor the job's
environment can redirect it.
Seed data, fakes of outside services and checks of your own are steps after
this one; with `export-env`, their `npx convex run` reaches this backend.

Runs on Linux and macOS runners, x64 and ARM, with Node 22.18 or later. Nothing
to clean up on a GitHub-hosted runner, which stops a job's processes when the
job ends. To free the ports sooner, kill the `pid` output, and
`function-logs-pid` with `function-logs`. A failed run stops what it started.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `version` | empty | The backend version, such as `precompiled-2026-12-17-eff3605`. Empty: the latest, as the Convex CLI resolves it. |
| `port` | `3210` | The backend's port on 127.0.0.1. HTTP actions take the next one. |
| `instance-name` | `e2e` | The instance name, the part of the admin key before the `\|`. |
| `env` | empty | Variables to set on the backend before the push, one `NAME=value` per line. Not for secrets: it is part of your workflow file. |
| `convex-auth-keys` | `false` | `true` sets `JWT_PRIVATE_KEY` and `JWKS`, a key pair made for this run, as Convex Auth reads them. |
| `push` | `true` | `false` starts the backend without pushing the functions. |
| `typecheck` | `disable` | The push's `--typecheck`: `enable`, `try` or `disable`. |
| `push-timeout-seconds` | `300` | How long the push may run before it is stopped. |
| `ready-timeout-seconds` | `120` | How long the backend may take to answer after it starts. |
| `attempts` | `3` | Tries for the version lookup and for the download. |
| `retry-seconds` | `20` | The pause before a retry, times the attempt number. |
| `cache` | `true` | Keeps the binary in the Actions cache. |
| `export-env` | `true` | Writes `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY` to the job's environment. Refuses when a deploy key or `CONVEX_DEPLOYMENT` is set, either of which would win over them. |
| `url-env` | empty | Variables to set to the backend's URL for later steps, separated by spaces, such as `NEXT_PUBLIC_CONVEX_URL`. |
| `site-url-env` | empty | Variables to set to its HTTP actions URL. |
| `function-logs` | `false` | `true` streams the functions' logs to the `function-log-file` output. |

Outputs: `url`, `site-url`, `admin-key` (masked), `env-file` (for
`npx convex <command> --env-file <file>`), `version`, `pid`, `log-file`,
`function-log-file` and `function-logs-pid`. Secrets: none; the admin key is
made in the job. A secret your functions read goes on the backend in a step
after this one, with `npx convex env set`. Permissions: `contents: read`.

```yaml
      - name: Start a throwaway Convex backend
        id: backend
        uses: monkilabs/.github/actions/convex-local-backend@<sha> # v1.0.0
        with:
          convex-auth-keys: true
          env: |
            SITE_URL=http://localhost:3000
          url-env: NEXT_PUBLIC_CONVEX_URL

      - name: Seed the backend
        run: npx convex run seed:e2e

      - name: Build the web app
        run: npx nx build web --skip-nx-cache
```

## e2e-gate

`actions/e2e-gate`. Decides which Nx e2e projects a change needs before the
job pays for browsers and a build, and checks afterwards that each one ran a
test, so an E2E check cannot go green having tested nothing. One call per
stage:

- `files`, before any setup, with git and the runner's Node only: `run` when
  a machinery file changed (the calling workflow's file is one), `skip` when
  every changed file matches `skip`, else `nx`. Off a pull request, every e2e
  project runs.
- `nx`, after setup-nx: names the e2e projects to run. All of them when the
  files stage said `run` or the scope command printed `all`, else the ones
  `nx show projects --affected` names; none is `skip`.
- `ran`, after the run: each project in `projects` needs a Playwright JSON
  report at `report-path` with a passed test. No report, or only skipped
  tests, fails.

Every answer it cannot reach cleanly (a failed fetch, an Nx error, a failing
scope command) is `run`, and the reason goes to the job summary either way.
Run the projects the nx stage names, by name and with `--skip-nx-cache`,
rather than `nx affected` again: for a change to machinery alone, `nx affected`
selects nothing and passes. Delete the reports before the run, so a stale one
cannot pass the check. Each project's Playwright config needs a JSON reporter
in CI, such as `['json', { outputFile: 'results.json' }]` written to
`report-path`.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `stage` | required | `files`, `nx` or `ran`. |
| `base-ref` | the pull request's base | Fetched as `origin/<base-ref>`. Empty (not a pull request): every e2e project runs. |
| `all-projects` | `false` | files, nx: `true` runs every e2e project, whatever changed. |
| `machinery` | empty | files: regular expressions, one per line, for files that decide how E2E runs but that no project owns (the job's scripts, the seed, fakes of outside services). A change to one runs every e2e project. |
| `workflow-ref` | the running workflow | files: its file counts as machinery. Empty: none. |
| `skip` | `^\.github/` | files: regular expressions, one per line. When every changed file matches one: `skip`. |
| `files-verdict` | `nx` | nx: the files stage's verdict. `run` names every e2e project without asking Nx. |
| `target` | `e2e` | nx: the e2e target; the projects that have it are the ones the gate chooses from. |
| `scope-command` | empty | nx: a command that prints `all <reason>` when the change affects every project (a root tool every project runs through but none imports) or `affected <reason>`. It reads `NX_BASE` and `NX_HEAD`. Failing, or printing anything else, runs every e2e project. |
| `expected-projects` | empty | nx: the e2e projects your job runs, one step each, separated by spaces. Fails when Nx's list differs, so a new project cannot go unrun. |
| `projects` | empty | ran: the projects that had to run, the nx stage's `projects` output. |
| `only` | empty | ran: check only this project, and only when `projects` names it. For a job that runs each project in a step of its own. |
| `report-path` | `dist/.playwright/apps/{project}/results.json` | ran: where each project's JSON report is; `{project}` stands for the project. |

Outputs: `verdict` (`run`, `skip`, or `nx` from the files stage), `reason`,
and from the nx stage `projects`, separated by spaces, and `projects-json`, the
same as a JSON array. Secrets: none. Permissions: `contents: read`; the files
stage fetches the base branch with the checkout's token.

```yaml
    steps:
      - uses: actions/checkout@<sha> # v7.0.1
        with:
          fetch-depth: 1

      - name: Classify the change for E2E
        id: files
        uses: monkilabs/.github/actions/e2e-gate@<sha> # v1.0.0
        with:
          stage: files
          machinery: |
            ^scripts/e2e-
            ^convex/seed\.ts$

      - name: Set up the Nx workspace
        if: steps.files.outputs.verdict != 'skip'
        uses: monkilabs/.github/actions/setup-nx@<sha> # v1.0.0

      - name: Ask Nx which e2e projects run
        id: gate
        if: steps.files.outputs.verdict != 'skip'
        uses: monkilabs/.github/actions/e2e-gate@<sha> # v1.0.0
        with:
          stage: nx
          files-verdict: ${{ steps.files.outputs.verdict }}

      # The backend, the browsers and the build, each with
      # if: steps.gate.outputs.verdict == 'run'

      - name: Run web-e2e
        if: contains(fromJSON(steps.gate.outputs.projects-json || '[]'), 'web-e2e')
        run: |
          rm -f dist/.playwright/apps/web-e2e/results.json
          npx nx run web-e2e:e2e --skip-nx-cache

      - name: Check that E2E ran tests
        if: steps.gate.outputs.verdict == 'run'
        uses: monkilabs/.github/actions/e2e-gate@<sha> # v1.0.0
        with:
          stage: ran
          projects: ${{ steps.gate.outputs.projects }}
```

## pin-check.yml

`.github/workflows/pin-check.yml`. Fails when a `uses:` line under your
`.github/` names an action or a reusable workflow by anything but a full
commit SHA, or when the comment after the SHA does not start with a version.
Local actions (`./...`) and Docker images (`docker://...`) are skipped. One
job on `ubuntu-slim`, `Actions pinned to commit SHAs`. It reads lines whose
first word is `uses:` or `- uses:`, so it does not see a quoted `"uses":` key
or a flow mapping, and it does check such a line inside a `run:` body.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `path` | `.github` | The directory to scan. |
| `comment-pattern` | `v[0-9]+\.[0-9]+\.[0-9]+` | POSIX extended regex the comment must match, from its start up to a space or its end. |

Secrets: none. Permissions: `contents: read`.

```yaml
jobs:
  pins:
    uses: monkilabs/.github/.github/workflows/pin-check.yml@<sha> # v1.0.0
    with:
      # Also accept a pin of this repository by the pull request that added
      # it, until it has release tags: `# monkilabs/.github#7`.
      comment-pattern: 'v[0-9]+\.[0-9]+\.[0-9]+|monkilabs/\.github#[0-9]+'
```

## pr-title

`actions/pr-title`. Fails a pull request whose title does not start with a
conventional-commit type (`feat: …`, `fix(auth): …`, `refactor!: …`). Release
tooling reads those types to pick a version, so a merge titled "Add gift cards"
cuts a patch where a minor was due.

It checks every commit subject too, because a rebase merge or a merge commit
puts them all on the default branch. Where squash is the only way to merge and
the title is the squash subject, turn that off.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `types` | the usual ten | The accepted types, separated by spaces: feat, fix, docs, chore, refactor, perf, test, ci, build and revert. |
| `check-commits` | `true` | Check the commit subjects too, the first 100. `git` reads them all from the checked-out history instead, for a job that has it. |

Secrets: none. Permissions: `pull-requests: read`, to list the commits. No
checkout. Give it a workflow of its own: it has to run again when a title is
edited, and on every pull request, documents included.

```yaml
name: PR title
on:
  pull_request:
    branches: [main]
    types: [opened, edited, reopened, synchronize, ready_for_review]
concurrency:
  group: pr-title-${{ github.event.pull_request.number }}
  cancel-in-progress: true
permissions:
  pull-requests: read
jobs:
  title:
    if: github.event.pull_request.draft == false
    name: Conventional title
    runs-on: ubuntu-slim
    timeout-minutes: 5
    steps:
      - uses: monkilabs/.github/actions/pr-title@<sha> # v1.4.0
```

## checked-commit

`actions/checked-commit`. For a repository whose pre-push hook runs lint, the
type check and the build: says whether it already passed on the pull request's
commit, so that a paid job need not run them again. The header of its
`action.yml` has the reasoning and the limits.

Two halves. The hook's is `actions/checked-commit/record-pass.sh`, copied beside
the hook. When every check passed, the checkout is clean and `node_modules` holds
what `package-lock.json` says, it points `refs/checked/<branch>` at the commit,
and it removes the notes of branches that are gone:

```bash
. "$(dirname "$0")/record-pass.sh"
read_pushed_refs            # before anything else reads the hook's input
# … the checks …
record_pass "$REMOTE"
```

CI's is the action. Its output `passed` is `true` only when that note names
exactly the pull request's head commit. A bot, `git push --no-verify`, a later
push and an unanswered question all give `false`.

Secrets: none. Permissions: `contents: read`.

```yaml
- id: checked
  uses: monkilabs/.github/actions/checked-commit@<sha> # v1.5.0
- name: Lint
  if: steps.checked.outputs.passed != 'true'
  run: npm run lint
```

Keep the tests, the audit and the secret scan in CI whatever it says, and run
everything on the default branch once a day: a hook runs on the author's
machine, not on the runner.

## changed-since-green

`actions/changed-since-green`. For a scheduled run of everything on the default
branch: says whether anything changed since this workflow last succeeded there.
After a failure it keeps saying yes.

| Input | Default | Meaning |
| --- | --- | --- |
| `ignore` | none | A regular expression. A changed file whose path matches does not count. |

Secrets: none. Permissions: `actions: read` and `contents: read`.

```yaml
- id: main
  uses: monkilabs/.github/actions/changed-since-green@<sha> # v1.5.0
  with:
    ignore: '\.md$|^coverage-baseline\.json$'
- name: Test
  if: steps.main.outputs.changed == 'true'
  run: npm test
```

## docker-check.yml

`.github/workflows/docker-check.yml`. Builds a Dockerfile with Buildx and
pushes nothing: the image goes to the build cache only, and the layers to the
GitHub Actions cache. No registry credentials. Trigger it on the pull requests
that can change the image, with `paths`. One job, `Build <file>`.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `file` | `Dockerfile` | The Dockerfile. |
| `context` | `.` | The build context. |
| `target` | empty | The stage to build; empty builds the last. |
| `build-args` | empty | One `NAME=value` per line. Not for secrets: they stay in the image's history. |
| `runner` | `ubuntu-24.04` | Runner label, which sets the architecture. |
| `timeout-minutes` | `20` | The job's time limit. |
| `cache-scope` | from `file` | GitHub Actions cache scope. Give each build of one Dockerfile with different build-args its own. |
| `cache-mode` | `min` | `min` caches the final stage's layers, `max` every stage's. |

Secrets: none. Permissions: `contents: read`.

```yaml
name: Docker build check

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
    paths:
      - 'apps/web/**'
      - '.dockerignore'
      - 'package-lock.json'
      - '.github/workflows/docker-check.yml'

permissions:
  contents: read

jobs:
  web:
    if: github.event.pull_request.draft == false
    uses: monkilabs/.github/.github/workflows/docker-check.yml@<sha> # v1.0.0
    with:
      file: apps/web/Dockerfile
      build-args: |
        NEXT_PUBLIC_SITE_URL=https://example.com
```

## i18n-check.yml

`.github/workflows/i18n-check.yml`, built on the composite action
`actions/i18n-check`. Checks next-intl JSON message catalogs against the
source locale's, and fails with an annotation on the catalog line. One job on
`ubuntu-slim`, `Translation catalogs`: it sets up Node and installs nothing.
A job that already has a checkout (an Nx job, say) runs the action as a step
instead, with the same inputs.

It reads one file per locale (`messages/en.json`) or a folder per locale with
a namespace per file (`messages/en/common.json` holds `common.*`), whichever
the source locale uses. It fails:

- a key the source has and a locale lacks, or one a locale has and the source
  does not;
- an empty message, or a value that is not a string (an array is left alone,
  for `t.raw`);
- a message next-intl cannot parse, such as a plural or select without
  `other`;
- a translation that adds or drops an argument or a rich-text tag, uses an
  argument as another kind (a plain value where the source has a select or a
  date), or gives a select other branches than the source's;
- a key written twice in one object, or one with a dot in its name.

A plain `{count}` in one language and a plural on it in another is accepted:
which one a sentence needs depends on the language. A translation that leaves
out a select is a warning, since its language may not make that choice.
Plural branches are never compared with the source's; `plural-categories`
checks them against each language's CLDR rules instead.

The scan behind `unknown-keys` and `unused-keys` follows `useTranslations`,
`getTranslations` and `createTranslator` calls with a literal namespace, and
literal keys on them. It cannot see a translator made in a helper, which is
what `dynamic-keys` is for; the header of `actions/i18n-check/usage.ts` says
what else it cannot see.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `messages-dir` | required | The catalogs' directory, relative to the repository root. |
| `source-locale` | `en` | The locale every other catalog is checked against. |
| `allow-missing` | empty | Locales that may lack keys, or `*`: a catalog still being translated, in an app that falls back to the source. Their missing keys are counted, not failed. |
| `ignore-keys` | empty | Key patterns left out of every check. `*` matches within one segment, `**` across segments: `legal.**`, `**.few`. |
| `plural-categories` | `off` | `known`: no plural branch for a category the language lacks (`few` in German). `complete`: also a branch for each category a whole number selects (Czech `few` for 2 to 4). |
| `locale-tags` | empty | For `plural-categories`: `locale=language` pairs for a locale named otherwise than its language's tag, such as `cz=cs`. An unknown name fails; another language's tag does not (`se` is Northern Sami, not Swedish), so map it. |
| `source-dirs` | empty | For the two scans: the directories whose code reads the catalog. Tests, stories, `node_modules` and hidden folders are skipped. |
| `unknown-keys` | `off` | `warn` or `error`: a literal key the code reads that the source catalog lacks. |
| `unused-keys` | `off` | `warn` or `error`: a source key no code reads. |
| `dynamic-keys` | empty | For `unused-keys`: key patterns the code reads where the scan cannot see, never reported unused. |
| `node-version` | `24` | Workflow only: the Node version. The plural check reads the CLDR rules built into Node. |
| `runner` | `ubuntu-slim` | Workflow only: runner label. |
| `timeout-minutes` | `5` | Workflow only: the job's time limit. |

Lists are separated by spaces or lines. Quote a pattern that starts with `*`
(`ignore-keys: '**.few'`): YAML reads a bare `*` as an alias. One catalog
directory per call: call it once for each. Outputs: none. Secrets: none. Permissions:
`contents: read`. The action needs a checkout and Node 22.18 or later.

```yaml
name: Translations

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
    paths:
      - 'apps/web/messages/**'
      - 'apps/web/src/**'
      - '.github/workflows/translations.yml'

permissions:
  contents: read

jobs:
  catalogs:
    if: github.event.pull_request.draft == false
    uses: monkilabs/.github/.github/workflows/i18n-check.yml@<sha> # v1.0.0
    with:
      messages-dir: apps/web/messages
      plural-categories: complete
      locale-tags: cz=cs
      source-dirs: apps/web/src
      unknown-keys: error
```

As a step in a job of your own:

```yaml
      - name: Check the translation catalogs
        uses: monkilabs/.github/actions/i18n-check@<sha> # v1.0.0
        with:
          messages-dir: apps/web/messages
```

## The deploy actions

Four composite actions make one release of a web app with a Convex backend on
Dokku, in this order, each in its own job:

1. [`build-web-image`](#build-web-image) builds the image, pushes it by digest
   and signs the digest.
2. [`deploy-convex`](#deploy-convex) pushes the backend's functions. It runs
   after the build because it is the first step that cannot be undone, so
   every step that can be retried for free comes first.
3. [`deploy-dokku`](#deploy-dokku) verifies the signature and deploys the
   image by its digest.
4. [`smoke-check`](#smoke-check) probes what now serves.

A step only your app needs (a generated file the build copies, a check of
your own after the deploy) stays in your workflow, before or after the action.
Each action's header says what the caller must do first, and its comments say
why each step is there. The tests in `tests/` run their steps with fake
commands; see [Tests](#tests).

## build-web-image

`actions/build-web-image`. Builds a Dockerfile with Buildx on a runner of the
target architecture, pushes it to GHCR, checks the pushed image's
architecture, and signs the pushed digest with keyless cosign. The layer cache
lives in GHCR, one ref per scope (`<image-repo>:buildcache-<scope>-<platform>`),
not in the Actions cache, whose 10 GB it would fill.

Check out first, and put any generated, gitignored file the Dockerfile copies
in place before this step.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `image-repo` | required | The image repository without a tag, such as `ghcr.io/owner/repo`. |
| `cache-scope` | required | This build's layer-cache scope, such as `staging` or `production`. |
| `tags` | required | Tags to push, one per line. The digest is what gets deployed. |
| `ghcr-username` | required | The ghcr.io user, typically `github.actor`. |
| `ghcr-token` | required | A token that can push to `image-repo`, typically `secrets.GITHUB_TOKEN`. |
| `build-args` | empty | One `NAME=value` per line. They stay in the image, so only values that may be public. |
| `shared-cache-scope` | `staging` | A scope whose cache every other scope also reads. Empty: each reads only its own. |
| `file` | `./apps/web/Dockerfile` | The Dockerfile. |
| `context` | `.` | The build context. |
| `platform` | `linux/amd64` | The target platform. Run the job on a runner of that architecture. |
| `sign` | `true` | Sign the pushed digest. `deploy-dokku` refuses an unsigned image. |

Outputs: `digest`, the pushed image's digest; deploy that, never a tag.
Secrets: `ghcr-token` only. Permissions: `contents: read`, `packages: write`,
and `id-token: write` for keyless signing.

```yaml
jobs:
  build:
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    environment: staging
    outputs:
      digest: ${{ steps.image.outputs.digest }}
    permissions:
      contents: read
      packages: write
      id-token: write
    steps:
      - uses: actions/checkout@<sha> # v7.0.1

      - name: Build and sign the web image
        id: image
        uses: monkilabs/.github/actions/build-web-image@<sha> # v1.0.0
        with:
          image-repo: ghcr.io/${{ github.repository }}
          cache-scope: staging
          tags: |
            ghcr.io/${{ github.repository }}:staging
          ghcr-username: ${{ github.actor }}
          ghcr-token: ${{ secrets.GITHUB_TOKEN }}
          build-args: |
            NEXT_PUBLIC_SITE_URL=${{ vars.NEXT_PUBLIC_SITE_URL }}
```

## deploy-convex

`actions/deploy-convex`. Runs `npx convex deploy` under a time limit per
attempt, and retries only the gateway errors (502-504, Cloudflare's 520-527
and 530, connection resets) a proxied backend answers when it is slow: up to 4
attempts, 30, 75 and 150 seconds apart. A stopped attempt is not retried, and
neither is any other failure.

Check out, set up Node and install your dependencies first; the action runs
the `convex` package from your `node_modules`. Restore any generated file the
functions import before it, and run a check that reads the deployed backend
after it.

Pass exactly one auth style: `convex-deploy-key` (Convex Cloud), or
`convex-self-hosted-url` with `convex-self-hosted-admin-key`.

With `plane` set, a step first proves that the key, the deploy URL and
`convex-url` (the URL the image was built with) name one deployment, of that
plane. Without `convex-instance-name` it derives the instance from the URL:
`db.<zone>` is the production instance `<label>-prod`, `db-staging.<zone>` the
staging instance `<label>-staging` (`<label>` is the zone's first label), and
on Convex Cloud the deployment is the first label of `<name>.convex.cloud`.
This catches a secret set at repository level, which every environment
inherits.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `convex-self-hosted-url` | empty | The self-hosted backend's URL. |
| `convex-self-hosted-admin-key` | empty | Its admin key, `<instance>\|<secret>`. |
| `convex-deploy-key` | empty | A Convex Cloud deploy key. |
| `attempt-timeout-seconds` | `600` | How long one attempt may run before it is stopped. |
| `plane` | empty | `staging` or `production`: runs the plane check. Empty skips it. |
| `convex-url` | empty | With `plane`: the Convex URL the web image was built with. |
| `convex-instance-name` | empty | With `plane`: the deployment the credentials must name, instead of the derived one. |

Outputs: none. Secrets: the admin key or the deploy key. Permissions:
`contents: read`.

```yaml
      - name: Deploy Convex functions
        uses: monkilabs/.github/actions/deploy-convex@<sha> # v1.0.0
        with:
          plane: staging
          convex-url: ${{ vars.NEXT_PUBLIC_CONVEX_URL }}
          convex-self-hosted-url: ${{ vars.CONVEX_SELF_HOSTED_URL }}
          convex-self-hosted-admin-key: ${{ secrets.CONVEX_SELF_HOSTED_ADMIN_KEY }}
```

## deploy-dokku

`actions/deploy-dokku`. Verifies the image's cosign signature against the
identity you name, then runs `dokku git:from-image <app> <image@digest>` over
SSH as the `dokku` user, with a pinned host key. An image named by a tag is
refused. With `access-client-id`, SSH goes through a Cloudflare Access tunnel
(a pinned, checksummed `cloudflared`, x64 runners only), so the node's port 22
can stay closed to the internet.

It retries a pull that collided with another release on the same node (shared
layers pulled together, or another app's image prune deleting the pull's
lease), up to 3 attempts. Every other failure fails at once. It runs
`ps:rebuild` only when dokku says the image is already committed ("No changes
detected"), never as a fallback. The SSH key and known hosts are written under
`$RUNNER_TEMP` and removed in the last step, which always runs.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `image` | required | The image with its digest: `<repo>@sha256:<hex>`. |
| `app` | required | The Dokku app. |
| `host` | required | The Dokku host. |
| `ssh-private-key` | required | A key the `dokku` user accepts. |
| `ssh-known-hosts` | required | The host's key line(s). |
| `cosign-identity-regexp` | required | The signing workflow's identity, as a regex: `^https://github\.com/<owner>/<repo>/\.github/workflows/<file>@refs/...$`. |
| `cosign-oidc-issuer` | `https://token.actions.githubusercontent.com` | The OIDC issuer. |
| `registry` | `ghcr.io` | The registry holding the image and its signature. |
| `registry-username` | empty | The registry user, for reading the signature. |
| `registry-password` | empty | A token that can read the signature. For a private GHCR package, `GITHUB_TOKEN` is refused for the `.sig` tag: use one with `read:packages`. Empty: no login. |
| `access-client-id` | empty | Cloudflare Access service-token ID. Set: SSH goes through the tunnel. |
| `access-client-secret` | empty | Its secret. |

Outputs: none. Secrets: `ssh-private-key`, `registry-password`,
`access-client-secret`. Permissions: `contents: read`; the registry token, not
the job's, reads the signature. Runs on an x64 runner with Docker (the
registry login uses the Docker CLI).

```yaml
      - name: Deploy to Dokku
        uses: monkilabs/.github/actions/deploy-dokku@<sha> # v1.0.0
        with:
          image: ghcr.io/${{ github.repository }}@${{ needs.build.outputs.digest }}
          app: ${{ vars.DOKKU_APP }}
          host: ${{ vars.DOKKU_HOST }}
          ssh-private-key: ${{ secrets.DOKKU_DEPLOY_SSH_KEY }}
          ssh-known-hosts: ${{ vars.DOKKU_SSH_KNOWN_HOSTS }}
          cosign-identity-regexp: ^https://github\.com/${{ github.repository }}/\.github/workflows/deploy\.yml@refs/heads/main$
          registry-username: ${{ github.actor }}
          registry-password: ${{ secrets.GHCR_READ_TOKEN }}
          access-client-id: ${{ vars.DOKKU_ACCESS_CLIENT_ID }}
          access-client-secret: ${{ secrets.DOKKU_ACCESS_CLIENT_SECRET }}
```

## smoke-check

`actions/smoke-check`. Probes a deploy after the flip. `<site-url>/api/public-health`
must answer a body with `"status":"ok"`, so your app needs that route. With a
backend, a public, no-argument Convex query must answer `"status":"success"`,
each query in `convex-checks` must answer `true`, and the query in
`site-url-query` must answer the backend's SITE_URL with the same origin as
`site-url`. Each probe is tried `attempts` times, `delay` seconds apart; a
definite wrong answer (`false`, a redirect to a login) fails at once. It runs
every probe before failing, so one run names every problem.

Needs nothing checked out: bash, curl, jq and sed. A check of your own (more
pages, security headers) is a step after it.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `site-url` | required | The web app's public base URL. |
| `convex-url` | empty | The backend's public URL. Set it with `convex-query`, or neither. |
| `convex-query` | empty | A public, no-argument query, `module:function`. |
| `convex-checks` | empty | Public, no-argument queries that must answer `true`, one per line. |
| `site-url-query` | empty | A public query that answers the backend's SITE_URL. |
| `attempts` | `6` | Tries per probe. |
| `delay` | `10` | Seconds between tries. |

Outputs: none. Secrets: none. Permissions: none beyond the job's.

```yaml
      - name: Smoke check
        uses: monkilabs/.github/actions/smoke-check@<sha> # v1.0.0
        with:
          site-url: ${{ vars.NEXT_PUBLIC_SITE_URL }}
          convex-url: ${{ vars.NEXT_PUBLIC_CONVEX_URL }}
          convex-query: health:ping
```

## mutation-score.yml

`.github/workflows/mutation-score.yml`, built on `actions/mutation-score`. One
job, `Mutation score`. A mutation tool plants small mistakes in the code and
counts how many the tests notice. This runs yours on the units that need it, and
writes each unit's score to the job summary, beside the floor for its risk, with
the mistakes nobody noticed. A unit is a folder with a `SPEC.md`.

**No score fails the check.** It reports, and people decide.

On a pull request it takes the units whose code or acceptance tests changed. On
any other event, such as a weekly schedule, it takes every unit. The units are
chosen right after the checkout. When there is none, the job says so and ends
before it installs anything, so you can call it before you have a unit.

**You install and configure the tool**, as a dependency in `package-lock.json`.
StrykerJS is the expected one. Any tool works that writes the
[mutation-testing report schema](https://github.com/stryker-mutator/mutation-testing-elements)
as JSON. The command gets the files to mutate in two forms:

- `$MUTATE`: patterns in one comma-separated list, for Stryker's `--mutate`.
  Put it in quotes.
- `$MUTATE_FILES`: a file with one path per line, for other tools, and for more
  files than one variable holds.

A unit's code is everything in its folder but `SPEC.md`, `contract.*`,
`unit.json` and `acceptance/`, less what `extensions` and `exclude` leave out.
Your configuration decides which tests run. With the acceptance tests alone, the
score says how well the spec is tested.

The floors come from `mutation_floor` in `manifest.yaml`, such as
`{ critical: 80, standard: 60 }`. Those two numbers are also what applies where
the file says nothing. Low-risk units have no floor.

**What does fail** is a run that measured less than it seems to:

- the command wrote no report, or one it stopped in the middle of;
- it failed before it had a result for every unit;
- the report holds mutants, but none in these units.

A unit with nothing to mutate, such as one that holds only types, gets a warning.
So does a command that fails after it measured every unit, as Stryker does at a
`break` threshold.

**Cost.** In the first pilot, a full run over 18 units planted 1,000 mistakes and
took half an hour. At that size, running it every night costs about $5 a month,
so one run costs about 17 cents, and a weekly run stays under $1 a month.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `command` | required | Mutates the files in `$MUTATE` or `$MUTATE_FILES`, and writes the JSON report. |
| `report-path` | `reports/mutation/mutation.json` | The report, or several separated by spaces or lines. Each is deleted before the run. |
| `path` | `.` | The directory to search for units. |
| `ignore` | empty | Directories to leave out, as in [`spec-check`](#spec-check). |
| `extensions` | `js cjs mjs jsx ts cts mts tsx vue svelte` | The file extensions the tool can mutate. |
| `exclude` | tests, stories, type declarations | Regular expressions, one per line, for files in a unit that are not code to mutate. |
| `manifest` | `manifest.yaml` | The file with `mutation_floor`. It may be missing. |
| `runner` | `ubuntu-24.04-arm` | Runner label. |
| `timeout-minutes` | `60` | The job's time limit. A run that reaches it fails and reports nothing. |
| `node-version` | empty | A Node version spec, such as `24`. Wins over `node-version-file`. |
| `node-version-file` | `.nvmrc` | The file that names the Node version. |
| `env` | empty | Extra environment for the command, one `NAME=value` per line. Not for secrets. |

Outputs: none. Secrets: none. Permissions: `contents: read`. npm only: it runs
`npm ci`. The check is named `<your job's name> / Mutation score`.

```yaml
name: Mutation score

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  schedule:
    - cron: '23 3 * * 1'
  workflow_dispatch:

concurrency:
  group: mutation-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  mutation:
    name: Mutation
    if: github.event.pull_request.draft != true
    uses: monkilabs/.github/.github/workflows/mutation-score.yml@<sha> # v1.4.0
    with:
      command: npx stryker run --mutate "$MUTATE" --reporters json
```

A job with a setup of its own uses the action directly, once with
`stage: select` before the setup and once with `stage: run` after it; the header
of `actions/mutation-score/action.yml` says how.

## coverage-ratchet

`actions/coverage-ratchet` and `.github/workflows/coverage-ratchet.yml`. Hold
each project's test coverage to a committed baseline file, so coverage can
only go up. The action has two modes:

- `check`, in a pull request's test job after its coverage run, fails naming
  every project and metric that fell below the baseline, and writes nothing.
  An improvement never fails.
- `ratchet`, on the default branch after each merge, makes the same checks,
  then rewrites the baseline upward to what was measured. It never lowers a
  number, except where covered code was removed (below). With `push: true`
  it commits the file and pushes it to the default branch.

The reusable workflow is that post-merge job: checkout, setup-nx, your
coverage command, the action in ratchet mode with `push`, then the Nx cache
saved. A job that needs its own setup before the tests (a generated file, a
secret) uses the action directly, with `mode: ratchet` and `push: true`. The
headers of `actions/coverage-ratchet/action.yml` and `coverage-ratchet.ts`
say why each rule is there.

What it reads:

- **The baseline**, JSON mapping each project to its `lines`, `statements`,
  `branches` and `functions` percentages, and optionally `uncovered`: the
  count of uncovered items per metric (`total - covered` in the summary),
  whole numbers. The ratchet writes the counts; an entry without them is
  still valid. It must exist: commit it holding `{}` to start, and the first
  ratchet fills it. Nothing else may write it.

```json
{
  "web": {
    "lines": 90.12, "statements": 89.5, "branches": 81.07, "functions": 88.4,
    "uncovered": { "lines": 312, "statements": 355, "branches": 190, "functions": 41 }
  }
}
```

- **The coverage summaries**: each project's Istanbul json-summary
  (`coverage-summary.json`, from Jest's or Vitest's `json-summary` reporter)
  in a directory named for the project, at any depth under `coverage-dir`.
  `coverage/apps/web/coverage-summary.json` is the project `web`, which is
  what a Jest `coverageDirectory` of `coverage/<project root>` gives. Two
  summaries in directories of the same name fail.
- **The policy**, optional. Every metric of every project must be at
  `target` or better, unless the project lists that metric under
  `exemptions` with a reason. Keys other than these two are ignored, which
  leaves room for a `"//"` comment. When an exempt metric reaches the
  target, a notice says to take it out.

```json
{
  "target": 95,
  "exemptions": {
    "web": { "metrics": ["branches"], "reason": "What is untested, and what gets it there." }
  }
}
```

The rules, in both modes:

- A metric more than `tolerance` points below its baseline fails, and so
  does one below the policy's target. A dip inside the tolerance passes and
  never lowers the baseline.
- A project whose baseline records coverage must produce a summary with
  numbers. Deleting every test of a project under `passWithNoTests` writes a
  summary of "Unknown"s, and that fails; so does a missing summary. A project
  that never had coverage (all zeros) is exempt.
- A project the baseline has not seen gets its entry from its first summary.

**Removed covered code.** Deleting well-tested code, or moving it to another
project, lowers a percentage though no line lost its test: the uncovered
count does not rise. So a drop past the tolerance is forgiven, with a
notice, when the entry that supplied the compared number holds that
metric's `uncovered` count and the run's count is no higher. Ratchet mode
then writes the lower percentage, so the baseline tracks what is there.
Deleting tests raises the uncovered count, so that still fails. An entry
without counts keeps the plain rule, a forgiven metric is still held to the
policy's target, and a baseline file below the floor still fails.

With a floor, the count comes from the floor: where the floor raised the
number, the floor's count; otherwise the lower of the two, and none at all
when the floor lists the project without that count. A pull request can edit
its counts as easily as its percentages, and the floor's whole-file check
compares only the percentages. So, as with an edit to the workflow or the
action's pin, the counts are only as sound as the review of a change to the
baseline file. A raised count that merges forgives a later fall, until the
next write of the file records the measured counts again.

**When the counts are written.** Ratchet mode writes the file when a
percentage changed, or when a measured project's entry lacks a count the run
measured. Whenever it writes, it records the current counts of every project
it measured. A count that drifted while no percentage changed does not, on
its own, rewrite the file: that would be a commit on nearly every merge. So
a count can lag. One that lags low forgives less than it could, until the
next write; one that lags high forgives that many more uncovered items.

The first ratchet run on a baseline without counts adds them for every
project it measured, in one commit, along with any number that rose. Until
that commit is on the default branch, the floor holds no counts, so a pull
request that removes covered code fails as it did before: adopt the action,
let one post-merge run record the counts, then remove the code.

**The floor.** In a pull request the baseline file is the pull request's own
copy, so it could lower a number, or delete a project's entry, and pass.
`floor-from-default-branch: true` reads the default branch's copy as of the
commit HEAD left it, through the API, and holds every metric to the higher
of the two. A baseline file below it fails even when no project was
measured, since a change to that file alone affects no project. That commit
is the one whose code the run measured: on a branch tip, where the branch
was cut (or last merged the default branch); on a pull request's merge
commit, the default branch's tip. Where the default branch had no baseline
yet, a warning says so and no floor applies. `floor` takes a file an earlier
step wrote instead.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `mode` | required | `check` or `ratchet`. |
| `baseline` | `coverage-baseline.json` | The baseline file. |
| `coverage-dir` | `coverage` | The directory the summaries are under. |
| `policy` | empty | The policy file. Empty: no policy. |
| `projects` | `all` | The projects this run measured, separated by spaces, commas or newlines, or as one JSON array; empty means none. Each one the baseline records coverage for must have a summary. `all`: every project in the baseline and the floor. A project with a summary is checked whether listed or not. |
| `floor` | empty | Check mode. A baseline file the change cannot edit. |
| `floor-from-default-branch` | `false` | Check mode. `true` reads the floor from the default branch, as above. Not with `floor`. |
| `tolerance` | `0.3` | Points a metric may read below the baseline or the target before it fails. V8's branch counts differ slightly between platforms. |
| `push` | `false` | Ratchet mode. `true` commits a rewritten baseline and pushes it to the default branch. |
| `commit-message` | `chore: ratchet coverage baseline` | That commit's message. |
| `default-branch` | from the event | Empty, as on a schedule, asks GitHub. |
| `github-token` | the job's token | Read only with `floor-from-default-branch`. |

Outputs: `changed`, `true` when ratchet mode rewrote the baseline, and
`pushed`, `true` when `push` pushed it. Secrets: none. Permissions: `contents:
read` for check mode; `contents: write` for `push`, with a checkout that kept
its credentials (the default). The step summary gets a table of every
project checked. Runs on the job's Node, 20 or later.

`push` refuses unless the run is on the default branch and HEAD is the commit
the run was started for, so a run started by hand on another branch cannot
push that branch's commits along with the baseline. A rejected push is
retried, three attempts in all, while the default branch has not moved; once
it has, the run stops quietly and leaves the ratchet to the newer commit's
run.

### Check mode in a pull request's test job

Measure with a cacheable `coverage` target, then name the projects that ran,
so the ones a pull request does not affect are not failed for having no
summary:

```yaml
jobs:
  test:
    runs-on: ubuntu-24.04-arm
    timeout-minutes: 20
    permissions:
      contents: read
    steps:
      # ...checkout and setup-nx, as in the setup-nx section...

      - name: Measure the affected projects' coverage
        env:
          BASE_REF: ${{ github.base_ref }}
        run: npx nx affected -t coverage --base="origin/$BASE_REF" --head=HEAD

      - name: Name the projects measured
        id: measured
        env:
          BASE_REF: ${{ github.base_ref }}
        run: |
          {
            echo 'projects<<END_OF_PROJECTS'
            npx nx show projects --affected --withTarget=coverage --base="origin/$BASE_REF" --head=HEAD
            echo 'END_OF_PROJECTS'
          } >> "$GITHUB_OUTPUT"

      - name: Check coverage against the baseline
        uses: monkilabs/.github/actions/coverage-ratchet@<sha> # v1.0.0
        with:
          mode: check
          projects: ${{ steps.measured.outputs.projects }}
          policy: coverage-policy.json
          floor-from-default-branch: true
```

### coverage-ratchet.yml

One job, `Ratchet`. It refuses to start on any branch but the default, then
runs your coverage command, which should measure every project without the Nx
cache (`nx run-many -t coverage --skip-nx-cache`): this run is the source of
the committed numbers, and `nx affected` on a shallow checkout of a push can
select nothing and stay green.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `coverage-command` | required | Writes every project's coverage summary. |
| `baseline` | `coverage-baseline.json` | As in the action. |
| `coverage-dir` | `coverage` | As in the action. |
| `policy` | empty | As in the action. |
| `tolerance` | `0.3` | As in the action. |
| `commit-message` | `chore: ratchet coverage baseline` | As in the action. |
| `runner` | `ubuntu-24.04-arm` | Runner label. |
| `timeout-minutes` | `20` | The job's time limit. |
| `node-version` | empty | A Node version spec, such as `24`. Wins over `node-version-file`. |
| `node-version-file` | `.nvmrc` | The file that names the Node version. |
| `dependency-cache` | `npm` | `npm` or `node-modules`, as in `setup-nx`. |
| `cache-key-prefix` | `coverage-ratchet` | The Nx cache key's prefix. Empty: no Nx cache. |
| `env` | empty | Extra environment for the coverage command, one `NAME=value` per line. Not for secrets. |

Outputs: `changed` and `pushed`, as in the action. Secrets: none.
Permissions: the calling job must grant `contents: write`; with less, the run
fails to start. If the default branch is protected, let GitHub Actions bypass
the rule that blocks the push, or the push fails after three attempts and
says so. That bypass belongs to GitHub Actions, not to this workflow: any run
in the repository can use it, and a run uses the workflow file of its own
ref, so a branch that edits a workflow can push past the rule. Grant it only
if everyone who can push a branch may change the default branch without
review.

Concurrency is yours, and needed: one group with `cancel-in-progress: true`,
so two runs never race on the push. A newer merge cancels the older run,
whose numbers would describe a commit the default branch has moved past.
Trigger it on the paths that change coverage, the baseline and the policy
included.

```yaml
name: Coverage ratchet

on:
  push:
    branches: [main]
    paths:
      - 'apps/**'
      - 'packages/**'
      - 'package-lock.json'
      - 'coverage-baseline.json'
      - 'coverage-policy.json'
  workflow_dispatch:

concurrency:
  group: coverage-ratchet
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  ratchet:
    permissions:
      contents: write
    uses: monkilabs/.github/.github/workflows/coverage-ratchet.yml@<sha> # v1.0.0
    with:
      coverage-command: npx nx run-many -t coverage --skip-nx-cache
      policy: coverage-policy.json
      node-version: '24'
      env: |
        NODE_OPTIONS=--max-old-space-size=4096
```

## spec-check

`actions/spec-check`. Checks that each unit's `SPEC.md` and its acceptance
tests say the same thing. A unit is a folder with a `SPEC.md` and an
`acceptance/` folder beside it. The action reads text, not code, so the tests
can be in any language and nothing is installed. A repository with no
`SPEC.md` passes, so it can be on from the first day.

A spec starts with front matter, and gives each requirement an ID:

```markdown
---
id: auth.password-reset
risk: critical            # critical, standard or low
owner: identity
depends_on: [auth.session]
---

## Requirements

- PWR-1  When someone asks for a reset, the reply is the same whether or not the account exists.

## Always true

- PWR-A1  A code works at most once.
```

A test names what it proves: `it('PWR-1 answers the same …')`. The action
fails, with an annotation on the line:

- front matter that is missing, or has no `id`, no `owner`, or another `risk`;
- two units with one `id`, or a `depends_on` that names no unit;
- a line under *Requirements* or *Always true* without an ID, or an ID used
  twice in the repository;
- a critical or standard unit with no requirement;
- a requirement no acceptance test names;
- an acceptance test that names no requirement, or one its spec lacks;
- a line with `OPEN:`, a question still waiting for an answer;
- a `unit.json` that is not JSON, or has another unit's `id`.

Under every other heading, such as *Limits*, *Stored data* or *Signals*, a list
item that starts with an ID is a requirement like the others. A unit whose
requirements stand in a spec that several apps share names it in its front
matter (`shared: specs/rate-limit@1.2.0`). It needs none of its own, and its
tests are not held against one.

An ID in a comment line, or on the line of a skipped test, does not count. The
action cannot tell whether a test proves its requirement: that is for a
reviewer, and for mutation testing. A test inside a skipped block is not
noticed.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `path` | `.` | The directory to search for `SPEC.md` files. |
| `ignore` | empty | Directories to leave out, separated by spaces or lines. Hidden directories, `node_modules` and build output always are. |
| `mode` | `error` | `report` turns every problem into a warning, for a repository that is still writing its specs. |

Outputs: none. Secrets: none. Permissions: `contents: read`. The action needs a
checkout and Node 22.18 or later.

```yaml
      - name: Check specs against their tests
        uses: monkilabs/.github/actions/spec-check@<sha> # v1.3.0
```

To run it on your machine, from the repository root:

```sh
node <a clone of monkilabs/.github>/actions/spec-check/check.ts
```

## unit-record

`actions/unit-record`. Keeps the record of who built each unit. A unit is a
folder with a `SPEC.md`; its `unit.json` says which spec the code was built
from, by which model and tool and when, and who wrote the acceptance tests.
That record decides which unit is rebuilt next, so a blank one does harm: it
looks like a record.

The action has three modes. `record` fills the records in after a merge, and
[`unit-record.yml`](#unit-recordyml) runs it. `check` is for pull requests.
`report` is `check` with warnings instead of failures.

**Who wrote a commit** is what the commit says of itself, in its trailers:

```
feat: refuse a code after 15 minutes

AI-Model: vendor-a/model-5
AI-Tool: coding-agent@3.2
AI-Session: 7d1f0c
```

- `AI-Model` names the model. Without it, a `Co-Authored-By` line with one of
  the `ai-addresses` does, and then the commit's author, if the address is one
  of them. Otherwise a person wrote it.
- `AI-Session` is any text that is the same in all of a session's commits and
  in no other session's.

**These are claims by the writer, not proof.** Nothing stops a commit from
naming the wrong model or no session. The action finds slips, not lies.

A squash merge can drop trailers. So the action asks GitHub which pull request
brought a commit, and reads that pull request's own commits and their files.
The merge commit counts only when no pull request brought it.

### Record mode

For every unit whose files changed since its record was written:

| Field | Written |
| --- | --- |
| `spec` | The sha256 of `SPEC.md`, whenever it differs |
| `built.model`, `built.tool`, `built.date` | When the unit's code changed: everything in the folder but `SPEC.md`, `contract.*`, `unit.json`, `acceptance/`, `migrations/` and `content/` |
| `acceptance_tests_by` | When `acceptance/` changed |

Other fields, such as the scores, stay as they are. Several writers are all
named, separated by commas. A tool nobody named is `unknown`. A unit that only
moved to another folder keeps its record.

A blank record of an older unit is filled from history. Where a commit from
before this push names no model, the record says `unknown`, not `person`:
nobody had asked for a name then.

The mode compares each record with the default branch's history, so it also
catches up on a merge whose own run was cancelled or failed. Running it twice
changes nothing. With `push`, the records go to the default branch as one
commit. If the branch moved meanwhile, the records are read again on the new
tip.

### Check mode

On a pull request, it fails on:

- **A blank record** of a unit that was there before: the job in record mode
  did not run. What the pull request itself adds may be blank.
- **One session writing both** the code and the acceptance tests of a unit: one
  commit that touches both, or commits with the same `AI-Session`. The empty test file that a unit generator leaves does not
  count; anything else in `acceptance/` does.
- **An exception for rule 8** in `manifest.yaml` that has expired or lacks its
  `rule`, `owner`, `reason` or `until`. A complete one allows the point above
  through its last day, for every unit or only for those in its `units` list. An
  entry with a `gate` instead of a rule names a check that the project lacks,
  and is left alone.

When both changed and a commit names no session, the action **cannot tell**. It
says so in a warning, counts the unit in the `undecided` output, and neither
passes nor fails it. Failing would stop every pull request until each tool
writes the trailer, and somebody who writes tests by hand has no session to
name. To be stricter, fail a later step when `undecided` is not `0`.

It does not see a session that writes the code in one pull request and the tests
in the next. The unit's risk and the exceptions are read from the pull request's
own files, so a lower risk or a new exception is for its reviewer to judge.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `mode` | required | `record`, `check` or `report`. |
| `path` | `.` | The directory to search for units. |
| `ignore` | empty | Directories to leave out, as in [`spec-check`](#spec-check). |
| `ai-addresses` | `noreply@anthropic.com` | Email addresses that belong to AI tools, separated by spaces or lines. |
| `manifest` | `manifest.yaml` | check, report: the file with the `exceptions`. It may be missing. |
| `pull-request` | from the event | check, report: the pull request's number. |
| `before` | from the event | record: the default branch's commit before the push. |
| `push` | `false` | record: `true` commits the records and pushes them to the default branch. |
| `commit-message` | `chore: record who built the changed units` | record: that commit's message. |
| `default-branch` | from the event | Empty, as on a schedule, asks origin. |
| `github-token` | the job's token | Reads commits and pull requests. |

Outputs: `changed` and `pushed` in record mode, `problems` and `undecided`, both
counts, in the others. Secrets: none. Permissions: `contents: read` and
`pull-requests: read`; `contents: write` for `push`. Needs Node 22.18 or later, and
in record mode a checkout with `fetch-depth: 0`.

```yaml
      - name: Check the unit records
        uses: monkilabs/.github/actions/unit-record@<sha> # v1.4.0
        with:
          mode: report   # check, once two weeks of warnings look right
```

### unit-record.yml

One job, `Record`: checks out the default branch with its history, runs record
mode, and pushes. Call it before the first unit exists, or its record stays
blank.

Inputs: `path`, `ignore`, `ai-addresses` and `commit-message`, as in the action;
`node-version` (`24`), `runner` (`ubuntu-slim`) and `timeout-minutes` (`10`).
Outputs: `changed` and `pushed`. Secrets: none. Permissions: the calling job
must grant `contents: write` and `pull-requests: read`; with less, the run fails
to start. A protected default branch must let GitHub Actions bypass the rule
that blocks the push; [`coverage-ratchet.yml`](#coverage-ratchetyml) says what
that opens.

```yaml
name: Unit records

on:
  push:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: unit-records
  cancel-in-progress: false

permissions:
  contents: read

jobs:
  record:
    permissions:
      contents: write
      pull-requests: read
    uses: monkilabs/.github/.github/workflows/unit-record.yml@<sha> # v1.4.0
```

**With `coverage-ratchet.yml` in the same repository**, run this job after it: put
both in one workflow, and give this one `needs: ratchet` and
`if: ${{ !cancelled() }}`. The ratchet stops when the default branch moves while
it measures, because it expects a run for the newer commit. A push by a job
starts no run, so records pushed in that time would leave the baseline where it
was.

## Tests

`.github/workflows/test-actions.yml` runs on every pull request: the tests in
`tests/`, which run the actions' real steps with fake `ssh`, `curl`, `npx`,
`docker`, `cosign` and `sleep`, the type check of the scripts and the tests, and
the pin check over `actions/`. To run them locally you need Node 22.18 or later,
and `yq` or Python with PyYAML:

```sh
npm ci          # once: TypeScript and Node's types, for the type check only
npm run check   # the types, then the tests
```

Node leaves the types out and runs the rest, so a script may hold only types that
can be left out (no `enum`), names the files it imports with their `.ts`, and
imports nothing but Node's standard library. The type check holds it to the first
two.
