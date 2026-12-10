import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RULE_FILES } from "../src/lint";

const activeRuleCount = Object.values(RULE_FILES)
  .flatMap((sets) => sets.flatMap((set) => set.rules))
  .filter((rule) => rule.status !== "candidate").length;

describe("site copy", () => {
  test("rules section count matches the active built-in rules", () => {
    const html = readFileSync(join(import.meta.dir, "../site/public/index.html"), "utf8");
    const count = html.match(/Start with (\d+) tested rules across five packs\./)?.[1];
    expect(count).toBe(String(activeRuleCount));
  });

  test("OpenAI Decisions provider label reflects general availability", () => {
    const html = readFileSync(join(import.meta.dir, "../site/public/index.html"), "utf8");
    const label = html.match(/OpenAI Decisions API\s*<span>([^<]+)<\/span>/)?.[1];
    expect(label).toBe("optional");
  });

  test("font license is served with a UTF-8 charset", () => {
    const headers = readFileSync(join(import.meta.dir, "../site/public/_headers"), "utf8");
    const licenseBlock = headers.match(/^\/fonts\/DepartureMono-OFL\.txt\n((?:^[ \t]+[^\n]+\n?)+)/m)?.[1] ?? "";
    expect(licenseBlock).toMatch(/^[ \t]+Content-Type:[ \t]*text\/plain;[ \t]*charset=utf-8[ \t]*$/im);
  });
});
