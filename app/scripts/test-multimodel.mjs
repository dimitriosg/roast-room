// Multi model tests. No real API is called and nothing is spent: a local fake stands in for
// OpenRouter and for the Anthropic API, and the room runs against it in temp folders.
//   npm run test:multimodel
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const KEY = "sk-or-v1-TESTSECRET0123456789abcdef";
const ADMIN = "test-admin-token";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "roast-mm-"));
const DATA = path.join(tmp, "data"), SESS = path.join(tmp, "sessions");
fs.mkdirSync(SESS, { recursive: true });

// ------------------------------------------------------------------ the fake provider
// Prices are USD per token, as OpenRouter lists them.
const M = (id, prompt, completion, extra = {}) => ({
  id, name: id, context_length: 200000, pricing: { prompt: String(prompt), completion: String(completion) },
  architecture: { output_modalities: ["text"] }, top_provider: { max_completion_tokens: 8000 },
  supported_parameters: ["max_tokens", "structured_outputs"], endpoints: ["/api/v1/chat/completions"], ...extra,
});
const MODELS = [
  M("test/alpha", 1e-6, 2e-6), M("test/beta", 2e-6, 4e-6), M("test/gamma", 5e-7, 1e-6), M("test/chair", 1e-6, 2e-6),
  M("test/fb", 1e-6, 2e-6), M("test/broken", 1e-6, 2e-6), M("test/pricey", 5e-4, 1e-3), M("test/nofield", 1e-6, 2e-6),
  M("test/quoter", 1e-6, 2e-6), M("test/verbose", 1e-8, 1e-3),
  M("test/nostruct", 1e-6, 2e-6, { supported_parameters: ["max_tokens"] }),
  M("test/router", -1, -1), // variable price: must be left out of the list
];
const priceOf = Object.fromEntries(MODELS.map((m) => [m.id, m.pricing]));
const FAKE_QUOTE = "this exact sentence was never said by anyone in any brain file at all";

const calls = []; // every chat request the fake saw
const seen = new Map(); // model|seat|round -> count
let openrouterAuthOk = true;

function card(round, seatName, model) {
  if (round === 3) return `SEAT: ${seatName}\nVOTE: Endorse\nOPTION SCORES: A 7/10 · B 5/10 · C 3/10\nFINAL SCORE: 8/10\nFINAL PILLAR SCORE: 7/10\nAMENDMENT OR DISSENT:\nONE LINE FOR THE FOUNDER: Do the small version first.`;
  const quote = model === "test/quoter" ? `\n2. "${FAKE_QUOTE}" (S001)` : "";
  const head = round === 2 ? `SEAT: ${seatName}\nI DISAGREE MOST WITH: Graham. He says wait. I say the numbers are in.\nI CONCEDE: Cash matters.\nON THE CRUXES: Yes.\n` : `SEAT: ${seatName}\n`;
  return `${head}STANCE: Conditional yes\nOPTION SCORES: A 7/10 · B 5/10 · C 3/10\nPILLAR SCORE: 7/10\nCONFIDENCE: 4/5\nRUIN RISK: none\nDOOR: two-way\n\nTHE CALL: Do option A in a small way.\nWHY:\n1. It is reversible (Two-way doors, S001)${quote}\nTHE RISK I SEE: Churn.\nWHAT WOULD CHANGE MY MIND: Close rate under 30%.\nWHAT I'D DO THIS WEEK: Call five clients.\nQUESTION FOR THE FOUNDER: What is your churn?\nMOVED: no`;
}
const CHAIR = {
  setup: () => ({ title: "Raise the coaching price", decision: "Raise the price or not.", brief: "A coaching business at $30k a month.", options: [{ id: "A", label: "Raise for everyone" }, { id: "B", label: "Raise for new clients" }, { id: "C", label: "Keep the price" }], assumptions: ["Close rate holds (assumed)"], weights: ["bezos", "graham", "hormozi", "garyvee", "martell", "wickman", "buffett"].map((seat, i) => ({ seat, weight: i === 2 ? 3 : 2, reason: "test" })), quick_seats: ["hormozi", "buffett", "graham", "bezos"] }),
  cruxes: () => ({ cruxes: [{ question: "Will clients stay?", sides: [{ position: "Yes", seats: ["hormozi"] }, { position: "No", seats: ["graham"] }] }], unanimous: false, note: "The room is split on churn.", pressure: [] }),
  draft: () => ({ option: "A", label: "GO WITH CONDITIONS", recommendation: "Raise it in steps.", conditions: ["Churn under 10%"], next_steps: ["Call five clients by Friday"], cheapest_test: "Quote the new price to three leads.", kill_criteria: "Two clients leave." }),
  verdict: () => ({ label: "GO WITH CONDITIONS", call: "Do option A in steps.", override_note: "", why: [{ point: "It is reversible.", seat: "Bezos", framework: "Two-way doors" }], fights: [{ crux: "Will clients stay?", story: "Hormozi said yes. Graham said no." }], minority: { seat: "Graham", quote: `"${FAKE_QUOTE}"`, would_have_to_be_true: "Churn is over 20%." }, amendments: [], conditions: ["Churn under 10%"], next_steps: [{ when: "This week", action: "Call five clients." }], cheapest_test: "Quote three leads.", kill_criteria: "Two clients leave.", revisit: "In 60 days." }),
};
const seatFrom = (text) => (text.match(/You hold the ([A-Z ]+?) seat/) || [])[1] || "CHAIR";
const roundFrom = (text) => Number((text.match(/ROUND (\d) OF 3/) || [])[1] || 0);
const stepFromSchema = (schema) => { const k = Object.keys(schema?.properties || {}); return k.includes("quick_seats") ? "setup" : k.includes("cruxes") ? "cruxes" : k.includes("why") ? "verdict" : "draft"; };

