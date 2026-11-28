// Only compare complete calls with simple operands. Ambiguous or nested expressions
// stay eligible for the model. This comparison never changes the text the model sees.
function literalCall(line: string) {
  if (!/\b(?:true|false)\b/.test(line)) return;
  const call = /^\s*(?:(?:(?:const|let)\s+)?[\w$.![\]]+\s*=\s*|return\s+)?((?:new\s+)?[\w$.]+)\((.*)\);?\s*$/.exec(line);
  if (!call) return;
  const args = call[2].split(",").map((s) => s.trim());
  if (!args.every((a) => /^[\w$]+(?:\.[\w$]+(?:\(\))?|\[[\w$]+\])*$/.test(a))) return;
  const positions = args.flatMap((a, i) => (a === "true" || a === "false" ? [i + 1] : []));
  if (positions.length < 2) return;
  return { callee: call[1], positions, flags: JSON.stringify([positions[0] - 1, args.slice(positions[0] - 1)]) };
}

export function unchangedFlagLines(before: string[], after: string[]): number[] {
  if (!before.length || !after.length) return [];
  const old = new Map<string, string | null>();
  for (const line of before) {
    const call = literalCall(line);
    if (call) old.set(call.callee, old.has(call.callee) ? null : call.flags);
  }
  if (!old.size) return [];
  const candidates = new Map<string, number>();
  for (const [i, line] of after.entries()) {
    const call = literalCall(line);
    if (call && old.has(call.callee)) {
      const uniqueMatch = !candidates.has(call.callee) && old.get(call.callee) === call.flags;
      candidates.set(call.callee, uniqueMatch ? i : -1);
    }
  }
  return [...candidates.values()].filter((i) => i >= 0);
}

// A literal next to a variable can also be two flags. Require independent
// boolean evidence for that name in the snippet before asking the model.
export function hasNamedBooleanPair(code: string): boolean {
  if (!code.includes("boolean") && !code.includes("||") && !code.includes("??")) return false;
  const pairs = code.matchAll(/(?=[(,]\s*(?:(?:true|false)\s*,\s*([\w$]+)|([\w$]+)\s*,\s*(?:true|false))\s*[,)])/g);
  const names = new Set(Array.from(pairs, (m) => m[1] ?? m[2]));
  if (!names.size) return false;
  for (const m of code.matchAll(/\b([\w$]+)\s*(?:\??:\s*boolean\b|(?:\|\||\?\?)\s*(?:false|true)\b)/g)) {
    if (names.has(m[1])) return true;
  }
  return false;
}

export type AssignedFlagCall = { name: string; positions: number[]; snippetLine: number };

export function assignedFlagCall(code: string, unchangedLines?: number[]): AssignedFlagCall | undefined {
  const lines = code.split("\n");
  for (const [i, line] of lines.entries()) {
    // Added hunks can omit delimiters. Once a multiline literal or comment
    // could be in scope, keep the ordinary file-level question.
    if (line.includes("`") || line.includes("/*") || line.includes("*/") || line.endsWith("\\")) return;
    if (!/^\s*(?:const|let)\s+[\w$]+\s*=/.test(line) || unchangedLines?.includes(i)) continue;
    const call = literalCall(line);
    if (!call) continue;
    const name = call.callee.split(".").pop();
    if (name && name.length <= 64) return { name, positions: call.positions, snippetLine: i + 1 };
  }
}
