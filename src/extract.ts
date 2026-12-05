// Turns a Claude Code / Codex PostToolUse hook event into the code the edit added.

import { unchangedFlagLines } from "./booleanTrapGate";

export type ChangedFile = {
  filePath: string;
  unchangedFlagLines?: number[];
  addedCode: string;
  changeKind: "write" | "edit" | "patch" | "recheck";
};

type HookEvent = {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
};

export function extractChanges(event: HookEvent): ChangedFile[] {
  const input = event.tool_input ?? {};
  const filePath = typeof input.file_path === "string" ? input.file_path : "";

  switch (event.tool_name) {
    case "Write":
      return filePath && typeof input.content === "string" ? [{ filePath, addedCode: input.content, changeKind: "write" }] : [];
    case "Edit":
    case "MultiEdit": {
      const edits = event.tool_name === "Edit" ? [input] : Array.isArray(input.edits) ? input.edits : [];
      const parts: string[] = [];
      const ignored: number[] = [];
      let start = 0;
      for (const edit of edits) {
        if (typeof edit?.new_string !== "string" || (!edit.new_string && event.tool_name === "MultiEdit")) continue;
        parts.push(edit.new_string);
        const lines = edit.new_string.split("\n");
        if (typeof edit.old_string === "string")
          ignored.push(...unchangedFlagLines(edit.old_string.split("\n"), lines).map((i) => start + i));
        start += lines.length + 1;
      }
      return filePath && parts.length
        ? [{ filePath, addedCode: parts.join("\n\n"), changeKind: "edit", ...(ignored.length ? { unchangedFlagLines: ignored } : {}) }]
        : [];
    }
    case "apply_patch": {
      const patch = typeof input.command === "string" ? input.command : typeof input.patch === "string" ? input.patch : "";
      return parseApplyPatch(patch);
    }
    default:
      return [];
  }
}

// Codex apply_patch format: "*** Add File: p" / "*** Update File: p" sections whose
// Only additions enter model input. Removed lines can identify unchanged flag lists within a replacement block.
export function parseApplyPatch(patch: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let current: { filePath: string; lines: string[]; ignored: number[] } | null = null;

  const removed: string[] = [];
  let start = 0;
  const finishBlock = () => {
    if (current && removed.length) {
      for (const i of unchangedFlagLines(removed, current.lines.slice(start))) current.ignored.push(start + i);
    }
    removed.length = 0;
    start = current?.lines.length ?? 0;
  };
  const flush = () => {
    finishBlock();
    if (current?.lines.length) {
      files.push({
        filePath: current.filePath,
        addedCode: current.lines.join("\n"),
        changeKind: "patch",
        ...(current.ignored.length ? { unchangedFlagLines: current.ignored } : {}),
      });
    }
    current = null;
    start = 0;
  };

  for (const line of patch.split(/\r?\n/)) {
    const header = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (header) {
      flush();
      if (header[1] !== "Delete") current = { filePath: header[2].trim(), lines: [], ignored: [] };
      continue;
    }
    if (!current) continue; // Begin/End Patch, Move to
    if (line.startsWith("+")) current.lines.push(line.slice(1));
    else if (line.startsWith("-")) {
      if (line.includes("true") || line.includes("false")) removed.push(line.slice(1));
    } else finishBlock();
  }
  flush();
  return files;
}
