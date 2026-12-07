# AGENTS.md

Operating conventions for contributors and AI agents working in this repo
(`pioneers-ai`: Experiment 003 for AI Plays Board Games, a Catan-compatible
hex trading game with a headless TypeScript rules engine and, in later
phases, LLM-agent players).

## Repo conventions

- **Branches:** feature branches off `main` (`<area>-<thing>`, e.g.
  `phase1-engine`); docs-only branches may use `docs/<thing>`. The
  maintainer merges PRs. The repo does not exist yet: Ian creates
  `hayneian000/pioneers-ai`, like he did for the site and Werewolf
  repos. Do not push without review: finish the work, verify it,
  and report back first. The local tree has no `.git` directory.
- **Workflow changes need maintainer review.** Changes under `.github/`
  affect CI for everyone; call them out in the PR description.
- **`src/engine/` is the stable core.** Agent and UI work in later phases
  lives elsewhere and must not redesign the engine. If your work seems to
  need an engine change, the abstraction leaked - fix the abstraction,
  not the caller.
- **`docs/` is the system of record.** Keep plan docs current in the same
  branch as the code they describe.
- **Tests:** `tsc` clean and the full suite green before any PR.
  Mock-first for provider and LLM tests; live-key testing is a
  documented gate, never a blocker.
- **Batch your writes.** Stage everything locally, test it, then push in
  as few commits as possible. Never dribble one-file commits across a
  long session.
- **Commit messages:** short, imperative, one logical change per commit.
- **No em dashes.** Use plain hyphens in docs and code comments.

## Documentation

Start in `docs/`: the spec is `docs/00-spec.md`, Phase 1 decisions are
in `docs/phase1-notes.md`. The README is the index.

## Public repo

This repo is PUBLIC. Follow the same standards as axis-allies-ai.

- No secrets or personal details anywhere pushed: no API keys, key
  IDs, tokens, credentials, emails, or personal info, in code, docs,
  tests, game records, logs, or diagnostics. Check every file before
  each push.
- Scrub provider errors at the source: an OpenRouter 402 error URL
  once embedded an API key ID in an Axis and Allies game record.
  Redact any key ID, token, URL query, or raw provider error text
  from records and aggregator output before it is saved or pushed.
  Never push a record containing one, even in a test fixture.
- No invented moments: moments, leaderboard stats, and claims come
  only from the actual game record.
- Trademark: Pioneers is the name. No Catan art, logo, or branding
  in the repo, except descriptive "Catan-compatible" wording in the
  README.
- No em dashes anywhere, plain hyphens only.
