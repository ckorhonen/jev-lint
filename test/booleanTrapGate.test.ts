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

import { extractChanges } from "../src/extract";
import { gateRules } from "../src/lint";

const practices = RULE_FILES.practices.find((s) => s.rules.some((r) => r.id === "ts-boolean-trap"));
if (!practices) throw new Error("Missing practices pack");
const pack = practices;

function asksForBooleanTrap(change: ReturnType<typeof extractChanges>[number]) {
  return gateRules(pack, change.addedCode, change.unchangedFlagLines).rules.some((r) => r.id === "ts-boolean-trap");
}

const oldBuffer = "buffers![kind] = new VertexBuffer(this.getEngine(), this.storage.data[kind], kind, true, false, stride, true);";
const newBuffer = "buffers[kind] = new VertexBuffer(this.getEngine(), data, kind, true, false, stride, true);";

const cases = [
  { pr: "#2", old: "", added: "judgeJev(c, undefined, false, {model: a});\njudgeJev(c, undefined, false, {model: b});", ask: false },
  { pr: "#3", old: "", added: "return judgeJev(c, undefined, false, {provider, model});", ask: false },
  {
    pr: "#5",
    old: 'writeConfig(path, group, values.apply, !values["no-recheck"], values.pre);',
    added: '  writeConfig(path, group, values.apply, !values["no-recheck"], values.pre);',
    ask: false,
  },
  {
    pr: "#14",
    old: 'writeConfig(path, group, values.apply, !values["no-recheck"]);',
    added: 'writeConfig(path, group, values.apply, !values["no-recheck"], false, targetRoot);',
    ask: true,
  },
  {
    pr: "#19205",
    old: "const source = options ? canvas.getCanvasTexture(premulAlpha, texture.generateMipMaps) : canvas.getCanvasTexture();",
    added:
      "const source = options ? canvas.getCanvasTexture(premulAlpha, texture.generateMipMaps, invertY) : canvas.getCanvasTexture(undefined, false, invertY);\ntexture.invertY = invertY || false;",
    ask: true,
  },
  { pr: "#19229", old: oldBuffer, added: newBuffer, ask: false },
];

for (const { pr, old, added, ask } of cases) {
  test(`boolean-trap gate on the audited edit in ${pr}`, () => {
    const edit = { file_path: "example.ts", old_string: old, new_string: added };
    const patch = ["*** Update File: example.ts", "@@", `-${old}`, ...added.split("\n").map((l) => `+${l}`)].join("\n");
    for (const event of [
      { tool_name: "Edit", tool_input: edit },
      { tool_name: "MultiEdit", tool_input: { file_path: edit.file_path, edits: [edit] } },
      { tool_name: "apply_patch", tool_input: { patch } },
    ]) {
      const [change] = extractChanges(event);
      expect(change.addedCode).toBe(added);
      expect(asksForBooleanTrap(change)).toBe(ask);
    }
  });
}

test("ambiguous replacements and other changed flag lists remain eligible", () => {
  for (const lines of [
    [`-${oldBuffer}`, "@@", `+${newBuffer}`],
    [`-${oldBuffer}`, `+${newBuffer}`, `+${newBuffer}`],
    [`-${oldBuffer}`, `+${newBuffer.replace("true, false", "false, true")}`],
    [`-${oldBuffer}`, `+${newBuffer}`, "+other(true, false);"],
    [`+${newBuffer}`],
  ]) {
    const patch = ["*** Update File: x.ts", ...lines].join("\n");
    expect(asksForBooleanTrap(extractChanges({ tool_name: "apply_patch", tool_input: { patch } })[0])).toBe(true);
  }
});

test("suppressing a carried-over flag list leaves other rules and full-file reviews eligible", () => {
  const edit = { file_path: "x.ts", old_string: oldBuffer, new_string: newBuffer };
  const [changed] = extractChanges({ tool_name: "Edit", tool_input: edit });
  const other = {
    id: "custom-constructor-check",
    question: "Constructor?",
    true: "yes",
    false: "no",
    fix: "check it",
    when: ["VertexBuffer"],
  };
  expect(gateRules({ ...pack, rules: [...pack.rules, other] }, changed.addedCode, changed.unchangedFlagLines).rules).toContain(other);
  const [write] = extractChanges({ tool_name: "Write", tool_input: { file_path: "x.ts", content: newBuffer } });
  expect(asksForBooleanTrap(write)).toBe(true);
});
