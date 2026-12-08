# jev-lint — agent instructions

A PostToolUse hook that sends the code an agent just added to TypeSafe Jev (one call,
one Noul per rule) and feeds findings back in two tiers, plus the harness that
evaluates it. Results live in an experiment notebook (source: `report/`).

Skills in `.agents/skills/` (also symlinked under `.claude/skills/`) carry the
method, not this file: `jev-lint-eval` for evaluation work, `jev-lint-rules` for
generating `.jev-lint/` rules, `jev-lint-learn` for feeding the findings log back
into instructions, `jev-lint-setup` for installing the hook, `jev-lint-write-rule`
for writing or rewording a single rule. Read the relevant skill before doing that
kind of work; don't guess the method from this file.

## Layout (essentials)

- `src/hook.ts` — hook entry. Must fail open: never throw, never block, always exit 0.
- `src/lint.ts` — rule packs, per-rule tiers (defaults 0.8 fix / 0.5 double-check; a
  rule's own `thresholds` override them — see `tierFor`), feedback text.
- `src/validate.ts` — validates repo rules against labeled cases, grading each rule
  at its own thresholds. `src/repoRules.ts` loads `.jev-lint/` packs and `config.json`.
- `rules/<lang>[.<pack>].json` — built-in packs. `.jev-lint/` — this repo's own
  dogfooded pack (run `bun src/validate.ts .jev-lint` after changing it).
- `eval/` — offline eval harness and labeled cases; `eval/results/` — committed
  results (append-only, see below). Everything else: read the file, don't ask.

## Commands

```sh
bun install
bun test && bun x tsc --noEmit && bun x biome check .   # required before committing
bun eval/run.ts --runs 3                               # offline eval (cached)
```

## Rules for changes

- **Hook safety:** keep the hook fail-open and fast (default timeout 8 s). Never print anything except the final JSON on stdout.
- **Rule wording:** rules must be judgeable from the added code alone. Every rule needs
  labeled positives and hard negatives in both the dev and holdout sets, wording tuned
  on dev only, and reported holdout numbers.
- **Evidence is append-only:** snapshot `eval/results/` files into
  `eval/results/snapshots/` with a dated name before regenerating them; label replaced
  numbers "superseded" in the notebook instead of removing them.
- **LLM judging** (baseline judge, grader, reviewer, mapper) uses `gpt-6-luna` at
  `reasoning_effort: low` unless the user says otherwise.
- **Thresholds:** don't retune them on holdout data. Show alternatives with the sweep instead.
- **Secrets:** never commit `.env` or print keys. Test fixtures with fake secrets live only in `eval/cases/`.
- **Package manager:** use bun. JSON and TS are formatted by biome.
- **If this file and the code disagree, the code wins** — fix this file, don't argue from it.
