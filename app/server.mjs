import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { APP_ROOT, env } from "./lib/env.mjs";
import { SEATS } from "./lib/seats.mjs";
import crypto from "node:crypto";
import { startCouncil, getSession, subscribe, listSaved, loadSaved, MODELS, estimateRun } from "./lib/council.mjs";
import { usage } from "./lib/anthropic.mjs";
import * as watch from "./lib/watch.mjs";
import * as settingsStore from "./lib/settings.mjs";
import { getModels, priceMap } from "./lib/pricing.mjs";
import { monthSpent, recentRuns, round6 } from "./lib/budget.mjs";
import * as openrouter from "./lib/openrouter.mjs";

const PORT = Number(process.env.PORT) || 4730;
const PUBLIC = path.join(APP_ROOT, "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".ico": "image/x-icon", ".json": "application/json", ".ttf": "font/ttf", ".txt": "text/plain; charset=utf-8" };

let running = null; // one council at a time (API runner)

// "viewer" (default): the room plays councils that /roast-room runs in Claude Code.
// "api": the room can also run councils itself on ANTHROPIC_API_KEY (COUNCIL_RUNNER=api in .env).
const RUNNER = (process.env.COUNCIL_RUNNER || env("COUNCIL_RUNNER") || "viewer").toLowerCase() === "api" ? "api" : "viewer";
watch.startWatching();

function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

// ---- multi model: settings, estimate, costs. OPENROUTER_API_KEY never leaves this process.
// Changing settings (models and caps) needs ADMIN_TOKEN from .env in the x-admin-token header.
function isAdmin(req) {
  const want = env("ADMIN_TOKEN");
  const got = String(req.headers["x-admin-token"] || "");
  if (!want || !got) return false;
  const a = crypto.createHash("sha256").update(want).digest();
  const b = crypto.createHash("sha256").update(got).digest();
  return crypto.timingSafeEqual(a, b);
}

const month = (st) => {
  const spent = monthSpent();
  return { spent_usd: spent, cap_usd: st.max_cost_per_month_usd, remaining_usd: round6(Math.max(0, st.max_cost_per_month_usd - spent)) };
};

/** The estimate for a run, with the cap check. Makes no model call. */
async function buildEstimate(prompt, mode) {
  const st = settingsStore.load();
  const { byId, fetched_at, stale } = await priceMap();
  const est = estimateRun(prompt, mode, st, byId);
  const m = month(st);
  if (!openrouter.hasKey()) est.problems.unshift("OPENROUTER_API_KEY is not set in the server .env.");
  const blocked = est.problems.length ? "setup" : est.total_usd > st.max_cost_per_run_usd ? "run" : est.total_usd > m.remaining_usd ? "month" : null;
  const why = {
    setup: "Multi model is not ready to run. Fix the settings first.",
    run: `The estimate is over the max cost per run ($${st.max_cost_per_run_usd.toFixed(2)}). Try quick mode or cheaper models.`,
    month: `The estimate is over what is left of the monthly cap ($${m.remaining_usd.toFixed(2)} of $${st.max_cost_per_month_usd.toFixed(2)}). Try quick mode or cheaper models.`,
  }[blocked] || "";
  return { est: { ...est, run_cap_usd: st.max_cost_per_run_usd, month: m, blocked, blocked_reason: why, prices_fetched_at: fetched_at, prices_stale: stale }, settings: st, prices: byId };
}

// A run starts only from an estimate the user has seen: the id proves the confirm step happened.
const ESTIMATE_TTL = 15 * 60 * 1000;
let estimates = new Map();
const promptHash = (prompt, mode) => crypto.createHash("sha256").update(`${mode}\n${prompt}`).digest("hex");

async function readJson(req) {
  let raw = "";
  for await (const c of req) { raw += c; if (raw.length > 1e5) throw new Error("body too large"); }
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    if (p === "/api/seats") {
      const st = settingsStore.load();
      return send(res, 200, { seats: SEATS, models: MODELS, runner: RUNNER, hasKey: Boolean(env("ANTHROPIC_API_KEY")), multimodel: { enabled: st.multimodel_enabled, hasKey: openrouter.hasKey(), adminSet: Boolean(env("ADMIN_TOKEN")) } });
    }
    if (p === "/api/settings" && req.method === "GET") {
      const st = settingsStore.load();
      return send(res, 200, { settings: st, month: month(st), hasKey: openrouter.hasKey(), adminSet: Boolean(env("ADMIN_TOKEN")) });
    }
    if (p === "/api/settings" && (req.method === "PUT" || req.method === "POST")) {
      if (!env("ADMIN_TOKEN")) return send(res, 403, { error: "Set ADMIN_TOKEN in the server .env to change settings from the browser." });
      if (!isAdmin(req)) return send(res, 401, { error: "Wrong admin token." });
      const body = await readJson(req);
      const cur = settingsStore.load();
      let next;
      try { next = settingsStore.normalize({ ...cur, ...body, seat_models: { ...cur.seat_models, ...(body.seat_models || {}) } }); }
      catch (e) { return send(res, 400, { error: e.message }); }
      // every model named must be one we can price, and the Chair needs structured output
      const ids = [...new Set([next.default_model, next.fallback_model, ...Object.values(next.seat_models)].filter(Boolean))];
      if (ids.length) {
        const { byId } = await priceMap();
        const unknown = ids.filter((id) => !byId.has(id));
        if (unknown.length) return send(res, 400, { error: `Not in the OpenRouter model list: ${unknown.join(", ")}` });
        const chair = settingsStore.modelFor(next, "chair");
        if (chair && !byId.get(chair).structured) return send(res, 400, { error: `The Chair's model (${chair}) does not support structured outputs. Pick one that does.` });
      }
      if (next.multimodel_enabled && !next.default_model) return send(res, 400, { error: "Pick a default model before turning multi model on." });
      if (next.multimodel_enabled && !next.fallback_model) return send(res, 400, { error: "Pick a fallback model before turning multi model on." });
      const saved = settingsStore.save(next);
      return send(res, 200, { settings: saved, month: month(saved) });
    }
    if (p === "/api/models") {
      const { models, fetched_at, stale } = await getModels();
      return send(res, 200, { fetched_at, stale, models: models.map((m) => ({ id: m.id, name: m.name, in_per_m: round6(m.prompt * 1e6), out_per_m: round6(m.completion * 1e6), structured: m.structured })) });
    }
    if (p === "/api/costs") {
      const st = settingsStore.load();
      return send(res, 200, { month: month(st), run_cap_usd: st.max_cost_per_run_usd, runs: recentRuns(20) });
    }
    if (p === "/api/estimate" && req.method === "POST") {
      if (RUNNER !== "api") return send(res, 403, { error: "This room is a viewer. Set COUNCIL_RUNNER=api in .env to run councils here." });
      const { prompt, mode } = await readJson(req);
      if (!prompt || prompt.trim().length < 10) return send(res, 400, { error: "Give the council a real decision (at least a sentence)." });
      const text = prompt.trim().slice(0, 4000), md = mode === "quick" ? "quick" : "full";
      const { est } = await buildEstimate(text, md);
      const id = crypto.randomBytes(12).toString("hex");
      estimates = new Map([...estimates].filter(([, v]) => Date.now() - v.at < ESTIMATE_TTL).slice(-50));
      estimates.set(id, { at: Date.now(), hash: promptHash(text, md) });
      return send(res, 200, { id, ...est });
    }
    if (p === "/api/usage") return send(res, 200, usage);
    if (p === "/api/council" && req.method === "POST") {
      if (RUNNER !== "api") return send(res, 403, { error: "This room is a viewer. Run /roast-room in Claude Code, or set COUNCIL_RUNNER=api in .env." });
      if (running && getSession(running)?.status === "running") return send(res, 409, { error: "A council is already in session. Wait for its verdict." });
      const { prompt, mode, multimodel, estimate_id } = await readJson(req);
      if (!prompt || prompt.trim().length < 10) return send(res, 400, { error: "Give the council a real decision (at least a sentence)." });
      const text = prompt.trim().slice(0, 4000), md = mode === "quick" ? "quick" : "full";
      let opts = {};
      // Multi model runs when the setting is on, or when this run asks for it.
      if (settingsStore.load().multimodel_enabled || multimodel === true) {
        const seen = estimates.get(String(estimate_id || ""));
        if (!seen || seen.hash !== promptHash(text, md) || Date.now() - seen.at > ESTIMATE_TTL) return send(res, 400, { error: "Confirm the cost estimate before a multi model run." });
        seen.at = 0; // one estimate confirms one run
        // Price it again now: the settings, the prices or the month's spend may have moved since the estimate.
        const fresh = await buildEstimate(text, md);
        if (fresh.est.blocked) return send(res, 402, { error: fresh.est.blocked_reason, blocked: fresh.est.blocked, problems: fresh.est.problems });
        if (running && getSession(running)?.status === "running") return send(res, 409, { error: "A council is already in session. Wait for its verdict." });
        opts = { multimodel: { settings: fresh.settings, prices: fresh.prices, estimateUsd: fresh.est.total_usd } };
      }
      const s = startCouncil(text, md, opts);
      running = s.id;
      return send(res, 200, { id: s.id });
    }
    if (p.startsWith("/api/stream/")) {
      const id = decodeURIComponent(p.split("/").pop());
      const s = getSession(id) || watch.getLive(id);
      if (!s) return send(res, 404, { error: "no such session" });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(": connected\n\n");
      const ping = setInterval(() => res.write(": ping\n\n"), 15000);
      res.on("close", () => clearInterval(ping));
      return subscribe(s, res);
    }
    if (p === "/api/sessions") {
      const all = [...listSaved(), ...watch.listLive()].sort((a, b) => (a.id < b.id ? 1 : -1));
      const apiRunning = running && getSession(running)?.status === "running" ? running : null;
      return send(res, 200, { sessions: all, running: apiRunning, live: watch.runningId() });
    }
    if (p.startsWith("/api/sessions/")) {
      const id = decodeURIComponent(p.split("/").pop());
      const x = watch.getLive(id);
      const j = loadSaved(id) || (x && { id, title: x.title, mode: x.mode, status: x.status, events: x.events });
      return j ? send(res, 200, j) : send(res, 404, { error: "not found" });
    }
    // static
    const file = path.normalize(path.join(PUBLIC, p === "/" ? "index.html" : p));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, "Not found", "text/plain");
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    send(res, 500, { error: String(e.message || e) });
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`Roast Room on http://localhost:${PORT} (${RUNNER === "api" ? "viewer + API runner" : "viewer: run /roast-room in Claude Code"})`));
