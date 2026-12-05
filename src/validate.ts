#!/usr/bin/env bun
// Validate a repo's generated rules against its labeled examples before trusting them.
//   bun ~/Repos/jev-lint/src/validate.ts [path/to/.jev-lint] [--json]
//
// .jev-lint/cases.jsonl lines: {"id","file_path","code","labels":["rule-id",...]}
// Labels must be complete: every rule in that language that the code violates.
// Exit code 1 when any rule fails the bar, so it can gate CI or an agent loop.

import { existsSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { askNouls } from "./jev";
import {
  assignedCallFor,
  buildQuestions,
  type Rule,
  type RuleSet,
  ruleApplies,
  rulePathsMatch,
  ruleSetMatches,
  THRESHOLDS,
  tierFor,
} from "./lint";
import { loadRepoDir } from "./repoRules";

const BAR = { minPositives: 3, minNegatives: 2, precisionAtHigh: 0.9, recallAtMedium: 0.8, precisionAtMedium: 0.75 };

type Case = { id: string; file_path: string; code: string; labels: string[] };
type Counts = {
  pos: number;
  neg: number;
  gatedMisses: number;
  pathMisses: number;
  tpHigh: number;
  fpHigh: number;
  tpMed: number;
  fpMed: number;
  fnMed: number;
};

const { values: args, positionals } = parseArgs({ allowPositionals: true, options: { json: { type: "boolean", default: false } } });
const dir = resolve(positionals[0] ?? ".jev-lint");
const casesFile = join(dir, "cases.jsonl");
if (!existsSync(dir)) throw new Error(`no ${dir}`);

// Grade with the cutoffs the hook uses: a rule's own `thresholds`, overridden by the repo's
// config.json (merged as in ruleSetFor), falling back to THRESHOLDS (JEV_LINT_HIGH / JEV_LINT_MEDIUM).
const repo = loadRepoDir(dir);
const ruleSets = repo.ruleSets.map((set) => ({
  ...set,
  rules: set.rules.map((r) => (repo.thresholds?.[r.id] ? { ...r, thresholds: { ...r.thresholds, ...repo.thresholds[r.id] } } : r)),
}));
const cases: Case[] = existsSync(casesFile)
  ? readFileSync(casesFile, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
  : [];

const setFor = (filePath: string): RuleSet | undefined => ruleSets.find((s) => ruleSetMatches(s, filePath));

const counts: Record<string, Counts> = {};
const rulesById: Record<string, Rule> = {};
for (const set of ruleSets)
  for (const r of set.rules) {
    counts[r.id] = { pos: 0, neg: 0, gatedMisses: 0, pathMisses: 0, tpHigh: 0, fpHigh: 0, tpMed: 0, fpMed: 0, fnMed: 0 };
    rulesById[r.id] = r;
  }

let cleanCases = 0;
let cleanFlagged = 0;
// The judge model that answered; a rule's model-specific medium cutoff applies only to it.
let model: string | undefined;
const queue = [...cases];
const worker = async () => {
  for (let c = queue.shift(); c; c = queue.shift()) {
    const set = setFor(c.file_path);
    if (!set) continue;
    const state = { language: set.language, file_path: c.file_path, added_code: c.code };
    const response = await askNouls(state, buildQuestions(set, assignedCallFor(set, c.code)), { timeoutMs: 30_000, retries: 3 });
    const { answers } = response;
    model ??= response.model;
    let flagged = false;
    for (const r of set.rules) {
      const p = answers[r.id]?.noul ?? 0;
      const actual = c.labels.includes(r.id);
      const k = counts[r.id];
      // Cases' file_path is repo-relative. Out-of-scope files are never asked: a labeled
      // positive there is a miss the rule's `paths` caused; a negative there proves nothing.
      if (!rulePathsMatch(r, c.file_path)) {
        if (actual) {
          k.pos++;
          k.fnMed++;
          k.pathMisses++;
        }
        continue;
      }
      if (actual) k.pos++;
      else k.neg++;
      // The hook never asks a rule whose `when` gate doesn't match, so a gated-out positive is a miss.
      if (actual && !ruleApplies(r, c.code)) k.gatedMisses++;
      // The hook's own tiering: "high" is the fix tier; any tier means the finding is shown.
      const tier = tierFor(p, THRESHOLDS, r.thresholds, response.model);
      if (tier === "high") actual ? k.tpHigh++ : k.fpHigh++;
      if (tier) actual ? k.tpMed++ : k.fpMed++;
      if (!tier && actual) k.fnMed++;
      flagged ||= tier !== undefined;
    }
    if (!c.labels.some((l) => set.rules.some((r) => r.id === l))) {
      cleanCases++;
      if (flagged) cleanFlagged++;
    }
  }
};
await Promise.all(Array.from({ length: 6 }, worker));

const ratio = (a: number, b: number) => (b ? a / b : null);
// A rule's effective cutoffs, as tierFor resolves them. `medium: null` means the rule has no
// double-check tier, so its "shown" metrics are measured at the high cutoff.
const cutoffsFor = (r: Rule): { high: number; medium: number | null } => {
  const high = r.thresholds?.high ?? THRESHOLDS.high;
  const own = r.thresholds?.medium;
  const modelCutoff = (byModel: Record<string, number>) => (model && Object.hasOwn(byModel, model) ? byModel[model] : null);
  const medium = own === null ? null : typeof own === "object" ? modelCutoff(own) : (own ?? THRESHOLDS.medium);
  return { high, medium: medium !== null && medium < high ? medium : null };
};
const report = Object.entries(counts).map(([id, k]) => {
  const { high, medium } = cutoffsFor(rulesById[id]);
  const shown = medium ?? high;
  const precisionHigh = ratio(k.tpHigh, k.tpHigh + k.fpHigh);
  const precisionMed = ratio(k.tpMed, k.tpMed + k.fpMed);
  const recallMed = ratio(k.tpMed, k.pos);
  let verdict = "keep";
  const reasons: string[] = [];
  if (k.pos < BAR.minPositives || k.neg < BAR.minNegatives) {
    verdict = "needs-cases";
    reasons.push(`${k.pos} positives / ${k.neg} negatives (need ≥${BAR.minPositives} / ≥${BAR.minNegatives})`);
  } else {
    if (precisionHigh !== null && precisionHigh < BAR.precisionAtHigh)
      reasons.push(`precision at p≥${high} is ${(precisionHigh * 100).toFixed(0)}%`);
    if (precisionMed !== null && precisionMed < BAR.precisionAtMedium)
      reasons.push(`precision at p≥${shown} is ${(precisionMed * 100).toFixed(0)}%`);
    if ((recallMed ?? 0) < BAR.recallAtMedium) reasons.push(`recall at p≥${shown} is ${((recallMed ?? 0) * 100).toFixed(0)}%`);
    if (k.pathMisses) reasons.push(`\`paths\` exclude ${k.pathMisses} positive case(s); widen them or fix the case's file_path`);
    if (k.gatedMisses) reasons.push(`\`when\` gate skips ${k.gatedMisses} positive case(s); widen it`);
    if (reasons.length) verdict = "reword-or-drop";
  }
  return { id, high, medium, ...k, precisionHigh, precisionMed, recallMed, verdict, reasons };
});

const summary = { dir, cases: cases.length, cleanCases, cleanFalseAlarmRate: ratio(cleanFlagged, cleanCases), rules: report };
if (args.json) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  const pct = (x: number | null) => (x === null ? "  —" : `${(x * 100).toFixed(0)}%`.padStart(4));
  console.log(`${cases.length} cases, ${cleanCases} clean; clean edits flagged: ${pct(summary.cleanFalseAlarmRate)}`);
  // Cutoffs differ per rule, so each row names its own as high/medium ("—" = no double-check tier).
  const cut = (x: number | null) => (x === null ? "—" : String(x).replace(/^0\./, "."));
  console.log("rule                                     pos neg  cutoffs  P@hi P@med R@med  verdict");
  for (const r of report) {
    console.log(
      `${r.id.padEnd(40)} ${String(r.pos).padStart(3)} ${String(r.neg).padStart(3)}  ${`${cut(r.high)}/${cut(r.medium)}`.padEnd(7)}  ${pct(r.precisionHigh)}  ${pct(r.precisionMed)}  ${pct(r.recallMed)}  ${r.verdict}${r.reasons.length ? ` (${r.reasons.join("; ")})` : ""}`,
    );
  }
}
process.exit(report.some((r) => r.verdict !== "keep") ? 1 : 0);
