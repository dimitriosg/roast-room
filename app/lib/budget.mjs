// The cost log (data/run_costs.jsonl) and the ledger that enforces the caps.
//
// Log lines, one JSON object each:
//   { type: "call", run_id, at, seat, round, step, model, requested_model, input_tokens,
//     output_tokens, cost_usd, fallback, ok, estimated }
//   { type: "run", run_id, started_at, finished_at, mode, multimodel, estimate_usd, actual_usd, status }
// status is complete, incomplete_cap or failed. cost_usd is what OpenRouter reported for the
// call. `estimated: true` marks a failed call that may have been billed without a usage
// report: it is booked at its worst case so the caps can never be passed unseen.
// Month to date is the sum of the call lines, so it survives restarts and crashed runs.
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./env.mjs";

const FILE = () => path.join(DATA_DIR, "run_costs.jsonl");
const EPS = 1e-9;
export const round6 = (n) => Math.round(n * 1e6) / 1e6;

function append(line) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.appendFileSync(FILE(), JSON.stringify(line) + "\n");
}

function readLog() {
  let raw = "";
  try { raw = fs.readFileSync(FILE(), "utf8"); } catch { return []; }
  const out = [];
  for (const l of raw.split("\n")) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch { /* skip a torn line */ } }
  return out;
}

const monthKey = (d) => new Date(d).toISOString().slice(0, 7); // UTC, like the OpenRouter dashboard

/** USD spent through OpenRouter this calendar month (UTC). */
export function monthSpent(now = Date.now()) {
  const mk = monthKey(now);
  let sum = 0;
  for (const l of readLog()) if (l.type === "call" && typeof l.cost_usd === "number" && monthKey(l.at) === mk) sum += l.cost_usd;
  return round6(sum);
}

export function recentRuns(limit = 20) {
  return readLog().filter((l) => l.type === "run").slice(-limit).reverse();
}

export class CapError extends Error {
  constructor(cap, need, left) {
    super(cap === "run" ? "cost cap reached: max cost per run" : "cost cap reached: max cost per month");
    this.name = "CapError";
    Object.assign(this, { cap, need, left });
  }
}

/**
 * One ledger per run. With caps (multi model), every call must reserve its worst-case cost
 * before it starts. Seats run in parallel, so open reservations count as spent: seven calls
 * cannot pass the cap together. Without caps (multi model off) it only writes the log.
 */
export function newLedger({ runId, mode, multimodel, runCap = null, monthCap = null, estimateUsd = null }) {
  const startedAt = new Date().toISOString();
  const monthBase = multimodel ? monthSpent() : 0;
  const L = {
    runId, mode, multimodel, runCap, monthCap, estimateUsd, startedAt,
    spent: 0, reserved: 0, calls: [], finished: false,

    get monthSpent() { return round6(monthBase + L.spent); },

    reserve(worst) {
      if (runCap != null && L.spent + L.reserved + worst > runCap + EPS) throw new CapError("run", worst, runCap - L.spent - L.reserved);
      if (monthCap != null && monthBase + L.spent + L.reserved + worst > monthCap + EPS) throw new CapError("month", worst, monthCap - monthBase - L.spent - L.reserved);
      L.reserved += worst;
      return { worst, open: true };
    },

    /** Close a reservation and log the call. Returns the logged line. */
    settle(resv, call) {
      if (resv?.open) { resv.open = false; L.reserved = Math.max(0, L.reserved - resv.worst); }
      const line = {
        type: "call", run_id: runId, at: new Date().toISOString(),
        seat: call.seat, round: call.round, step: call.step || "",
        model: call.model, requested_model: call.requestedModel || call.model,
        input_tokens: call.inputTokens || 0, output_tokens: call.outputTokens || 0,
        cost_usd: call.costUsd == null ? null : round6(call.costUsd),
        fallback: Boolean(call.fallback), ok: call.ok !== false,
      };
      if (call.estimated) line.estimated = true;
      if (typeof line.cost_usd === "number") L.spent += line.cost_usd;
      L.calls.push(line);
      append(line);
      return line;
    },

    /** Free a reservation for a call that was never sent. */
    release(resv) {
      if (resv?.open) { resv.open = false; L.reserved = Math.max(0, L.reserved - resv.worst); }
    },

    finish(status) {
      if (L.finished) return;
      L.finished = true;
      append({
        type: "run", run_id: runId, started_at: startedAt, finished_at: new Date().toISOString(),
        mode, multimodel: Boolean(multimodel),
        estimate_usd: estimateUsd == null ? null : round6(estimateUsd),
        actual_usd: multimodel ? round6(L.spent) : null,
        status,
      });
    },

    /** Cost per seat (and "chair"), for the verdict page. */
    bySeat() {
      const out = {};
      for (const c of L.calls) {
        const o = (out[c.seat] ||= { cost_usd: 0, calls: 0, models: [] });
        o.cost_usd = round6(o.cost_usd + (c.cost_usd || 0));
        o.calls += 1;
        if (c.ok && !o.models.includes(c.model)) o.models.push(c.model);
      }
      return out;
    },
  };
  return L;
}
