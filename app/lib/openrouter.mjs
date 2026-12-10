// OpenRouter chat completions client. One attempt per call: retries, fallback and the
// cost caps are decided by the caller (council.mjs), so every attempt is budgeted.
// The key is read from the server .env, sent only in the Authorization header, and
// scrubbed from any error text before it can reach a log, an event or a file.
import { env } from "./env.mjs";

export const baseUrl = () => (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
export const hasKey = () => Boolean(env("OPENROUTER_API_KEY"));

export function scrub(text) {
  const key = env("OPENROUTER_API_KEY");
  let s = String(text ?? "");
  if (key) s = s.split(key).join("[key removed]");
  return s.replace(/sk-or-[A-Za-z0-9_-]{8,}/g, "[key removed]").replace(/Bearer\s+\S+/gi, "Bearer [key removed]");
}

/**
 * kind: "auth"    key, credits or a spend limit on the OpenRouter side: stop the run, a retry cannot help
 *       "model"   bad request or unknown model: skip the retry, go to the fallback model
 *       "empty"   no usable text (often a reasoning model that spent max_tokens thinking): go to the fallback
 *       "retry"   everything else, including timeouts
 * accepted: OpenRouter took the request, so it may be billed even though it failed.
 */
export class ORError extends Error {
  constructor(message, { kind = "retry", status = 0, accepted = false, usage = null } = {}) {
    super(scrub(message));
    this.name = "ORError";
    Object.assign(this, { kind, status, accepted, usage });
  }
}

function kindOf(status) {
  if (status === 401 || status === 402 || status === 403) return "auth";
  if (status === 400 || status === 404 || status === 422) return "model";
  return "retry";
}

const usageOf = (u) => (u ? {
  input_tokens: u.prompt_tokens || 0,
  output_tokens: u.completion_tokens || 0,
  cost_usd: typeof u.cost === "number" ? u.cost : null,
} : null);

/**
 * One chat completion.
 * system: string. messages: [{role, content}]. schema: JSON schema for a structured answer (not streamed).
 * maxPrice: { prompt, completion } in USD per 1M tokens, the dearest provider price to accept.
 * Returns { text, json, model (the model that answered), usage: { input_tokens, output_tokens, cost_usd } }.
 */
export async function chat({ model, system, messages, maxTokens, timeoutMs = 120000, schema = null, schemaName = "answer", onText = null, maxPrice = null }) {
  const key = env("OPENROUTER_API_KEY");
  if (!key) throw new ORError("OPENROUTER_API_KEY is not set in the server .env", { kind: "auth" });
  const stream = !schema;
  const body = {
    model,
    max_tokens: maxTokens,
    stream,
    messages: [
      // The marker lets providers with explicit caching reuse the brain between rounds. Others ignore it.
      { role: "system", content: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] },
      ...messages,
    ],
  };
  if (schema) {
    body.response_format = { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } };
    body.provider = { require_parameters: true };
  }
  // USD per 1M tokens. Providers that charge more than this are skipped, so the cap check holds.
  if (maxPrice) body.provider = { ...body.provider, max_price: maxPrice };

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let accepted = false;
  try {
    let res;
    try {
      res = await fetch(`${baseUrl()}/chat/completions`, {
        method: "POST",
        signal: ctl.signal,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (e) {
      // No answer at all. The request may still have reached a provider, so treat it as possibly billed.
      throw new ORError(ctl.signal.aborted ? `timed out after ${Math.round(timeoutMs / 1000)}s` : `network error: ${e.message}`, { accepted: true });
    }
    if (!res.ok) {
      let msg = "";
      try { const j = JSON.parse(await res.text()); msg = j?.error?.message || ""; } catch { /* not JSON */ }
      throw new ORError(`HTTP ${res.status}${msg ? `: ${msg.slice(0, 200)}` : ""}`, { kind: kindOf(res.status), status: res.status });
    }
    accepted = true;

    if (!stream) {
      const j = await res.json();
      const usage = usageOf(j.usage);
      if (j.error) throw new ORError(`provider error: ${String(j.error.message || "").slice(0, 200)}`, { kind: kindOf(j.error.code), status: j.error.code || 0, accepted, usage });
      const choice = j.choices?.[0] || {};
      const text = typeof choice.message?.content === "string" ? choice.message.content : "";
      if (!text.trim()) throw new ORError(`empty answer (finish_reason ${choice.finish_reason || "unknown"})`, { kind: "empty", accepted, usage });
      if (choice.finish_reason === "length") throw new ORError("answer cut off at max_tokens", { kind: "empty", accepted, usage });
      let parsed;
      try { parsed = JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "")); } catch { throw new ORError("answer was not valid JSON", { kind: "empty", accepted, usage }); }
      return { text, json: parsed, model: j.model || model, usage };
    }

    let text = "", buf = "", usage = null, answered = model, finish = "";
    const dec = new TextDecoder();
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith("data:")) continue; // blank lines and ": OPENROUTER PROCESSING" keep-alives
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          let ev;
          try { ev = JSON.parse(data); } catch { continue; }
          if (ev.usage) usage = usageOf(ev.usage);
          if (ev.model) answered = ev.model;
          if (ev.error) throw new ORError(`provider error mid-stream: ${String(ev.error.message || "").slice(0, 200)}`, { kind: kindOf(ev.error.code), status: ev.error.code || 0, accepted, usage });
          const c = ev.choices?.[0];
          if (c?.finish_reason) finish = c.finish_reason;
          const d = c?.delta?.content;
          if (typeof d === "string" && d) { text += d; onText?.(d); }
        }
      }
    } catch (e) {
      if (e instanceof ORError) { e.usage ||= usage; throw e; }
      throw new ORError(ctl.signal.aborted ? `timed out after ${Math.round(timeoutMs / 1000)}s` : `stream broke: ${e.message}`, { accepted, usage });
    }
    if (!text.trim()) throw new ORError(`empty answer (finish_reason ${finish || "unknown"})`, { kind: "empty", accepted, usage });
    return { text, json: null, model: answered, usage, finish };
  } finally {
    clearTimeout(timer);
  }
}
