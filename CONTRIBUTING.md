# Contributing to Rig

Thanks for helping. Rig is free, MIT-licensed and local-first, and contributions keep it that way.
By contributing you agree that your work is released under the [MIT License](LICENSE).

Please read [AGENTS.md](AGENTS.md) before you start, whether you write the code yourself or with an
AI agent. Its two most important rules:

- **Nothing that costs money.** No paid services, paid APIs, paid model calls or paid
  dependencies. New dependencies must be MIT-compatible open source.
- **Don't touch anything outside Rig.** Your change, and the agent helping you, must not stop,
  change or reconfigure other apps, services or global settings, or use your real `~/.rigcode`
  data for testing.

## Found a bug or have an idea?

[Open an issue](../../issues/new/choose). For bugs, include what happened, the steps to reproduce,
your OS, Rig version and Node version. The output of `bun run doctor` helps a lot.

Found a security problem? Don't open a public issue: see [SECURITY.md](SECURITY.md).

## Sending a change

1. For anything bigger than a small fix, open an issue first so we can agree on the approach.
   Adding any hosted service (even a free one) always needs an issue first.
2. Fork the repo and create a branch.
3. Set up: `nvm use && bun install && bun dev`.
4. Make your change and add tests for it. Tests use the fake agent and local fakes, never real
   accounts or tokens.
5. Run the checks:

   ```sh
   bun run check
   ```

   (lint, typecheck and tests, the same as CI). To run it before every push:
   `git config core.hooksPath .githooks`.

6. Open a pull request against `main` and fill in the template.

## Branches and releases

`main` is always releasable, and nobody pushes to it directly, the maintainer included. Every
change, however small, goes through a pull request:

- Branch from `main` and name it by kind: `feat/…` for features, `fix/…` for bug fixes,
  `docs/…`, `chore/…` (tooling, dependencies, CI) or `release/x.y.z`.
- CI (lint, typecheck, tests, web build) must pass on the pull request, and the branch must be up
  to date with `main`. The maintainer merges with a squash merge, so `main` has one commit per
  change, and the branch is deleted.
- A release is its own pull request, `release/x.y.z`: it bumps the versions (see
  [docs/releases](docs/releases)) and adds the release notes. Once it's merged, the merge commit
  on `main` gets the tag (`git tag vx.y.z && git push origin vx.y.z`). The release workflow
  refuses a tag that isn't on `main` or whose commit didn't pass CI.
- Version tags can only be created by the maintainer.

## Using AI agents

AI-assisted contributions are welcome. You are responsible for every line you submit:

- Read the whole diff yourself and make sure you understand it.
- Run the checks above and say in the pull request which agent helped.
- Make sure the agent followed [AGENTS.md](AGENTS.md): it didn't add paid services, touch other
  apps or your real Rig data, or commit secrets.

## Code of conduct

Everyone taking part in Rig follows the [Code of Conduct](CODE_OF_CONDUCT.md).
