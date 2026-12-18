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
| [`docker-check.yml`](#docker-checkyml) | reusable workflow | Builds a Dockerfile on a pull request, pushing nothing |
| [`build-web-image`](#build-web-image) | composite action | Builds a web image natively, pushes it to GHCR by digest and signs the digest with keyless cosign |
| [`deploy-convex`](#deploy-convex) | composite action | Pushes Convex functions with a timeout and gateway-error retries, after an optional plane check |
| [`deploy-dokku`](#deploy-dokku) | composite action | Verifies an image's signature and deploys it to a Dokku app by digest over SSH |
| [`smoke-check`](#smoke-check) | composite action | Probes a deployed web app and its Convex backend, and fails naming every problem |
| `notify-webhook` | composite action | Posts a message to a webhook; see the header of `actions/notify-webhook/action.yml` |
| `secret-scan.yml` | reusable workflow | Scans commits for secrets; see the header of `.github/workflows/secret-scan.yml` |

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

Runs on Linux and macOS runners, x64 and ARM, with Node 22 or later. Nothing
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

## Tests

`.github/workflows/test-actions.yml` runs on every pull request: the tests in
`tests/`, which run the actions' real steps with fake `ssh`, `curl`, `npx`,
`docker`, `cosign` and `sleep`, and the pin check over `actions/`. To run the
tests locally you need Node 22 or later, and `yq` or Python with PyYAML:

```sh
node --test tests/*.test.mjs
```
