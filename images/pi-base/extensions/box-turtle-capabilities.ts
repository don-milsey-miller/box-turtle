// Box Turtle's adapter for connected services (#80, ADR 0034 §3, §6). For each action of a connected service this
// turtle was granted (listed in /agent/extensions/grants.json with "via": "host"), it registers one Pi tool that
// sends the call to the host over vsock port 1032 and returns the answer. The file only decides which tools the model
// sees: the host checks every call against its live grant table, so a revoked action is refused even though its tool
// is still listed. Guest tools (via "guest") register their own tools from their bundles.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const LIMIT = 50 * 1024;   // Pi's guidance: a tool's output is at most 50 KB

function actions(): any[] {
  try {
    const g = JSON.parse(readFileSync("/agent/extensions/grants.json", "utf8"));
    return Array.isArray(g.actions) ? g.actions.filter((a: any) => a && a.via === "host") : [];
  } catch {
    return [];
  }
}

function call(action: string, args: unknown, signal?: AbortSignal): Promise<any> {
  return new Promise((resolve, reject) => {
    const p = spawn("socat", ["-t", "120", "-", "VSOCK-CONNECT:2:1032"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const abort = () => p.kill();
    signal?.addEventListener("abort", abort, { once: true });
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", reject);
    p.on("close", () => {
      signal?.removeEventListener("abort", abort);
      const line = out.split("\n").find((l) => l.trim());
      if (!line) return reject(new Error(`Box Turtle's host didn't answer${err ? `: ${err.trim().slice(0, 300)}` : ""}`));
      try { resolve(JSON.parse(line)); } catch { reject(new Error("Box Turtle's host sent an answer that isn't JSON")); }
    });
    p.stdin.end(JSON.stringify({ call: randomBytes(6).toString("hex"), action, args: args ?? {} }) + "\n");
  });
}

export default function (pi: any) {
  for (const a of actions()) {
    const what = a.effect === "write" ? "Changes" : "Reads";
    pi.registerTool({
      name: a.tool,
      label: a.title,
      description: (`${a.title} (${a.service}). ${a.description || ""} ${what} data in ${a.service} through Box Turtle, ` +
        "which checks every call against what this turtle was granted.").replace(/\s+/g, " "),
      parameters: a.input,
      async execute(_id: string, params: unknown, signal?: AbortSignal) {
        const r = await call(a.id, params, signal);
        if (!r.ok) throw new Error(`${a.title} was refused (${r.error}): ${r.message || ""}`.trim());
        let text = JSON.stringify(r.result);
        if (text.length > LIMIT) text = text.slice(0, LIMIT) + `\n[cut: the answer was ${text.length} characters, more than 50 KB]`;
        return { content: [{ type: "text", text }], details: r.result };
      },
    });
  }
}