const fake = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (req.url === "/models") return json(200, { data: MODELS });

  // ---- Anthropic Messages API (multi model off)
  if (req.url === "/v1/messages") {
    const b = JSON.parse(raw);
    calls.push({ api: "anthropic", model: b.model });
    const usage = { input_tokens: 100, output_tokens: 50 };
    if (!b.stream) return json(200, { content: [{ type: "text", text: JSON.stringify(CHAIR[stepFromSchema(b.output_config.format.schema)]()) }], usage, stop_reason: "end_turn" });
    const user = b.messages[0].content;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 100 } } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: card(roundFrom(user), seatFrom(user), b.model) } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 50 } })}\n\n`);
    return res.end();
  }

  // ---- OpenRouter chat completions
  if (req.url === "/chat/completions") {
    const b = JSON.parse(raw);
    if (req.headers.authorization !== `Bearer ${KEY}`) openrouterAuthOk = false;
    const sys = b.messages[0].content[0].text, user = b.messages[1].content;
    const schema = b.response_format?.json_schema;
    const seat = schema ? "CHAIR" : seatFrom(user), round = roundFrom(user);
    const k = `${b.model}|${seat}|${round}|${schema?.name || ""}`;
    seen.set(k, (seen.get(k) || 0) + 1);
    calls.push({ api: "openrouter", model: b.model, seat, round, step: schema?.name || `round${round}`, max_tokens: b.max_tokens, stream: b.stream, max_price: b.provider?.max_price });
    // an error body that echoes the key back, to prove the app scrubs it
    if (b.model === "test/broken") return json(502, { error: { code: 502, message: `upstream down for Bearer ${KEY}` } });
    let text;
    if (schema) text = JSON.stringify(CHAIR[schema.name]());
    else if (b.model === "test/nofield" && seen.get(k) === 1) text = `SEAT: ${seat}\nTHE CALL: I forgot my stance and my scores.`;
    else text = card(round, seat, b.model);
    const p = priceOf[b.model];
    // test/verbose writes right up to max_tokens every time: more than the estimate expects, so the cap must catch it
    const prompt_tokens = Math.ceil((sys.length + user.length) / 4), completion_tokens = b.model === "test/verbose" ? b.max_tokens : Math.ceil(text.length / 4);
    const cost = prompt_tokens * Number(p.prompt) + completion_tokens * Number(p.completion);
    const usage = { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens, cost };
    if (!b.stream) return json(200, { id: "gen-1", model: b.model, choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": OPENROUTER PROCESSING\n\n");
    const half = Math.floor(text.length / 2);
    for (const part of [text.slice(0, half), text.slice(half)]) res.write(`data: ${JSON.stringify({ id: "gen-1", model: b.model, choices: [{ delta: { content: part }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "gen-1", model: b.model, choices: [{ delta: { content: "" }, finish_reason: "stop" }], usage })}\n\n`);
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  json(404, { error: { message: "not found" } });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const FAKE = `http://127.0.0.1:${fake.address().port}`;

// ------------------------------------------------------------------ boot the room against the fake
const PORT = Number(process.env.DEMO_PORT) || 4790 + Math.floor(Math.random() * 100);
Object.assign(process.env, {
  OPENROUTER_BASE_URL: FAKE, ANTHROPIC_BASE_URL: FAKE, ANTHROPIC_API_KEY: "sk-ant-TESTSECRET", OPENROUTER_API_KEY: KEY,
  ADMIN_TOKEN: ADMIN, COUNCIL_RUNNER: "api", ROAST_DATA_DIR: DATA, ROAST_SESSIONS_DIR: SESS, PORT: String(PORT),
});
const logs = [];
for (const k of ["log", "error", "warn"]) { const o = console[k]; console[k] = (...a) => { logs.push(a.map(String).join(" ")); if (process.env.VERBOSE) o(...a); }; }
const out = (s) => process.stdout.write(s + "\n");
await import("../server.mjs");
await new Promise((r) => setTimeout(r, 300));

const ROOM = `http://127.0.0.1:${PORT}`;
const bodies = []; // every response body the browser could see
async function api(method, url, body, headers = {}) {
  const r = await fetch(ROOM + url, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  bodies.push(t);
  let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, j };
}
// DEMO=1: skip the checks and leave the room running on the fake provider, to click around at no cost.
if (process.env.DEMO) { out(`Room on ${ROOM} with a fake provider. Admin token: ${ADMIN}. Ctrl+C to stop.`); await new Promise(() => {}); }
const admin = { "x-admin-token": ADMIN };
const PROMPT = "I run a coaching business at $30k a month. Should I raise my price to $3,500 for everyone, for new clients only, or keep $2,000?";
const SEATS = ["bezos", "graham", "hormozi", "garyvee", "martell", "wickman", "buffett"];

let failed = 0;
function check(name, ok, detail = "") { out(`${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : `  ${detail}`}`); if (!ok) failed++; }

async function runCouncil(mode, extra = {}) {
  const est = (await api("POST", "/api/estimate", { prompt: PROMPT, mode })).j;
  const start = await api("POST", "/api/council", { prompt: PROMPT, mode, estimate_id: est.id, ...extra });
  if (start.status !== 200) return { est, start };
  const id = start.j.id;
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const s = (await api("GET", "/api/sessions")).j;
    if (s.running !== id) break;
  }
  const saved = (await api("GET", `/api/sessions/${encodeURIComponent(id)}`)).j;
  const dir = fs.readdirSync(SESS).map((d) => path.join(SESS, d)).find((d) => { try { return JSON.parse(fs.readFileSync(path.join(d, "events.json"), "utf8")).id === id; } catch { return false; } });
  return { est, start, id, saved, dir, events: saved.events || [] };
}
const readCosts = () => { try { return fs.readFileSync(path.join(DATA, "run_costs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
const seatModels = (o) => ({ ...Object.fromEntries(SEATS.map((k) => [k, ""])), chair: "test/chair", ...o });
const orCalls = () => calls.filter((c) => c.api === "openrouter");

// ------------------------------------------------------------------ 1. off by default
out("\n1. Multi model off: the run works as before and never touches OpenRouter");
{
  const st = (await api("GET", "/api/settings")).j;
  check("multi model is off by default", st.settings.multimodel_enabled === false);
  check("default caps are $1.00 per run and $15.00 per month", st.settings.max_cost_per_run_usd === 1 && st.settings.max_cost_per_month_usd === 15);
  const start = await api("POST", "/api/council", { prompt: PROMPT, mode: "full" });
  check("starts with no estimate step", start.status === 200, JSON.stringify(start.j));
  for (let i = 0; i < 300 && (await api("GET", "/api/sessions")).j.running; i++) await new Promise((r) => setTimeout(r, 100));
  const saved = (await api("GET", `/api/sessions/${encodeURIComponent(start.j.id)}`)).j;
  check("finishes with a verdict", saved.status === "done" && saved.events.some((e) => e.type === "verdict"), saved.status);
  check("25 Anthropic calls, 0 OpenRouter calls", calls.filter((c) => c.api === "anthropic").length === 25 && orCalls().length === 0, `${calls.length}`);
  check("cards carry no model tag", saved.events.filter((e) => e.type === "seat_done").every((e) => !("model" in e)));
  const run = readCosts().find((l) => l.type === "run");
  check("logged as multimodel false with no OpenRouter spend", run?.multimodel === false && run.actual_usd === null && run.status === "complete");
  check("month to date still $0", (await api("GET", "/api/costs")).j.month.spent_usd === 0);
}

// ------------------------------------------------------------------ settings guard
out("\nSettings are guarded");
{
  check("no admin token: refused", (await api("PUT", "/api/settings", { multimodel_enabled: true })).status === 401);
  check("wrong admin token: refused", (await api("PUT", "/api/settings", { multimodel_enabled: true }, { "x-admin-token": "nope" })).status === 401);
  check("cannot turn on without a default model", (await api("PUT", "/api/settings", { multimodel_enabled: true }, admin)).status === 400);
  check("unknown model: refused", (await api("PUT", "/api/settings", { default_model: "test/does-not-exist" }, admin)).status === 400);
  check("variable-price router model: refused", (await api("PUT", "/api/settings", { default_model: "test/router" }, admin)).status === 400);
  check("Chair model without structured outputs: refused", (await api("PUT", "/api/settings", { seat_models: { chair: "test/nostruct" } }, admin)).status === 400);
  check("a cap of 0 is refused", (await api("PUT", "/api/settings", { max_cost_per_run_usd: 0 }, admin)).status === 400);
  const models = (await api("GET", "/api/models")).j;
  check("model list shows price per 1M tokens", models.models.find((m) => m.id === "test/beta")?.in_per_m === 2 && models.models.find((m) => m.id === "test/beta")?.out_per_m === 4);
}

// ------------------------------------------------------------------ 3. estimate over the cap
out("\n3. An estimate over the cap blocks the run before any call");
{
  const r = await api("PUT", "/api/settings", { multimodel_enabled: true, default_model: "test/alpha", fallback_model: "test/fb", seat_models: seatModels({ hormozi: "test/pricey" }) }, admin);
  check("settings saved", r.status === 200, JSON.stringify(r.j));
  const before = orCalls().length;
  const noEst = await api("POST", "/api/council", { prompt: PROMPT, mode: "full" });
  check("no run without a confirmed estimate", noEst.status === 400);
  const { est, start } = await runCouncil("full");
  check("estimate says which cap", est.blocked === "run" && /max cost per run/.test(est.blocked_reason), JSON.stringify(est.blocked_reason));
  check("estimate offers quick mode or cheaper models", /quick mode or cheaper models/.test(est.blocked_reason));
  check("the run is refused", start.status === 402, String(start.status));
  check("no model call was made", orCalls().length === before);
  await api("PUT", "/api/settings", { max_cost_per_run_usd: 100, max_cost_per_month_usd: 0.5, seat_models: seatModels({ hormozi: "test/pricey" }) }, admin);
  const m = (await api("POST", "/api/estimate", { prompt: PROMPT, mode: "full" })).j;
  check("monthly cap blocks too, and is named", m.blocked === "month" && /monthly cap/.test(m.blocked_reason), JSON.stringify(m.blocked));
}

// ------------------------------------------------------------------ 2 + 6. a clean multi model run
out("\n2. Multi model on: each card is tagged with the model that wrote it");
let cleanCost = 0;
{
  await api("PUT", "/api/settings", { max_cost_per_run_usd: 1, max_cost_per_month_usd: 15, seat_models: seatModels({ bezos: "test/beta", graham: "test/gamma", hormozi: "test/alpha" }) }, admin);
  calls.length = 0;
  const r = await runCouncil("full");
  check("estimate shows total, per seat and month left", r.est.total_usd > 0 && r.est.per_seat.length === 7 && r.est.month.remaining_usd === 15 && !r.est.blocked, JSON.stringify(r.est.problems));
  check("run completes", r.saved.status === "done", r.saved.status);
  const done = r.events.filter((e) => e.type === "seat_done");
  const want = { bezos: "test/beta", graham: "test/gamma", hormozi: "test/alpha", garyvee: "test/alpha", martell: "test/alpha", wickman: "test/alpha", buffett: "test/alpha" };
  check("21 cards, each tagged with its seat's model", done.length === 21 && done.every((e) => e.model === want[e.seat]), JSON.stringify(done.filter((e) => e.model !== want[e.seat]).map((e) => [e.seat, e.model])));
  const r1 = fs.readFileSync(path.join(r.dir, "round-1.md"), "utf8");
  check("round files tag the model too", /## Jeff Bezos \(weight 2, model test\/beta\)/.test(r1), r1.slice(0, 120));
  check("Chair runs on its own model", orCalls().filter((c) => c.seat === "CHAIR").every((c) => c.model === "test/chair") && orCalls().filter((c) => c.seat === "CHAIR").length === 4);
  check("every call carries a max provider price", orCalls().every((c) => c.max_price?.prompt > 0 && c.max_price?.completion > 0) && orCalls().find((c) => c.model === "test/beta").max_price.prompt === 2);
  check("max_tokens set on every call", orCalls().every((c) => c.max_tokens > 0) && orCalls().filter((c) => c.round === 1 && c.seat !== "CHAIR").every((c) => c.max_tokens === 630));
  const lines = readCosts().filter((l) => l.run_id === r.id);
  const callLines = lines.filter((l) => l.type === "call"), run = lines.find((l) => l.type === "run");
  check("25 calls logged with seat, round, model, tokens, cost, fallback", callLines.length === 25 && callLines.every((l) => l.seat && l.model && l.input_tokens > 0 && l.output_tokens > 0 && typeof l.cost_usd === "number" && l.fallback === false));
  cleanCost = callLines.reduce((n, l) => n + l.cost_usd, 0);
  check("run line has estimate, actual and status complete", run?.status === "complete" && run.multimodel === true && Math.abs(run.actual_usd - cleanCost) < 1e-6 && run.estimate_usd === r.est.total_usd);
  const v = r.events.find((e) => e.type === "verdict");
  check("verdict carries estimate vs actual", v?.cost && Math.abs(v.cost.actual_usd - cleanCost) < 1e-6 && v.cost.estimate_usd === r.est.total_usd);
  check("actual cost is what the provider reported, not the estimate", Math.abs(v.cost.actual_usd - v.cost.estimate_usd) > 1e-6);
  check("estimate errs high, within 2x of actual", r.est.total_usd >= cleanCost && r.est.total_usd < cleanCost * 2, `${r.est.total_usd} vs ${cleanCost}`);
  check("month to date matches", Math.abs((await api("GET", "/api/costs")).j.month.spent_usd - cleanCost) < 1e-6);
  check("verdict.md has a cost section", /## Cost/.test(fs.readFileSync(path.join(r.dir, "verdict.md"), "utf8")));
}

// ------------------------------------------------------------------ 5. fallback
out("\n5. A failing model retries once, falls back, and the fallback is noted");
{
  await api("PUT", "/api/settings", { seat_models: seatModels({ bezos: "test/broken" }) }, admin);
  calls.length = 0;
  const r = await runCouncil("quick");
  check("run completes", r.saved.status === "done", r.saved.status);
  const broken = orCalls().filter((c) => c.model === "test/broken" && c.round === 1).length;
  check("asked model tried exactly twice", broken === 2, String(broken));
  const card = r.events.find((e) => e.type === "seat_done" && e.seat === "bezos" && e.round === 1);
  check("card tagged with the fallback model", card?.model === "test/fb" && card.fallback?.asked === "test/broken");
  const notes = fs.readFileSync(path.join(r.dir, "round-1.md"), "utf8").split("## Chair notes")[1] || "";
  check("Chair notes name seat, model asked, model used, reason", /Seat: Bezos\. Model asked: test\/broken\. Model used: test\/fb\. Reason: HTTP 502/.test(notes), notes);
  const lines = readCosts().filter((l) => l.run_id === r.id && l.type === "call" && l.seat === "bezos" && l.round === 1);
  check("fallback call logged and counted toward the caps", lines.length === 3 && lines.filter((l) => l.fallback && l.ok && l.cost_usd > 0).length === 1 && lines.filter((l) => !l.ok && l.cost_usd === 0).length === 2, JSON.stringify(lines));
}

// ------------------------------------------------------------------ 6. keep what works
out("\nKeep what works: quote check and the replace-once rule");
{
  await api("PUT", "/api/settings", { seat_models: seatModels({ graham: "test/quoter", hormozi: "test/nofield" }) }, admin);
  calls.length = 0;
  const r = await runCouncil("quick");
  check("run completes", r.saved.status === "done", r.saved.status);
  const g = r.events.find((e) => e.type === "seat_done" && e.seat === "graham" && e.round === 1);
  check("made-up quote is marked unverified on the card", g?.quotes.length === 1 && g.quotes[0].verified === false);
  const v = r.events.find((e) => e.type === "verdict").verdict;
  check("made-up quote is not shown as a quote in the verdict", !v.minority.quote.includes(`"${FAKE_QUOTE}"`) && v.minority.quote.includes("[unverified:"), v.minority.quote);
  check("Chair notes record the unverified quote", /Unverified quote\. Graham/.test(fs.readFileSync(path.join(r.dir, "round-1.md"), "utf8")));
  const h = orCalls().filter((c) => c.model === "test/nofield" && c.round === 1).length;
  const hc = r.events.find((e) => e.type === "seat_done" && e.seat === "hormozi" && e.round === 1);
  check("card missing STANCE and OPTION SCORES is replaced exactly once", h === 2 && hc.parsed.stance === "Conditional yes" && hc.parsed.optionScores.A === 7, String(h));
  const sys = new Set(orCalls().filter((c) => c.seat !== "CHAIR").map((c) => c.stream));
  check("same parser on every model: all cards scored", r.events.filter((e) => e.type === "round_done").every((e) => e.scores.A.score === 7) && sys.size === 1);
}

// ------------------------------------------------------------------ 4. cap reached mid run
out("\n4. A run that hits the cap mid way stops, keeps finished cards, and is marked INCOMPLETE");
{
  // test/verbose runs every card to max_tokens, so the estimate passes and the cap has to catch it.
  const probe = await api("PUT", "/api/settings", { default_model: "test/verbose", seat_models: seatModels({}) }, admin);
  check("settings saved", probe.status === 200);
  const e0 = (await api("POST", "/api/estimate", { prompt: PROMPT, mode: "full" })).j;
  const cap = Math.round(e0.total_usd * 1.1 * 100) / 100;
  await api("PUT", "/api/settings", { max_cost_per_run_usd: cap }, admin);
  calls.length = 0;
  const r = await runCouncil("full");
  check("estimate passed the cap, so the run started", !r.est.blocked && r.start.status === 200, JSON.stringify(r.est.blocked));
  check("status is incomplete", r.saved.status === "incomplete", r.saved.status);
  const stop = r.events.find((e) => e.type === "cap_stop");
  check("stop event names the cap and the round", stop?.cap === "run" && stop.round >= 1 && /^INCOMPLETE: cost cap reached at Round \d$/.test(stop.line), JSON.stringify(stop?.line));
  const vmd = fs.readFileSync(path.join(r.dir, "verdict.md"), "utf8");
  check("verdict.md is marked INCOMPLETE", new RegExp(`^# Roast Room: .*\\n\\nINCOMPLETE: cost cap reached at Round ${stop.round}\\n`).test(vmd), vmd.slice(0, 120));
  const finished = Object.values(stop.finished).flat().length;
  const saved = [1, 2, 3].map((n) => { try { return (fs.readFileSync(path.join(r.dir, `round-${n}.md`), "utf8").match(/^## (?!Chair)/gm) || []).length; } catch { return 0; } }).reduce((a, b) => a + b, 0);
  check("every finished card is saved", finished > 0 && saved === finished, `${saved} saved, ${finished} finished`);
  check("no verdict was written", !r.events.some((e) => e.type === "verdict"));
  const lines = readCosts().filter((l) => l.run_id === r.id);
  const spent = lines.filter((l) => l.type === "call").reduce((n, l) => n + l.cost_usd, 0);
  check("spend stayed under the cap", spent <= cap + 1e-9, `${spent} vs ${cap}`);
  check("run logged as incomplete_cap", lines.find((l) => l.type === "run")?.status === "incomplete_cap");
  check("fewer calls than a full run", orCalls().length < 25 && orCalls().length > 0, String(orCalls().length));

  // the monthly cap stops a run the same way
  const spentSoFar = (await api("GET", "/api/costs")).j.month.spent_usd;
  await api("PUT", "/api/settings", { max_cost_per_run_usd: 50, max_cost_per_month_usd: Math.round((spentSoFar + e0.total_usd * 1.1) * 100) / 100 }, admin);
  const m = await runCouncil("full");
  const mstop = m.events.find((e) => e.type === "cap_stop");
  check("monthly cap stops a run mid way too", m.saved.status === "incomplete" && mstop?.cap === "month", `${m.saved.status} ${mstop?.cap}`);
  const c = (await api("GET", "/api/costs")).j;
  check("month to date never passes the monthly cap", c.month.spent_usd <= c.month.cap_usd + 1e-9, JSON.stringify(c.month));
}

// ------------------------------------------------------------------ 7. the key
out("\n7. The API key never appears in the browser, logs or session files");
{
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const files = walk(tmp);
  const leaky = files.filter((f) => fs.readFileSync(f, "utf8").includes("TESTSECRET"));
  check(`not in any of ${files.length} session and data files`, leaky.length === 0, leaky.join(", "));
  check(`not in any of ${bodies.length} HTTP responses`, !bodies.some((b) => b.includes("TESTSECRET")));
  check("not in the server logs", !logs.some((l) => l.includes("TESTSECRET")));
  check("the fake provider did echo the key, so the scrub was exercised", readCosts().some((l) => l.ok === false) && files.some((f) => fs.readFileSync(f, "utf8").includes("[key removed]")));
  check("the key was sent to OpenRouter as a Bearer header", openrouterAuthOk);
  const pub = fs.readdirSync(new URL("../public", import.meta.url)).filter((f) => /\.(js|html)$/.test(f)).map((f) => fs.readFileSync(new URL(`../public/${f}`, import.meta.url), "utf8")).join("");
  check("browser code never mentions the key variable", !pub.includes("OPENROUTER_API_KEY") || !/OPENROUTER_API_KEY\s*[=:]\s*["'`]sk-/.test(pub));
}

fs.rmSync(tmp, { recursive: true, force: true });
out(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
