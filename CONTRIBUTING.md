# Contributing to oss-scout

Thanks for considering a contribution! This document covers the basics.

## Finding something to work on

- [`good first issue`](https://github.com/costajohnt/oss-scout/labels/good%20first%20issue): small, with the
  file, the cause and the expected result written down.
- [`help wanted`](https://github.com/costajohnt/oss-scout/labels/help%20wanted): larger, or needs some digging.

Comment on the issue before you start, so two people don't do the same work. If part of it is unclear, ask
there. For something larger that has no issue yet, open one first.

## What to expect

- I aim to reply to every issue and pull request within two days. If you've waited a week, comment on it. A
  reminder is welcome.
- A review says what has to change before merging. I may fix small leftovers myself afterwards.
- If I can't take a change, I'll tell you why.
- AI tools are fine, and I use them too. Read and run the change yourself first, and say what you tested.
- Release notes credit the people whose changes are in them.

## Prerequisites

- Node.js 22.13+ (the published package also runs on 20; the linter needs a newer version)
- pnpm 10+ (`corepack enable`, or `npm install -g pnpm@10.27.0`)
- GitHub CLI (`gh auth login`)

## Setup

Fork the repository, then:

```bash
git clone https://github.com/YOUR_USERNAME/oss-scout.git
cd oss-scout
pnpm install
pnpm run build    # the MCP server's tests and the type check need it
pnpm test
```

## Development

```bash
pnpm start search 5             # Run CLI via tsx (dev mode)
pnpm start search 5 --json      # Test JSON output
pnpm run typecheck               # Type check
pnpm run lint                    # ESLint
pnpm run format                  # Prettier
pnpm test                        # Run all tests
pnpm run bundle                  # Build CLI bundle
```

## Branch Workflow

```bash
git checkout main && git pull
git checkout -b feature/your-description   # or fix/, chore/
# make changes
pnpm test && pnpm run lint && pnpm run format:check && pnpm run typecheck
git commit -m "feat: description"          # conventional commits
git push -u origin feature/your-description
gh pr create
```

The title of the pull request has to be a conventional commit too, such as `fix(search): keep partial results`.
CI checks it, and the release notes are built from it. On your first pull request CI waits until a maintainer
approves the run.

## Commit Messages

Use [conventional commits](https://www.conventionalcommits.org/):

- `feat:` — new feature (minor version bump)
- `fix:` — bug fix (patch version bump)
- `chore:` — maintenance (no version bump)
- `refactor:` — code improvement (no version bump)
- `test:` — test additions (no version bump)
- `docs:` — documentation (no version bump)

## Architecture

The codebase is a pnpm monorepo with two packages:

- `packages/core` — CLI + library (`@oss-scout/core`)
- `packages/mcp-server` — MCP server (`@oss-scout/mcp`)

Key design principles:

- **No singletons** in the public API — constructor injection
- **Zod schemas** as single source of truth for persisted types
- **`--json`** output on every CLI command
- **Error strategy**: auth/rate-limit errors propagate, cache errors degrade gracefully

See `CLAUDE.md` for the full architecture guide.

## Testing

Tests use [Vitest](https://vitest.dev/). Co-located with source files (`*.test.ts`).

```bash
pnpm test                                    # all tests
pnpm --filter @oss-scout/core exec vitest run src/core/utils.test.ts   # one file
pnpm --filter @oss-scout/core exec vitest src/core/utils.test.ts       # watch mode
```

## Versioning

Automated via [release-please](https://github.com/googleapis/release-please). Do not manually bump versions or edit CHANGELOG.md.

## Code of Conduct

Be respectful and collaborative. We're all here to make open source better.
