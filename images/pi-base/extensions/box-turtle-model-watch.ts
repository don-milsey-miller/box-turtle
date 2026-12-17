// Box Turtle: notice when the model service fails and Pi has stopped retrying (ADR 0028, #39).
// Pi retries transient provider errors a few times within seconds, then stops and waits at its prompt. Without this,
// the task would still show "working" and nobody would be told. This extension runs only in a turtle with an assigned
// task. It watches Pi's events (not the model's words):
// - a transient failure (overloaded, rate limited, 5xx, network) is tried again after 2 and then 5 minutes;
// - if it still fails, or the failure won't clear by waiting (sign-in refused, usage limit, a model the server doesn't
//   have, other), it reports
//   "model_failed" to Box Turtle on the task channel (vsock 1028), which asks the person;
// - when Pi works again (the person typed, or Continue on the dashboard), it reports "resumed" once;
// - when Pi stops normally, it reports "settled" (#65). Box Turtle knows whether the task was reported: if it is still
//   working, it reminds the model to report, and after that asks the person. Nothing here judges the work.
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DELAYS_MS = [2 * 60_000, 5 * 60_000];
const TASK = "/agent/task.json";

const LIMIT = /usage.?limit|insufficient_quota|quota.?exceeded|out of budget|billing|available balance/i;
const SIGNIN = /(?<![a-z0-9])(?:401|403)(?![a-z0-9])|unauthori[sz]ed|forbidden|invalid.?(?:api.?key|token|grant)|(?:token|session).{0,20}(?:expired|revoked)|not (?:signed|logged) in|authenticat/i;

// The server has no such model (Ollama and vLLM answer 404; others say "model … not found"). Waiting won't help (#44).
const MISSING = /^\s*404\b|model\b.{0,120}\b(?:not found|does not exist|not available)|no such model|unknown model|model_not_found/i;

export type Kind = "service" | "signin" | "limit" | "model_missing" | "other";

export function classify(msg: { stopReason?: string; errorMessage?: string }, retryable = isRetryableAssistantError): Kind {
  const text = msg.errorMessage || "";
  if (LIMIT.test(text)) return "limit";
  if (MISSING.test(text)) return "model_missing";
  if (SIGNIN.test(text)) return "signin";
  if (retryable(msg as any)) return "service";
  return "other";
}

function report(req: object): Promise<any> {
  return new Promise((resolve) => {
    const p = execFile("socat", ["-t", "10", "-T", "20", "-", "VSOCK-CONNECT:2:1028"], { timeout: 30000 }, (err, out) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(String(out).split("\n")[0])); } catch { resolve(null); }
    });
    p.stdin?.end(JSON.stringify(req) + "\n");
  });
}

// deps are replaceable for tests: report (the task channel), timers, the task check, the classifier
export function watch(pi: ExtensionAPI, deps: { report?: (r: object) => Promise<any>; setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout; hasTask?: () => boolean; retryable?: (m: any) => boolean; delays?: number[] } = {}) {
  const send = deps.report || report, later = deps.setTimeout || setTimeout, cancel = deps.clearTimeout || clearTimeout;
  const delays = deps.delays || DELAYS_MS;
  const hasTask = deps.hasTask || (() => { try { return fs.statSync(TASK).size > 0; } catch { return false; } });
  let last: { stopReason?: string; errorMessage?: string } | null = null;
  let retries = 0, reported = false, timer: any = null;

  const stopTimer = () => { if (timer) { cancel(timer); timer = null; } };

  pi.on("message_end", async (event: any) => {
    const m = event && event.message;
    if (m && m.role === "assistant") last = { stopReason: m.stopReason, errorMessage: m.errorMessage };
  });

  pi.on("agent_start", async () => {
    stopTimer();
    if (reported) {
      reported = false;
      await send({ state: "resumed", message: "" });
    }
  });

  pi.on("agent_settled", async (event: any) => {
    stopTimer();
    if (event && event.aborted) { retries = 0; return; }   // the person pressed Esc: they are in control
    if (!hasTask()) { retries = 0; return; }
    if (!last || last.stopReason !== "error") {
      retries = 0;
      if (last) await send({ state: "settled", message: "" });
      return;
    }
    const kind = classify(last, deps.retryable);
    const why = String(last.errorMessage || "unknown error").replace(/\s+/g, " ").trim().slice(0, 600);
    if (kind === "service" && retries < delays.length) {
      const wait = delays[retries];
      timer = later(() => {
        timer = null;
        retries++;
        pi.sendUserMessage(`Box Turtle: the model service failed (${why}). Trying again: carry on with your task where you stopped.`,
          { deliverAs: "followUp" });
      }, wait);
      return;
    }
    const tried = retries;
    retries = 0;
    reported = true;
    await send({ state: "model_failed", kind, retries: tried, message: why });
  });
}

export default function (pi: ExtensionAPI) { watch(pi); }
