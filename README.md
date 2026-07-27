# lockfile-bot

Keeps opted-in PRs continuously mergeable by auto-resolving `package.json` /
`pnpm-lock.yaml` conflicts with `main`. All logic lives here as a
[reusable workflow](.github/workflows/resolve.yml); target repos commit only a
small caller stub.

## How it works

- A PR opts in by carrying the **`enable-lockfile-bot` label** (a standing
  subscription — it stays on the PR until it merges or the bot hits something
  it can't resolve).
- Every push to the target repo's `main` that touches `package.json` /
  `pnpm-lock.yaml` sweeps all labeled PRs. Adding the label also triggers an
  immediate run for that PR.
- For each conflicting PR the bot merges `main` into the branch, resolves
  `package.json` with a [3-way semantic merge](.github/scripts/merge-package-json.mjs)
  (higher semver range wins for dependencies; anything ambiguous goes to a
  human), regenerates the lockfile with `pnpm install --lockfile-only`, pushes,
  and posts a status comment.
- If it can't resolve safely, it comments why, removes the label (so a broken
  PR doesn't retry on every push), and the author re-adds the label after
  fixing to re-subscribe.
- All commits, pushes, and comments are attributed to the GitHub App's bot
  identity, and app-token pushes re-trigger the PR's own CI.

## Repo layout

| Path | Purpose |
|---|---|
| `.github/workflows/resolve.yml` | The reusable workflow (all resolver logic) |
| `.github/scripts/merge-package-json.mjs` | 3-way semantic merge for `package.json` |
| `.github/scripts/merge-package-json.test.mjs` | Test suite (`npm test`, zero dependencies) |
| `.github/workflows/ci.yml` | Runs the tests on push/PR to this repo |
| `examples/auto-resolve-lockfile.yml` | The caller stub target repos copy |

## One-time setup (this repo)

1. Create/keep the GitHub App with **Contents: Read & write**,
   **Pull requests: Read & write**, and **Commit statuses: Read & write**
   (statuses power the pending/success wheel in the PR merge box; the bot
   still works without them). When adding a permission to an existing app,
   each installation must accept the update (app settings → Install App →
   the gear next to the account → approve the pending permission request).
2. Install the app on **this repo too** (the reusable workflow fetches the
   merge script from here using the app's token — or make this repo public).

## Onboarding a target repo

1. **Install the GitHub App** on the repo.
2. **Add Actions secrets**: `LOCKFILE_BOT_APP_ID` and
   `LOCKFILE_BOT_APP_PRIVATE_KEY` (the app's PEM). The names are
   app-specific on purpose — generic names like `APP_ID` collide when a
   repo integrates more than one app.
3. **Create the `enable-lockfile-bot` label.**
4. **Copy [`examples/auto-resolve-lockfile.yml`](examples/auto-resolve-lockfile.yml)**
   to `.github/workflows/auto-resolve-lockfile.yml` on the repo's default
   branch. Set `OWNER` in the `uses:` line, and match `node_version` /
   `pnpm_version` to what that repo's CI uses.

That's it — PR authors add the label to subscribe.

## Inputs (workflow_call)

| Input | Default | Notes |
|---|---|---|
| `pr_number` | `""` | Process only this PR (empty = all labeled PRs) |
| `dry_run` | `false` | Resolve but don't push or comment |
| `opt_in_label` | `enable-lockfile-bot` | Must match the label in the caller's `if:` guard |
| `allowed_authors` | `""` | Comma-separated pilot allowlist; empty = every author |
| `resolver_repo` | `<owner>/lockfile-bot` | Where to fetch the merge script from |
| `resolver_ref` | `main` | Pin to the same ref as the caller's `uses:` line |
| `node_version` / `pnpm_version` | `24.12.0` / `10.15.1` | Match the target repo's CI |

**Secrets:** `app_id`, `app_private_key` (required); `jfrog_reader_token`,
`jfrog_username` (only for repos resolving packages through the private JFrog
registry).

## Versioning

Callers reference this workflow by ref (`@main`, `@v1`, or `@<sha>`). Once
stable, tag releases (`git tag v1 && git push --tags`) and have callers pin
`@v1` — also pass `resolver_ref: v1` so the merge script version matches the
workflow version. Moving fast? `@main` everywhere is fine during rollout.

## Security notes

- **Never remove the fork guard** in the caller stub. `pull_request_target`
  exposes secrets to labeled runs; the guard (plus the in-script
  `isCrossRepository` check) keeps untrusted fork code away from the
  push-capable app token. Fork PRs are simply not supported.
- Adding the label requires triage access on the target repo, so "anyone can
  subscribe a PR" means "any collaborator", not the public.
- The resolve step runs `pnpm install --lockfile-only` against PR-branch code.
  No lifecycle scripts execute, but pnpm reads the branch's `.npmrc` — this is
  inside the collaborator trust boundary only because forks are excluded.

## Development

```sh
npm test   # 34 scenario tests for the semantic merge, no dependencies
```
