import { expect, test } from "bun:test";
import { assignedFlagCall } from "../src/booleanTrapGate";
import { lintChange } from "../src/lint";

test("Babylon.js #19135 points the judge at the assigned call and uses the returned score", async () => {
  const code = [
    "const engine = createEngine({ multisampledMipmaps: true, shareGeneratedDepth: false });",
    "const explicitDepth = destination.createDepthStencilTexture(0, false, false, 1);",
    "expect(explicitDepth).toBeDefined();",
  ].join("\n");
  for (const score of [0.1, 0.9]) {
    let requests = 0;
    const result = await lintChange(
      { filePath: "thinNativeEngine.test.ts", addedCode: code, changeKind: "patch" },
      {
        cwd: "/private/tmp",
        packs: ["practices"],
        baseUrl: "http://localhost",
        onlyRules: ["ts-boolean-trap"],
        thresholds: { high: 0.8, medium: 0.5 },
        postReview: async (_url, init) => {
          requests++;
          const body = JSON.parse(init.body);
          expect(body.questions["ts-boolean-trap"].instructions).toBe(
            "In the added call to createDepthStencilTexture, are arguments 2 and 3 unnamed positional boolean flags?",
          );
          expect(body.state.added_code).toBe(code);
          return Response.json({
            model: "fixture",
            usage: { input_tokens: 1, output_tokens: 0 },
            answers: { "ts-boolean-trap": { noul: score } },
          });
        },
      },
    );
    expect(requests).toBe(1);
    expect(result?.probabilities["ts-boolean-trap"]).toBe(score);
    expect(result?.findings.length).toBe(score === 0.9 ? 1 : 0);
    if (score === 0.9) expect(result?.findings[0].evidence?.snippetLine).toBe(2);
  }
});
test("single flags, named options, carried-over calls and example text do not supply a witness", () => {
  for (const code of [
    "const a = judge(x, false);\nconst b = judge(y, true);",
    "const a = run({ dry: true, force: false });",
    "/* example:\nconst a = run(true, false);\n*/",
    "const example = `\nconst a = run(true, false);\n`;",
  ])
    expect(assignedFlagCall(code)).toBeUndefined();
  expect(assignedFlagCall("const a = run(true, false);", [0])).toBeUndefined();
});
