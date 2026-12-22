# Contributing

Thanks for helping. Before you start:

- Read [`AGENTS.md`](AGENTS.md): it describes the layout, the commands and the rules every change
  follows, for people and coding agents alike.
- For anything larger than a fix, open an issue first so the approach can be agreed.
- Keep each pull request to one purpose. If it changes what new repositories get, update the
  snapshot (`packages/nx/fixtures/preset-output.txt`) in the same pull request; if it changes a
  file that existing repositories own, add a migration for `pnpm launchway update`.
- Run `pnpm check` before you open the pull request, and `pnpm e2e` if you changed `packages/` or
  `dev/`. CI runs both.
- Never put a real AWS account ID, email address or other value of a real deployment in code,
  tests or docs: use placeholders such as `123456789012` and `example.com` addresses.
- Do not skip the pre-commit hook (`--no-verify`).

Security problems are reported privately: see [`SECURITY.md`](SECURITY.md).

By contributing you agree that your contribution is licensed under the [MIT license](LICENSE).
