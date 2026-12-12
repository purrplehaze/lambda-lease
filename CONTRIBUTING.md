# Contributing

Issues and pull requests are welcome. For anything larger than a fix, please open an issue first so the approach can be
agreed before you spend time on it.

## Setup

```sh
pnpm install
pnpm test
pnpm db:start && pnpm test:integration
```

## Before opening a pull request

- `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm test:integration` pass.
- New behaviour has a test. Changes to the DynamoDB conditions need an integration test.
- Commits follow [Conventional Commits](https://www.conventionalcommits.org): `feat:`, `fix:`, `docs:`, `test:`,
  `refactor:`, `build:`, `ci:`, `chore:`. Keep each commit to one logical change.
- User-visible changes are described in the README, and design changes in `docs/design.md`.
