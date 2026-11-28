import { expect, test } from "bun:test";
import { RULE_FILES } from "../src/lint";
import { ruleApplies } from "../src/ruleGate";

test("the boolean-trap gate looks for positional flags in one argument list", () => {
  const rule = RULE_FILES.practices.flatMap((pack) => pack.rules).find((rule) => rule.id === "ts-boolean-trap");
  if (!rule) throw new Error("Missing boolean-trap rule");
  for (const edit of [
    "judge(a, undefined, false, { model });\njudge(b, undefined, false, { model });",
    "configure({apply: true, force: false});",
    'writeConfig(path, group, values.apply, !values["no-recheck"], values.pre);',
  ])
    expect(ruleApplies(rule, edit)).toBe(false);
  for (const edit of [
    'writeConfig(path, group, values.apply, !values["no-recheck"],\n false, targetRoot);',
    "exportReport(rows, true, false);",
    "function exportReport(rows: Row[], dry: boolean, mode: string, force = false) {}",
  ])
    expect(ruleApplies(rule, edit)).toBe(true);
});
