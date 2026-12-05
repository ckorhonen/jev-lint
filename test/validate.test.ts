import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Mock /v1/systemone: every rule asked gets the probability written in the case's code ("p=0.85"),
// so which tier a case lands in depends only on each rule's cutoffs.
const mock = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as { state: { added_code: string }; questions: Record<string, unknown> };
    const noul = Number(/p=([\d.]+)/.exec(body.state.added_code)?.[1] ?? 0);
    const answers = Object.fromEntries(Object.keys(body.questions).map((id) => [id, { type: "noul", noul }]));
    return Response.json({ model: "mock", answers, usage: { input_tokens: 1, output_tokens: 0 } });
  },
});
afterAll(() => mock.stop(true));

const rule = (id: string, thresholds?: object) => ({
  id,
  question: "q?",
  true: "yes",
  false: "no",
  fix: "fix",
  ...(thresholds && { thresholds }),
});
const ALL = ["x-custom", "x-no-medium", "x-default", "x-config"];

function repoDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-validate-"));
  writeFileSync(
    join(dir, "ts.rules.json"),
    JSON.stringify({
      language: "typescript",
      extensions: [".ts"],
      rules: [
        rule("x-custom", { high: 0.9, medium: 0.7 }),
        rule("x-no-medium", { high: 0.9, medium: null }),
        rule("x-default"),
        rule("x-config", { high: 0.9, medium: 0.7 }),
      ],
    }),
  );
  // The repo override wins over the rule's own cutoffs, as in the hook.
  writeFileSync(join(dir, "config.json"), JSON.stringify({ thresholds: { "x-config": { high: 0.55, medium: null } } }));
  const cases = [
    { id: "a", p: 0.95, labels: ALL },
    { id: "b", p: 0.85, labels: ALL },
    { id: "c", p: 0.75, labels: ALL },
    { id: "d", p: 0.6, labels: [] },
    { id: "e", p: 0.3, labels: [] },
  ];
  writeFileSync(
    join(dir, "cases.jsonl"),
    cases.map((c) => JSON.stringify({ id: c.id, file_path: `src/${c.id}.ts`, code: `// p=${c.p}`, labels: c.labels })).join("\n"),
  );
  return dir;
}

async function validate(dir: string, flags: string[] = [], env: Record<string, string> = {}): Promise<string> {
  const child = Bun.spawn(["bun", join(import.meta.dir, "../src/validate.ts"), dir, ...flags], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TYPESAFE_BASE_URL: `http://127.0.0.1:${mock.port}`, ...env },
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (!stdout) throw new Error(`validate printed nothing:\n${stderr}`);
  return stdout;
}

type Row = {
  id: string;
  high: number;
  medium: number | null;
  tpHigh: number;
  fpHigh: number;
  tpMed: number;
  fpMed: number;
  fnMed: number;
};
const rows = (json: string) => Object.fromEntries((JSON.parse(json) as { rules: Row[] }).rules.map((r) => [r.id, r]));

describe("validate", () => {
  test("grades each rule at its own cutoffs, not 0.8 / 0.5", async () => {
    const dir = repoDir();
    try {
      const summary = JSON.parse(await validate(dir, ["--json"])) as { cleanCases: number; cleanFalseAlarmRate: number };
      const r = rows(JSON.stringify(summary));

      // high 0.9 / medium 0.7: 0.85 is no longer a high finding, 0.6 is no longer shown.
      expect(r["x-custom"]).toMatchObject({ high: 0.9, medium: 0.7, tpHigh: 1, fpHigh: 0, tpMed: 3, fpMed: 0, fnMed: 0 });
      // medium: null: only p≥0.9 is shown, so the 0.85 and 0.75 positives are misses.
      expect(r["x-no-medium"]).toMatchObject({ high: 0.9, medium: null, tpHigh: 1, tpMed: 1, fpMed: 0, fnMed: 2 });
      // No thresholds: the global defaults still apply.
      expect(r["x-default"]).toMatchObject({ high: 0.8, medium: 0.5, tpHigh: 2, tpMed: 3, fpMed: 1, fnMed: 0 });
      // config.json override (high 0.55, no medium) replaces the rule's own 0.9 / 0.7.
      expect(r["x-config"]).toMatchObject({ high: 0.55, medium: null, tpHigh: 3, fpHigh: 1, tpMed: 3, fpMed: 1, fnMed: 0 });
      // Clean cases d (0.6) and e (0.3): d is flagged by x-default and x-config.
      expect(summary.cleanCases).toBe(2);
      expect(summary.cleanFalseAlarmRate).toBe(0.5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("labels the report with each rule's real cutoffs", async () => {
    const dir = repoDir();
    try {
      const text = await validate(dir);
      expect(text).not.toContain("P@.8");
      expect(text).not.toContain("P@.5");
      expect(text).toMatch(/x-custom\s+3\s+2\s+\.9\/\.7 /);
      expect(text).toMatch(/x-no-medium\s+3\s+2\s+\.9\/— /);
      expect(text).toMatch(/x-default\s+3\s+2\s+\.8\/\.5 /);
      expect(text).toMatch(/x-config\s+3\s+2\s+\.55\/— /);
      expect(text).toContain("recall at p≥0.9 is 33%");
      expect(text).toContain("precision at p≥0.55 is 75%");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("JEV_LINT_HIGH / JEV_LINT_MEDIUM move the default cutoffs but not a rule's own", async () => {
    const dir = repoDir();
    try {
      const r = rows(await validate(dir, ["--json"], { JEV_LINT_HIGH: "0.9", JEV_LINT_MEDIUM: "0.7" }));
      expect(r["x-default"]).toMatchObject({ high: 0.9, medium: 0.7, tpHigh: 1, tpMed: 3, fpMed: 0 });
      expect(r["x-config"]).toMatchObject({ high: 0.55, medium: null, tpHigh: 3, fpHigh: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
