// Box Turtle: messages for this turtle in a workflow run (ADR 0022).
// Every few seconds, asks the host (vsock port 1030) for messages waiting for this turtle: messages from the other
// turtles in its run, or its next step. Each goes into the conversation as a user message (after the current work,
// if Pi is busy). It is acknowledged only once it is actually in the conversation; ids already seen are skipped, so
// a message handed out again after a restart is never added twice.
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SEEN = "/work/.turtle/messages-seen";
const MARK = /\[bt:(m-[0-9a-f]{12})\]/;

function call(req: object): Promise<any> {
  return new Promise((resolve) => {
    const p = execFile("socat", ["-t", "10", "-T", "20", "-", "VSOCK-CONNECT:2:1030"], { timeout: 30000 }, (err, out) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(String(out).split("\n")[0])); } catch { resolve(null); }
    });
    p.stdin?.end(JSON.stringify(req) + "\n");
  });
}

export default function (pi: ExtensionAPI) {
  const seen = new Set<string>();
  try { for (const l of fs.readFileSync(SEEN, "utf8").split("\n")) if (l) seen.add(l); } catch { /* first message */ }
  let polling = false, timer: ReturnType<typeof setInterval> | null = null;

  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const r = await call({ op: "inbox" });
      for (const m of (r && r.messages) || []) {
        if (typeof m.id !== "string" || typeof m.text !== "string") continue;
        if (seen.has(m.id)) { await call({ op: "ack", ids: [m.id] }); continue; }
        pi.sendUserMessage(m.text, { deliverAs: "followUp" });
      }
    } finally { polling = false; }
  }

  pi.on("message_start", async (event: any) => {
    const msg = event && event.message;
    if (!msg || msg.role !== "user") return;
    const text = typeof msg.content === "string" ? msg.content
      : Array.isArray(msg.content) ? msg.content.map((c: any) => (c && c.text) || "").join("") : "";
    const m = text.match(MARK);
    if (!m || seen.has(m[1])) return;
    seen.add(m[1]);
    try { fs.appendFileSync(SEEN, m[1] + "\n"); } catch { /* still acknowledged */ }
    await call({ op: "ack", ids: [m[1]] });
  });

  pi.on("session_start", async () => {
    if (timer) return;
    // Give Pi a moment to take its first message before adding more
    setTimeout(() => { poll(); timer = setInterval(poll, 3000); }, 4000);
  });
}
