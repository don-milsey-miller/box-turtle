// Guest tool template (docs/extension-format.md): a Pi extension that runs only inside the turtle. It needs no
// credentials and reaches nothing on the host; it can use only what the turtle already reaches. Node's standard
// library only. What every guest tool must do is marked CONTRACT.
import { readFileSync } from "node:fs";

const ACTION = "my-tool.count";   // CONTRACT: the action id from the manifest
const TOOL = "my-tool_count";     // CONTRACT: the Pi tool name is the action id with "." replaced by "_"

// CONTRACT: register a tool only for actions the turtle was granted. /agent/extensions/grants.json lists them after
// the profile and the workflow step narrowed them; no file, or no entry, means no tool.
function granted(): boolean {
  try {
    const g = JSON.parse(readFileSync("/agent/extensions/grants.json", "utf8"));
    return Array.isArray(g.actions) && g.actions.some((a: any) => a && a.id === ACTION);
  } catch {
    return false;
  }
}

export function count(text: string): { characters: number; words: number; lines: number } {
  return {
    characters: [...text].length,
    words: (text.match(/\S+/g) || []).length,
    lines: text === "" ? 0 : text.split("\n").length,
  };
}

export default function (pi: any) {
  if (!granted()) return;
  pi.registerTool({
    name: TOOL,
    label: "Count text",
    description: "Count the characters, words and lines of a text. Returns {characters, words, lines}.",
    promptSnippet: "my-tool_count: count the characters, words and lines of a text",
    // CONTRACT: the same schema as the manifest's input, with descriptions for the model
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "The text to count" } },
      required: ["text"],
      additionalProperties: false,
    },
    // CONTRACT: the answer is the action's output as JSON text, matching the manifest's output schema. Keep it
    // small: Pi gives it to the model as it is.
    async execute(_id: string, params: { text: string }) {
      const r = count(params.text);
      return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
    },
  });
}
