// Model list and prices from OpenRouter (GET /models, no key needed), cached for 24 hours.
// Prices there are USD per token, as strings.
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./env.mjs";
import { baseUrl } from "./openrouter.mjs";

const FILE = () => path.join(DATA_DIR, "model_prices.json");
const DAY = 24 * 60 * 60 * 1000;
let mem = null; // { fetched_at, models }
let inflight = null;

const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

function slim(m) {
  const p = m.pricing || {};
  return {
    id: m.id,
    name: m.name || m.id,
    prompt: n(p.prompt),
    completion: Math.max(n(p.completion), n(p.internal_reasoning)),
    request: n(p.request),
    // the dearest rate an input token can be billed at (cache writes cost more than plain input)
    prompt_max: Math.max(n(p.prompt), n(p.input_cache_write)),
    context_length: m.context_length || 0,
    max_completion_tokens: m.top_provider?.max_completion_tokens || 0,
    structured: (m.supported_parameters || []).includes("structured_outputs"),
  };
}

// Only models we can call and cap: chat endpoint, text out, a fixed price (routers list -1).
const usable = (m) =>
  (m.endpoints || []).includes("/api/v1/chat/completions") &&
  (m.architecture?.output_modalities || []).includes("text") &&
  n(m.pricing?.prompt) >= 0 && n(m.pricing?.completion) >= 0 && m.pricing?.prompt != null;

async function fetchList() {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 30000);
  try {
    const res = await fetch(`${baseUrl()}/models`, { signal: ctl.signal });
    if (!res.ok) throw new Error(`OpenRouter models list: HTTP ${res.status}`);
    const j = await res.json();
    const models = (j.data || []).filter(usable).map(slim).sort((a, b) => a.id.localeCompare(b.id));
    if (!models.length) throw new Error("OpenRouter models list came back empty");
    return { fetched_at: Date.now(), models };
  } finally { clearTimeout(t); }
}

/** { fetched_at, models, stale }. Refreshes when the cache is older than 24 hours. */
export async function getModels({ force = false } = {}) {
  if (!mem) { try { mem = JSON.parse(fs.readFileSync(FILE(), "utf8")); } catch { mem = null; } }
  if (!force && mem && Date.now() - mem.fetched_at < DAY) return { ...mem, stale: false };
  inflight ||= fetchList().finally(() => { inflight = null; });
  try {
    mem = await inflight;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE(), JSON.stringify(mem));
    return { ...mem, stale: false };
  } catch (e) {
    // Old prices are better than no cap check, but say so. With no prices at all, refuse.
    if (mem) return { ...mem, stale: true };
    throw new Error(`Could not load model prices from OpenRouter (${e.message}). Multi model runs need them.`);
  }
}

export async function priceMap() {
  const { models, fetched_at, stale } = await getModels();
  return { byId: new Map(models.map((m) => [m.id, m])), fetched_at, stale };
}

/** USD for one call at list price, no cache discount. */
export const costOf = (m, inputTokens, outputTokens) => inputTokens * m.prompt + outputTokens * m.completion + m.request;
/** The most one call can cost: every input token at the dearest input rate, output at max_tokens. */
export const worstCostOf = (m, inputTokens, maxTokens) => inputTokens * m.prompt_max + maxTokens * m.completion + m.request;
