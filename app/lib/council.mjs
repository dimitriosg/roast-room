import fs from "node:fs";
import path from "node:path";
import { SEATS, byKey, systemFor, parseCard, checkQuotes } from "./seats.mjs";
import * as ai from "./anthropic.mjs";
import { S } from "./anthropic.mjs";
import { SESSIONS_DIR } from "./env.mjs";
import * as or from "./openrouter.mjs";
import { ORError } from "./openrouter.mjs";
import { modelFor } from "./settings.mjs";
import { costOf, worstCostOf } from "./pricing.mjs";
import { newLedger, CapError, round6 } from "./budget.mjs";

export const MODELS = {
  seat: process.env.SEAT_MODEL || "claude-sonnet-5-5",
  chair: process.env.CHAIR_MODEL || "claude-opus-5-5",
};

const CHAIR_SYSTEM = `You are the Chair of a Roast Room council: seven simulated advisors built from the public work of Jeff Bezos (strategy and decisions), Paul Graham (product and startups), Alex Hormozi (offers, pricing, and sales), Gary Vaynerchuk (marketing and attention), Dan Martell (people, hiring, and founder time), Gino Wickman (operations and scaling), and Warren Buffett (money and capital).
You never argue a side and never add your own pillar. You run the room, keep score, and write in plain English: short sentences, no em dashes, no hype, no tee-ups like "here's the thing", no filler. Seat keys (for key fields only): bezos, graham, hormozi, garyvee, martell, wickman, buffett. Whenever you write a seat's name in prose or in a seat field, use its display name: Bezos, Graham, Hormozi, Gary V, Martell, Wickman, Buffett.`;

// Word limits per round (the prompts quote them) and the token budgets derived from them.
export const SEAT_WORDS = { 1: 300, 2: 280, 3: 140 };
const TOKENS_PER_WORD = 1.4;
// Multi model: max_tokens is the round's limit plus a margin, so no model can run long.
const seatMaxTokens = (round) => Math.ceil(SEAT_WORDS[round] * TOKENS_PER_WORD * 1.5);
// Chair steps have no word limit. `expect` is the usual size of the JSON answer, for the estimate.
const CHAIR_STEPS = { setup: { max: 3000, expect: 700 }, cruxes: { max: 3000, expect: 700 }, draft: { max: 3000, expect: 600 }, verdict: { max: 5000, expect: 1600 } };
// Tokenizers differ by model. Estimates use a typical ratio; the cap check uses a pessimistic one.
const estTokens = (chars) => Math.ceil(chars / 3.5);
const worstTokens = (chars) => Math.ceil(chars / 2.5);

export const DISCLAIMER = "Simulated advisors built from each person's public work. They are not the people and do not speak for them.";

// ---------------------------------------------------------------- sessions
const sessions = new Map();
export const getSession = (id) => sessions.get(id);

function slugify(t) {
  return (t || "council").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "council";
}

function newSession(prompt, mode) {
  const id = `${new Date().toISOString().slice(0, 10)}-${Date.now().toString(36)}`;
  const s = { id, prompt, mode, status: "running", events: [], subs: new Set(), started: Date.now(), state: {} };
  sessions.set(id, s);
  return s;
}

function emit(s, type, data = {}) {
  const ev = { type, t: Date.now() - s.started, ...data };
  // text deltas are streamed live but not stored one by one; the final card is stored
  if (type !== "delta") s.events.push(ev);
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of s.subs) res.write(line);
}

export function subscribe(s, res) {
  for (const ev of s.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  if (s.status !== "running") { res.write(`data: ${JSON.stringify({ type: "end" })}\n\n`); return; }
  s.subs.add(res);
  res.on("close", () => s.subs.delete(res));
}

// ---------------------------------------------------------------- prompts
function briefBlock(st) {
  const opts = st.options.map((o) => `(${o.id}) ${o.label}`).join("\n");
  return `THE DECISION: ${st.decision}\n\nOPTIONS:\n${opts}\n\n${st.brief}\n\nAssumptions the Chair made (marked as assumed; challenge them if they matter):\n${st.assumptions.map((a) => `- ${a}`).join("\n")}`;
}
const optLine = (st) => st.options.map((o) => `${o.id} n/10`).join(" · ");

function round1Prompt(st, seat) {
  const w = st.weights[seat.key];
  return `ROAST ROOM COUNCIL, ROUND 1 OF 3: OPENING POSITION

You hold the ${seat.short.toUpperCase()} seat (${seat.pillar}).

THE BRIEF
${briefBlock(st)}

Your weight on this decision: ${w.weight}/3 (${w.reason}).

Answer in your seat's voice, first person, plain text, under ${SEAT_WORDS[1]} words, in exactly this shape:

SEAT: ${seat.short.toUpperCase()} (${seat.pillar})
STANCE: Strong yes | Yes | Conditional yes | No | Strong no   (on the option you recommend)
OPTION SCORES: ${optLine(st)}
PILLAR SCORE: n/10   (${seat.dimension}: the option you recommend, judged on your pillar alone)
CONFIDENCE: n/5
RUIN RISK: none | possible | likely
DOOR: one-way | two-way

THE CALL: one sentence, naming the option or a variant.
WHY:
1. argument, naming the framework or principle you used and its source id, e.g. (Value Equation, S014)
2. ...
3. ...
THE RISK I SEE: the single biggest thing that goes wrong.
WHAT WOULD CHANGE MY MIND: a concrete fact or number.
WHAT I'D DO THIS WEEK: one action.
QUESTION FOR THE FOUNDER: the one question you would ask before signing off.

Rules: argue from your pillar first. Use real numbers when the brief has them, and say which numbers you are assuming. Quote only verbatim lines from your brain, with the source id. Do not hedge to sound balanced; the Chair balances the council.`;
}

function cardsBlock(st, round) {
  return st.seats.map((k) => `### ${byKey[k].short} (weight ${st.weights[k].weight})\n${st.cards[round][k]?.text || "(no card)"}`).join("\n\n");
}

function round2Prompt(st, seat) {
  const cr = st.cruxes.map((c, i) => `${i + 1}. ${c.question} (${c.sides.map((x) => `${x.position}: ${x.seats.map((k) => byKey[k]?.short || k).join(", ")}`).join("; ")})`).join("\n");
  const push = st.pressure?.[seat.key] ? `\nFor you specifically: ${st.pressure[seat.key]}\n` : "";
  return `ROAST ROOM COUNCIL, ROUND 2 OF 3: DEBATE

You hold the ${seat.short.toUpperCase()} seat.

THE BRIEF
${briefBlock(st)}

ROUND 1, EVERY SEAT'S CARD
${cardsBlock(st, 1)}

THE CRUXES THE CHAIR SEES
${cr}
${push}
Answer in your seat's voice, first person, plain text, under ${SEAT_WORDS[2]} words, in exactly this shape:

SEAT: ${seat.short.toUpperCase()}
I DISAGREE MOST WITH: [seat name]. Their argument, in one line, then your rebuttal using your frameworks.
I CONCEDE: the strongest point another seat made against you, and what it changes. "Nothing" only if you can say why their best point fails.
ON THE CRUXES: your answer to each crux, one or two lines each.
STANCE: ...
OPTION SCORES: ${optLine(st)}
PILLAR SCORE: n/10
CONFIDENCE: n/5
RUIN RISK: none | possible | likely
MOVED: no | yes, from X to Y, because ...
MY CONDITIONS FOR YES: up to three, concrete and checkable (a number, a date, a test result).

Rules: engage the actual arguments on the table. Move only for a better argument, never to be agreeable. If everyone agrees with you, attack the weakest part of your own case.`;
}

function round3Prompt(st, seat) {
  const d = st.draft;
  return `ROAST ROOM COUNCIL, ROUND 3 OF 3: VOTE ON THE DRAFT RESOLUTION

You hold the ${seat.short.toUpperCase()} seat.

THE BRIEF
${briefBlock(st)}

YOUR ROUND 2 CARD
${st.cards[2][seat.key]?.text || ""}

THE CHAIR'S DRAFT RESOLUTION
Recommendation: ${d.label} on option ${d.option}. ${d.recommendation}
Conditions:
${d.conditions.map((c) => `- ${c}`).join("\n")}
Next steps:
${d.next_steps.map((c) => `- ${c}`).join("\n")}
Cheapest test: ${d.cheapest_test}
Kill criteria: ${d.kill_criteria}

Answer in your seat's voice, first person, under ${SEAT_WORDS[3]} words, in exactly this shape:

SEAT: ${seat.short.toUpperCase()}
VOTE: Endorse | Endorse with amendment | Dissent
OPTION SCORES: ${optLine(st)}   (given the resolution's conditions)
FINAL SCORE: n/10   (your support for the draft resolution as written)
FINAL PILLAR SCORE: n/10
AMENDMENT OR DISSENT: one or two sentences. Blank if you endorse.
ONE LINE FOR THE FOUNDER: the thing from your pillar they must not forget.`;
}

// ---------------------------------------------------------------- scoring
export function optionScores(st, round) {
  const out = {};
  for (const o of st.options) {
    let num = 0, den = 0;
    const parts = [];
    for (const k of st.seats) {
      const v = st.cards[round][k]?.parsed.optionScores[o.id];
      const w = st.weights[k].weight;
      if (typeof v === "number") { num += w * v; den += w; parts.push(`${w}x${v}`); }
    }
    out[o.id] = { score: den ? Math.round((num / den) * 10) / 10 : null, math: den ? `(${parts.join(" + ")}) / ${den}` : "" };
  }
  return out;
}

function bandFor(score) {
  if (score == null) return "RESHAPE";
  if (score >= 7.5) return "GO";
  if (score >= 6) return "GO WITH CONDITIONS";
  if (score >= 4.5) return "RESHAPE";
  return "DON'T DO IT";
}

// ---------------------------------------------------------------- chair calls
function chairSetupReq(st) {
  const schema = S.obj({
    title: S.str,
    decision: S.str,
    brief: S.str,
    options: S.arr(S.obj({ id: S.enum("A", "B", "C", "D"), label: S.str })),
    assumptions: S.arr(S.str),
    weights: S.arr(S.obj({ seat: S.enum(...SEATS.map((s) => s.key)), weight: S.int, reason: S.str })),
    quick_seats: S.arr(S.enum(...SEATS.map((s) => s.key))),
  });
  return {
    step: "setup", schema, maxTokens: CHAIR_STEPS.setup.max,
    prompt: `A founder brought this to the council:

"""${st.prompt}"""

Set up the room.
- title: the decision in 3 to 7 words.
- decision: one line.
- options: 2 to 4 options with ids A, B, C (D only if truly needed). Always include "don't do it" or "keep doing what you do now", and the obvious smaller version if the founder brought one big idea.
- brief: under 200 words covering the business, resources, what success looks like, and the founder's lean, using only what the founder said. Do not invent facts.
- assumptions: any number or fact you had to assume to make the brief usable, each one line. Keep it to what matters.
- weights: one entry for every seat, weight 1 to 3 (3 = the decision lives in this pillar, 2 = materially affected, 1 = touched at the edges). Exactly one or two seats at 3. Reason in one line.
- quick_seats: the four seats for a quick council: the two highest-weight seats, Buffett or Bezos as the downside check (whichever is not already in), and the seat most likely to disagree with the others.`,
  };
}

function chairCruxesReq(st) {
  const schema = S.obj({
    cruxes: S.arr(S.obj({ question: S.str, sides: S.arr(S.obj({ position: S.str, seats: S.arr(S.enum(...SEATS.map((s) => s.key))) })) })),
    unanimous: S.bool,
    note: S.str,
    pressure: S.arr(S.obj({ seat: S.enum(...SEATS.map((s) => s.key)), ask: S.str })),
  });
  return {
    step: "cruxes", schema, maxTokens: CHAIR_STEPS.cruxes.max,
    prompt: `${briefBlock(st)}

ROUND 1 CARDS
${cardsBlock(st, 1)}

Name the one to three cruxes: the underlying disagreements that explain why seats split (a fact, a number, or a value such as speed versus safety), with the seats on each side.
Unanimity check: if every seat's top option is the same and their scores for it sit within 1 point, set unanimous true, make the strongest unargued alternative a crux, and say which seats whose pillars are most at risk must argue it at full strength.
note: one or two plain sentences for the founder on what the room is fighting about.
pressure: for each seat that holds a minority view, or that the unanimity check names, one sentence telling it exactly which argument it must answer in Round 2. Leave others out.`,
  };
}

function chairDraftReq(st, interim) {
  const schema = S.obj({
    option: S.str,
    label: S.enum("GO", "GO WITH CONDITIONS", "RESHAPE", "WAIT", "DON'T DO IT"),
    recommendation: S.str,
    conditions: S.arr(S.str),
    next_steps: S.arr(S.str),
    cheapest_test: S.str,
    kill_criteria: S.str,
  });
  return {
    step: "draft", schema, maxTokens: CHAIR_STEPS.draft.max,
    prompt: `${briefBlock(st)}

ROUND 2 CARDS (the debate)
${cardsBlock(st, 2)}

Interim weighted option scores: ${JSON.stringify(Object.fromEntries(Object.entries(interim).map(([k, v]) => [k, v.score])))}
Band rule: 7.5+ GO, 6.0 to 7.4 GO WITH CONDITIONS, 4.5 to 5.9 RESHAPE, under 4.5 DON'T DO IT. Use WAIT when the top option is good but depends on a prerequisite not met yet. Overrides: any seat at RUIN RISK likely caps at RESHAPE until a mitigation it endorsed is in the conditions.

Write the draft resolution. Weigh arguments, not headcount: one seat with a decisive fact beats three with vibes. Merge duplicate conditions, keep each checkable (a number or a date), and where seats gave different numbers pick one and say whose. Next steps carry dates or day counts. recommendation is one or two sentences.`,
  };
}

function chairVerdictReq(st, finalScores, recommended) {
  const lastRound = st.rounds.at(-1);
  const schema = S.obj({
    label: S.enum("GO", "GO WITH CONDITIONS", "RESHAPE", "WAIT", "DON'T DO IT"),
    call: S.str,
    override_note: S.str,
    why: S.arr(S.obj({ point: S.str, seat: S.str, framework: S.str })),
    fights: S.arr(S.obj({ crux: S.str, story: S.str })),
    minority: S.obj({ seat: S.str, quote: S.str, would_have_to_be_true: S.str }),
    amendments: S.arr(S.obj({ seat: S.str, amendment: S.str, adopted: S.bool, reason: S.str })),
    conditions: S.arr(S.str),
    next_steps: S.arr(S.obj({ when: S.str, action: S.str })),
    cheapest_test: S.str,
    kill_criteria: S.str,
    revisit: S.str,
  });
  return {
    step: "verdict", schema, maxTokens: CHAIR_STEPS.verdict.max,
    prompt: `${briefBlock(st)}

CRUXES: ${JSON.stringify(st.cruxes)}

ROUND 2 CARDS
${cardsBlock(st, 2)}

${lastRound === 3 ? `DRAFT RESOLUTION\n${JSON.stringify(st.draft)}\n\nROUND 3 VOTES\n${cardsBlock(st, 3)}` : "(Quick mode: Round 3 skipped.)"}

FINAL WEIGHTED OPTION SCORES (computed, do not change): ${JSON.stringify(Object.fromEntries(Object.entries(finalScores).map(([k, v]) => [k, v.score])))}
Recommended option by score: ${recommended}. Band for it: ${bandFor(finalScores[recommended]?.score)}.
Any seat at ruin risk likely: ${st.seats.filter((k) => st.cards[lastRound][k]?.parsed.ruin === "likely" || st.cards[2][k]?.parsed.ruin === "likely").join(", ") || "none"}.

Write the verdict for the founder.
- label: the band, or WAIT if the recommended option depends on an unmet prerequisite, or a cap from an override. If you change the band, say why in override_note; otherwise override_note is "".
- call: one or two sentences the founder can act on, naming the option.
- why: 3 to 5 arguments that carried the room, each tagged with the seat and the framework.
- fights: one entry per crux: who was on each side, who moved and why, how it resolved.
- minority: the strongest losing view; quote copies the seat's own words exactly from a card; would_have_to_be_true in one line. If unanimous, use the least-tested assumption instead.
- amendments: every Round 3 amendment, adopted or not, with the reason (empty in quick mode). Adopt when no seat objected or the argument went unanswered.
- conditions, next_steps (with when), cheapest_test, kill_criteria, revisit: final, merged, checkable.${unverifiedBlock(st)}`,
  };
}

// ---------------------------------------------------------------- model calls
// Two paths. Multi model off: the Anthropic API, exactly as before, plus a token line in the
// cost log. Multi model on: OpenRouter, where every attempt is reserved against the caps
// before it is sent and settled at the cost OpenRouter reports after.
const displayName = (role) => (role === "chair" ? "Chair" : byKey[role].short);

function note(s, round, text) {
  const r = Math.max(1, Math.min(3, round || 1));
  (s.notes[r] ||= []).push(text);
  emit(s, "note", { round: r, text });
}

function unverifiedBlock(st) {
  if (!st.unverified?.length) return "";
  return `\n\nUNVERIFIED QUOTES. The quote check did not find these in the seat's brain. Never present them as quotes. Make the point in your own words, with no quote marks, or leave it out:\n${st.unverified.map((u) => `- ${byKey[u.seat].short}: "${u.quote}" (${u.source})`).join("\n")}`;
}

/** One budgeted OpenRouter attempt. Throws CapError before sending if it could pass a cap. */
async function mmAttempt(s, { role, round, step, model, requested, fallback, system, messages, maxTokens, schema, schemaName, onText }) {
  const pm = s.mm.prices.get(model);
  if (!pm) throw new ORError(`${model} is not in the OpenRouter model list`, { kind: "model" });
  const chars = system.length + messages.reduce((n, m) => n + m.content.length, 0) + (schema ? JSON.stringify(schema).length : 0);
  const worst = worstCostOf(pm, worstTokens(chars), maxTokens);
  const resv = s.ledger.reserve(worst);
  const base = { seat: role, round, step, model, requestedModel: requested, fallback };
  try {
    // maxPrice: OpenRouter may only route to a provider at or under the list price this call was budgeted at.
    const r = await or.chat({ model, system, messages, maxTokens, schema, schemaName, onText, timeoutMs: s.mm.settings.call_timeout_s * 1000, maxPrice: { prompt: round6(pm.prompt * 1e6), completion: round6(pm.completion * 1e6) } });
    const u = r.usage || {};
    const known = typeof u.cost_usd === "number";
    // No cost in the answer should not happen. If it does, price the tokens ourselves, or book the worst case.
    const cost = known ? u.cost_usd : u.input_tokens ? Math.max(costOf(pm, u.input_tokens, u.output_tokens || 0), 0) : worst;
    s.ledger.settle(resv, { ...base, model: r.model || model, inputTokens: u.input_tokens, outputTokens: u.output_tokens, costUsd: cost, estimated: !known });
    return r;
  } catch (e) {
    if (!(e instanceof ORError)) { s.ledger.settle(resv, { ...base, costUsd: worst, ok: false, estimated: true }); throw e; }
    const u = e.usage;
    const known = typeof u?.cost_usd === "number";
    // Refused before any provider saw it: free. Accepted and then failed without a usage
    // report: it may have been billed, so it counts at its worst case.
    const cost = known ? u.cost_usd : e.accepted ? worst : 0;
    s.ledger.settle(resv, { ...base, inputTokens: u?.input_tokens, outputTokens: u?.output_tokens, costUsd: cost, ok: false, estimated: !known && e.accepted });
    throw e;
  }
}

/** Ask the role's model. On an error or timeout retry once, then rerun on the fallback model. */
async function mmCall(s, spec) {
  const { settings } = s.mm;
  const asked = modelFor(settings, spec.role);
  const fb = settings.fallback_model;
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await mmAttempt(s, { ...spec, model: asked, requested: asked, fallback: false });
      return { ...r, fallback: null };
    } catch (e) {
      if (!(e instanceof ORError) || e.kind === "auth") throw e; // caps, key and credit problems stop the run
      last = e;
      if (e.kind !== "retry") break; // a bad model id or an empty answer will not get better on a retry
    }
  }
  const who = displayName(spec.role);
  if (!fb || fb === asked) throw new Error(`${who} failed on ${asked} (${last.message}) and there is no other fallback model.`);
  let r;
  try {
    r = await mmAttempt(s, { ...spec, model: fb, requested: asked, fallback: true });
  } catch (e) {
    if (!(e instanceof ORError) || e.kind === "auth") throw e;
    throw new Error(`${who} failed on ${asked} (${last.message}) and on the fallback ${fb} (${e.message}).`);
  }
  note(s, spec.round, `Fallback. Seat: ${who}. Model asked: ${asked}. Model used: ${r.model}. Reason: ${last.message}.`);
  return { ...r, fallback: { asked, used: r.model, reason: last.message } };
}

const logAnthropic = (s, role, round, step, model) => (u) =>
  s.ledger.settle(null, { seat: role, round, step, model, inputTokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), outputTokens: u.output_tokens || 0, costUsd: null });

async function chairJson(s, round, req) {
  s.at = { round, step: req.step };
  if (!s.mm) {
    return ai.json({ model: MODELS.chair, system: CHAIR_SYSTEM, schema: req.schema, maxTokens: req.maxTokens, prompt: req.prompt, onUsage: logAnthropic(s, "chair", round, req.step, MODELS.chair) });
  }
  const r = await mmCall(s, { role: "chair", round, step: req.step, system: CHAIR_SYSTEM, messages: [{ role: "user", content: req.prompt }], maxTokens: req.maxTokens, schema: req.schema, schemaName: req.step });
  return r.json;
}

// ---------------------------------------------------------------- the run
// A card must carry these to count. One missing: the seat is asked once more (multi model only).
const missingFields = (round, parsed) =>
  [round === 3 ? (parsed.vote ? "" : "VOTE") : (parsed.stance ? "" : "STANCE"), Object.keys(parsed.optionScores).length ? "" : "OPTION SCORES"].filter(Boolean);

async function runSeat(s, st, round, key, prompt) {
  const seat = byKey[key];
  emit(s, "seat_start", { round, seat: key });
  const ids = st.options.map((o) => o.id);
  if (s.mm) return runSeatMM(s, st, round, key, prompt, ids);
  let text = "";
  try {
    text = await ai.stream({
      model: MODELS.seat, system: systemFor(key), maxTokens: 1400,
      messages: [{ role: "user", content: prompt }],
      onText: (d) => { text += d; emit(s, "delta", { round, seat: key, text: d }); },
      onUsage: logAnthropic(s, key, round, `round${round}`, MODELS.seat),
    });
  } catch (e) {
    emit(s, "seat_error", { round, seat: key, error: String(e.message || e) });
    throw e;
  }
  const parsed = parseCard(text, ids);
  const quotes = checkQuotes(key, text);
  st.cards[round][key] = { text, parsed, quotes };
  emit(s, "seat_done", { round, seat: key, text, parsed, quotes, name: seat.name });
}

async function runSeatMM(s, st, round, key, prompt, ids) {
  const seat = byKey[key];
  const spec = {
    role: key, round, step: `round${round}`, system: systemFor(key)[0].text, maxTokens: seatMaxTokens(round),
    messages: [{ role: "user", content: prompt }],
    onText: (d) => emit(s, "delta", { round, seat: key, text: d }),
  };
  const finish = (r, parsed) => {
    const quotes = checkQuotes(key, r.text);
    for (const q of quotes.filter((x) => !x.verified)) {
      st.unverified.push({ seat: key, quote: q.quote, source: q.source });
      note(s, round, `Unverified quote. ${seat.short} attributed a line to ${q.source} that is not in the brain. It is marked unverified and kept out of the verdict: "${q.quote}"`);
    }
    st.cards[round][key] = { text: r.text, parsed, quotes, model: r.model, fallback: r.fallback };
    emit(s, "seat_done", { round, seat: key, text: r.text, parsed, quotes, name: seat.name, model: r.model, ...(r.fallback ? { fallback: r.fallback } : {}) });
  };
  let r;
  try {
    r = await mmCall(s, spec);
  } catch (e) {
    if (!(e instanceof CapError)) emit(s, "seat_error", { round, seat: key, error: or.scrub(e.message || e) });
    throw e;
  }
  let parsed = parseCard(r.text, ids);
  const miss = missingFields(round, parsed);
  if (miss.length) {
    let r2 = null;
    try { r2 = await mmCall(s, spec); }
    catch (e) {
      if (e instanceof CapError) { finish(r, parsed); throw e; } // keep the card we have, then stop
      note(s, round, `${seat.short}'s card was missing ${miss.join(" and ")}. The one replacement failed (${or.scrub(e.message || e)}), so the first card stands.`);
    }
    if (r2) {
      const p2 = parseCard(r2.text, ids);
      const still = missingFields(round, p2);
      note(s, round, `${seat.short}'s card was missing ${miss.join(" and ")}. Replaced once (${r2.model}).${still.length ? ` The replacement is still missing ${still.join(" and ")}.` : ""}`);
      if (still.length <= miss.length) { r = r2; parsed = p2; }
    }
  }
  finish(r, parsed);
}

async function roundAll(s, st, round, promptFn) {
  s.at = { round, step: `round${round}` };
  emit(s, "round_start", { round });
  // stagger starts slightly so speech bubbles open in a ripple around the table
  if (!s.mm) {
    await Promise.all(st.seats.map((k, i) => new Promise((r) => setTimeout(r, i * 350)).then(() => runSeat(s, st, round, k, promptFn(st, byKey[k])))));
  } else {
    // Let every seat that already started finish (its cost is reserved), then stop on a cap or an error.
    let stop = null;
    const res = await Promise.allSettled(st.seats.map((k, i) => new Promise((r) => setTimeout(r, i * 350)).then(() => {
      if (stop) throw stop;
      return runSeat(s, st, round, k, promptFn(st, byKey[k])).catch((e) => { stop ||= e; throw e; });
    })));
    const bad = res.filter((x) => x.status === "rejected").map((x) => x.reason);
    if (bad.length) throw bad.find((e) => e instanceof CapError) || bad[0];
  }
  const scores = optionScores(st, round);
  st.scores[round] = scores;
  emit(s, "round_done", { round, scores });
}

function endStream(s) {
  for (const res of s.subs) res.write(`data: ${JSON.stringify({ type: "end" })}\n\n`);
}

function costSummary(s) {
  const L = s.ledger;
  return {
    estimate_usd: L.estimateUsd == null ? null : round6(L.estimateUsd), actual_usd: round6(L.spent),
    run_cap_usd: L.runCap, month_usd: L.monthSpent, month_cap_usd: L.monthCap, by_seat: L.bySeat(),
  };
}

/**
 * opts.multimodel: { settings, prices (Map from pricing.priceMap), estimateUsd } to run every
 * seat on its own model through OpenRouter under the cost caps. Absent: the Anthropic path.
 */
export function startCouncil(prompt, mode = "full", opts = {}) {
  const s = newSession(prompt, mode);
  const mm = opts.multimodel || null;
  s.mm = mm ? { settings: mm.settings, prices: mm.prices } : null;
  s.notes = { 1: [], 2: [], 3: [] };
  s.at = { round: 1, step: "setup" };
  s.ledger = newLedger({
    runId: s.id, mode, multimodel: Boolean(mm),
    runCap: mm ? mm.settings.max_cost_per_run_usd : null,
    monthCap: mm ? mm.settings.max_cost_per_month_usd : null,
    estimateUsd: mm ? mm.estimateUsd : null,
  });
  run(s).catch((e) => {
    if (e instanceof CapError) return stopForCap(s, e);
    s.status = "error";
    emit(s, "error", { error: or.scrub(e.message || e) });
    if (s.mm) { s.state.cost = costSummary(s); emit(s, "cost", { cost: s.state.cost }); }
    endStream(s);
    s.ledger.finish("failed");
    save(s);
  });
  return s;
}

/** A cap was reached mid run: keep every finished card, mark the verdict INCOMPLETE, say what was done. */
function stopForCap(s, e) {
  const st = s.state;
  s.status = "incomplete";
  st.cost = costSummary(s);
  st.incomplete = { cap: e.cap, round: s.at.round, step: s.at.step };
  const finished = Object.fromEntries([1, 2, 3].map((r) => [r, (st.seats || []).filter((k) => st.cards[r][k])]));
  const lastFull = [...(st.rounds || [])].reverse().find((r) => st.scores[r]);
  emit(s, "cap_stop", {
    cap: e.cap, round: s.at.round, step: s.at.step, finished,
    scores: lastFull ? st.scores[lastFull] : null, scores_round: lastFull || null, cost: st.cost,
    line: `INCOMPLETE: cost cap reached at Round ${s.at.round}`,
  });
  endStream(s);
  s.ledger.finish("incomplete_cap");
  save(s);
}

async function run(s) {
  const st = (s.state = { prompt: s.prompt, mode: s.mode, cards: { 1: {}, 2: {}, 3: {} }, scores: {}, rounds: [], unverified: [] });
  emit(s, "phase", { phase: "setup", label: "The Chair is reading your question" });
  const setup = await chairJson(s, 1, chairSetupReq(st));
  Object.assign(st, {
    title: setup.title, decision: setup.decision, brief: setup.brief,
    options: setup.options, assumptions: setup.assumptions,
    weights: Object.fromEntries(SEATS.map((x) => [x.key, { weight: 1, reason: "" }])),
  });
  for (const w of setup.weights) if (st.weights[w.seat]) st.weights[w.seat] = { weight: Math.max(1, Math.min(3, w.weight)), reason: w.reason };
  st.seats = s.mode === "quick" ? [...new Set(setup.quick_seats)].filter((k) => byKey[k]).slice(0, 4) : SEATS.map((x) => x.key);
  if (s.mode === "quick" && st.seats.length < 4) {
    for (const x of SEATS) if (st.seats.length < 4 && !st.seats.includes(x.key)) st.seats.push(x.key);
  }
  emit(s, "setup", { title: st.title, decision: st.decision, brief: st.brief, options: st.options, assumptions: st.assumptions, weights: st.weights, seats: st.seats, mode: s.mode, ...(s.mm ? { multimodel: true, models: Object.fromEntries([...st.seats, "chair"].map((k) => [k, modelFor(s.mm.settings, k)])) } : {}) });

  emit(s, "phase", { phase: "round1", label: "Round 1: opening positions" });
  st.rounds.push(1);
  await roundAll(s, st, 1, round1Prompt);

  emit(s, "phase", { phase: "cruxes", label: "The Chair is finding the fault lines" });
  const cx = await chairJson(s, 2, chairCruxesReq(st));
  st.cruxes = cx.cruxes;
  st.pressure = Object.fromEntries((cx.pressure || []).map((p) => [p.seat, p.ask]));
  emit(s, "cruxes", { cruxes: cx.cruxes, unanimous: cx.unanimous, note: cx.note, pressure: st.pressure });

  emit(s, "phase", { phase: "round2", label: "Round 2: the debate" });
  st.rounds.push(2);
  await roundAll(s, st, 2, round2Prompt);

  const s2 = st.scores[2];
  const top2 = Object.entries(s2).sort((a, b) => (b[1].score ?? 0) - (a[1].score ?? 0))[0][0];
  const vals = st.seats.map((k) => st.cards[2][k]?.parsed.optionScores[top2]).filter((v) => typeof v === "number");
  const spread = vals.length ? Math.max(...vals) - Math.min(...vals) : 0;
  const ruin = st.seats.some((k) => st.cards[2][k]?.parsed.ruin === "likely");
  const skip3 = s.mode === "quick" && spread <= 3 && !ruin;

  if (!skip3) {
    emit(s, "phase", { phase: "draft", label: "The Chair is drafting a resolution" });
    st.draft = await chairJson(s, 3, chairDraftReq(st, s2));
    emit(s, "draft", { draft: st.draft });
    emit(s, "phase", { phase: "round3", label: "Round 3: the vote" });
    st.rounds.push(3);
    await roundAll(s, st, 3, round3Prompt);
  } else {
    emit(s, "phase", { phase: "skip3", label: `Quick mode: spread ${spread} and no ruin risk, so the vote round is skipped` });
  }

  const { last, finalScores, recommended, spreadF, confidence, support, votes } = finalNumbers(st);

  emit(s, "phase", { phase: "verdict", label: "The Chair is writing the verdict" });
  let v = await chairJson(s, last, chairVerdictReq(st, finalScores, recommended));
  if (s.mm) v = dropUnverified(v, st.unverified);
  st.verdict = { ...v, recommended, scores: finalScores, spread: spreadF, confidence, support, votes, disclaimer: DISCLAIMER };
  if (s.mm) st.cost = costSummary(s);
  emit(s, "verdict", { verdict: st.verdict, seats: verdictSeats(st, last), ...(s.mm ? { cost: st.cost } : {}) });
  s.status = "done";
  emit(s, "usage", { usage: ai.usage });
  endStream(s);
  s.ledger.finish("complete");
  save(s);
}

/** Belt and braces after the Chair's instruction: a quote that failed the check never appears as a quote. */
function dropUnverified(v, unverified) {
  if (!unverified?.length) return v;
  const fix = (x) => {
    if (typeof x === "string") {
      let t = x;
      for (const u of unverified) {
        if (!t.includes(u.quote)) continue;
        t = t.split(u.quote).join(`[unverified: ${u.quote}]`).replace(/["“”]\[unverified: /g, "[unverified: ").replace(/\]["“”]/g, "]");
      }
      return t;
    }
    if (Array.isArray(x)) return x.map(fix);
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, fix(val)]));
    return x;
  };
  return fix(v);
}

// ---------------------------------------------------------------- cost estimate
/**
 * What a run would cost, before any call is made. Uses the real text where it exists (the
 * founder's question, each seat's instructions and brain, the round prompts) and stand-ins of
 * the allowed length for what is not written yet (the brief, earlier cards). Output is the
 * round's word limit x 1.4 tokens. Prices are list prices with no cache discount, so the
 * estimate errs high. `prices` is the Map from pricing.priceMap().
 */
export function estimateRun(prompt, mode, settings, prices) {
  const problems = [];
  const words = (n) => Array(n).fill("words").join(" ");
  const all = SEATS.map((x) => x.key);
  const mk = (seats, rounds) => {
    const st = {
      prompt, mode, seats, rounds, scores: {}, unverified: [], pressure: {},
      decision: prompt.slice(0, 200), brief: words(200),
      options: ["A", "B", "C"].map((id) => ({ id, label: words(7) })), assumptions: Array(4).fill(words(12)),
      weights: Object.fromEntries(all.map((k) => [k, { weight: 2, reason: words(8) }])),
      cruxes: Array(2).fill({ question: words(14), sides: [{ position: words(7), seats: seats.slice(0, 2) }, { position: words(7), seats: seats.slice(2) }] }),
      draft: { option: "A", label: "GO WITH CONDITIONS", recommendation: words(35), conditions: Array(4).fill(words(18)), next_steps: Array(4).fill(words(16)), cheapest_test: words(20), kill_criteria: words(20) },
      cards: {},
    };
    for (const r of [1, 2, 3]) st.cards[r] = Object.fromEntries(seats.map((k) => [k, { text: words(SEAT_WORDS[r]), parsed: { optionScores: {} } }]));
    return st;
  };
  const price = (role) => {
    const id = modelFor(settings, role);
    if (!id) { problems.push(`No model set for ${displayName(role)} and no default model.`); return null; }
    const pm = prices.get(id);
    if (!pm) { problems.push(`${id} (${displayName(role)}) is not in the OpenRouter model list.`); return null; }
    return pm;
  };
  const seatCall = (st, k, round, promptFn) => {
    const pm = price(k);
    if (!pm) return null;
    const chars = systemFor(k)[0].text.length + promptFn(st, byKey[k]).length;
    // the first call may write the brain to a provider cache, which some bill above plain input
    const inRate = round === 1 ? pm.prompt_max : pm.prompt;
    return { seat: k, round, usd: estTokens(chars) * inRate + SEAT_WORDS[round] * TOKENS_PER_WORD * pm.completion + pm.request, worst: worstCostOf(pm, worstTokens(chars), seatMaxTokens(round)) };
  };
  const chairCall = (req) => {
    const pm = price("chair");
    if (!pm) return null;
    const chars = CHAIR_SYSTEM.length + req.prompt.length + JSON.stringify(req.schema).length;
    return { seat: "chair", step: req.step, usd: costOf(pm, estTokens(chars), CHAIR_STEPS[req.step].expect), worst: worstCostOf(pm, worstTokens(chars), req.maxTokens) };
  };

  let seats = all;
  if (mode === "quick") {
    // The Chair picks the four seats during the run. Price the four dearest so the estimate holds whoever sits.
    const st7 = mk(all, [1, 2]);
    const r1 = all.map((k) => ({ k, usd: seatCall(st7, k, 1, round1Prompt)?.usd ?? 0 }));
    seats = r1.sort((a, b) => b.usd - a.usd).slice(0, 4).map((x) => x.k);
  }
  const st = mk(seats, [1, 2]);
  const st3 = mk(seats, [1, 2, 3]);
  const base = [
    chairCall(chairSetupReq(st)),
    ...seats.map((k) => seatCall(st, k, 1, round1Prompt)),
    chairCall(chairCruxesReq(st)),
    ...seats.map((k) => seatCall(st, k, 2, round2Prompt)),
  ];
  const vote = [chairCall(chairDraftReq(st3, {})), ...seats.map((k) => seatCall(st3, k, 3, round3Prompt))];
  const verdict = chairCall(chairVerdictReq(mode === "quick" ? st : st3, { A: { score: 6 } }, "A"));
  // Full mode always votes. Quick mode votes only when the room is split, so that part is shown apart.
  const planned = [...base, ...(mode === "quick" ? [] : vote), verdict].filter(Boolean);
  const optional = (mode === "quick" ? vote : []).filter(Boolean);
  const sum = (list, f = "usd") => list.reduce((n, c) => n + c[f], 0);

  const chairModel = modelFor(settings, "chair");
  if (chairModel && prices.get(chairModel) && !prices.get(chairModel).structured) problems.push(`The Chair's model (${chairModel}) does not support structured outputs. Pick one that does.`);
  if (!settings.fallback_model) problems.push("No fallback model is set.");
  else if (!prices.get(settings.fallback_model)) problems.push(`The fallback model (${settings.fallback_model}) is not in the OpenRouter model list.`);

  const perSeat = seats.map((k) => ({ seat: k, model: modelFor(settings, k), usd: round6(sum(planned.filter((c) => c.seat === k))) }));
  return {
    mode, calls: planned.length,
    total_usd: round6(sum(planned)), worst_usd: round6(sum(planned, "worst")),
    optional_vote_usd: round6(sum(optional)),
    per_seat: perSeat,
    chair: { model: chairModel, usd: round6(sum(planned.filter((c) => c.seat === "chair"))) },
    fallback_model: settings.fallback_model,
    quick_note: mode === "quick" ? "The Chair picks the four seats during the run. Priced as the four most expensive." : "",
    problems: [...new Set(problems)],
  };
}

/** The verdict's numbers, computed from the last round's cards (shared with the folder watcher). */
export function finalNumbers(st) {
  const last = st.rounds.at(-1);
  const finalScores = st.scores[last] || optionScores(st, last);
  const recommended = Object.entries(finalScores).sort((a, b) => (b[1].score ?? 0) - (a[1].score ?? 0))[0][0];
  const fv = st.seats.map((k) => st.cards[last][k]?.parsed.optionScores[recommended]).filter((v) => typeof v === "number");
  const confs = st.seats.map((k) => st.cards[2][k]?.parsed.confidence ?? st.cards[1][k]?.parsed.confidence).filter((v) => typeof v === "number");
  const spreadF = fv.length ? Math.max(...fv) - Math.min(...fv) : 0;
  const confidence = confs.length ? Math.max(1, Math.min(10, Math.round((confs.reduce((a, b) => a + b, 0) / confs.length) * 2) - (spreadF >= 5 ? 1 : 0))) : null;
  const support = last === 3 ? (() => {
    let n = 0, d = 0;
    for (const k of st.seats) { const v = st.cards[3][k]?.parsed.finalScore; if (typeof v === "number") { n += v * st.weights[k].weight; d += st.weights[k].weight; } }
    return d ? Math.round((n / d) * 10) / 10 : null;
  })() : null;
  const votes = last === 3 ? st.seats.reduce((acc, k) => { const v = st.cards[3][k]?.parsed.vote || "endorse"; acc[v] = (acc[v] || 0) + 1; return acc; }, {}) : null;
  return { last, finalScores, recommended, spreadF, confidence, support, votes };
}

export function verdictSeats(st, last) {
  return st.seats.map((k) => ({
    key: k, weight: st.weights[k].weight,
    stance: st.cards[last][k]?.parsed.vote || st.cards[2][k]?.parsed.stance,
    optionScores: st.cards[last][k]?.parsed.optionScores,
    pillar: st.cards[last][k]?.parsed.pillar ?? st.cards[2][k]?.parsed.pillar,
    moved: st.cards[2][k]?.parsed.moved,
    oneLine: st.cards[3][k]?.parsed.oneLine || st.cards[2][k]?.parsed.stance,
  }));
}

// ---------------------------------------------------------------- persistence
export function save(s) {
  try {
    const st = s.state || {};
    let dir = s.dir || path.join(SESSIONS_DIR, `${s.id.slice(0, 10)}-${slugify(st.title || s.prompt)}`);
    // Two councils on the same decision on the same day: keep both, never overwrite the first.
    if (!s.dir) { try { if (JSON.parse(fs.readFileSync(path.join(dir, "events.json"), "utf8")).id !== s.id) dir += `-${s.id.slice(11)}`; } catch { /* folder is free */ } }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "events.json"), JSON.stringify({ id: s.id, prompt: s.prompt, mode: s.mode, status: s.status, title: st.title, ...(s.mm ? { multimodel: true } : {}), events: s.events }, null, 1));
    if (st.options) {
      const lines = [`# ${st.title}`, "", `Asked: ${s.prompt}`, "", st.brief, "", "Options:", ...st.options.map((o) => `- ${o.id}: ${o.label}`), "", "Assumptions:", ...(st.assumptions || []).map((a) => `- ${a}`), "", "| Seat | Weight | Reason |", "|---|---|---|", ...SEATS.map((x) => `| ${x.short} | ${st.weights[x.key].weight} | ${st.weights[x.key].reason} |`)];
      fs.writeFileSync(path.join(dir, "brief.md"), lines.join("\n") + "\n");
    }
    for (const r of st.rounds || []) {
      // multi model: each card is tagged with the model that wrote it, and only finished cards are listed
      const seats = (st.seats || []).filter((k) => !s.mm || st.cards[r][k]);
      const body = seats.map((k) => `## ${byKey[k].name} (weight ${st.weights[k].weight}${st.cards[r][k]?.model ? `, model ${st.cards[r][k].model}` : ""})\n\n${st.cards[r][k]?.text || ""}`).join("\n\n");
      const notes = s.notes?.[r]?.length ? `\n\n## Chair notes\n\n${s.notes[r].map((n) => `- ${n}`).join("\n")}` : "";
      fs.writeFileSync(path.join(dir, `round-${r}.md`), `# Round ${r}\n\n${body}${notes}\n`);
    }
    if (st.verdict) fs.writeFileSync(path.join(dir, "verdict.md"), verdictMarkdown(st) + (st.cost ? costMarkdown(st) : ""));
    else if (st.incomplete) fs.writeFileSync(path.join(dir, "verdict.md"), incompleteMarkdown(s, st));
    s.dir = dir;
  } catch (e) {
    console.error("save failed", e);
  }
}

const usd = (n) => (n == null ? "-" : `$${Number(n).toFixed(n < 0.1 ? 3 : 2)}`);

function costMarkdown(st) {
  const c = st.cost;
  const rows = Object.entries(c.by_seat).map(([k, v]) => `| ${k === "chair" ? "Chair" : byKey[k]?.short || k} | ${v.models.join(", ") || "-"} | ${v.calls} | ${usd(v.cost_usd)} |`);
  return ["", "## Cost", "", `Estimate ${usd(c.estimate_usd)} · Actual ${usd(c.actual_usd)} · Cap per run ${usd(c.run_cap_usd)} · Month to date ${usd(c.month_usd)} of ${usd(c.month_cap_usd)}`, "", "| Seat | Model | Calls | Cost |", "|---|---|---|---|", ...rows, ""].join("\n");
}

/** verdict.md for a run a cost cap stopped: what was finished, and no verdict. */
function incompleteMarkdown(s, st) {
  const inc = st.incomplete;
  const L = [`# Roast Room: ${st.title || s.prompt.slice(0, 80)}`, "", `INCOMPLETE: cost cap reached at Round ${inc.round}`, ""];
  L.push(`The run stopped at ${inc.step.startsWith("round") ? `Round ${inc.round}` : `the Chair's ${inc.step} step`} because the next call could have passed the ${inc.cap === "run" ? "max cost per run" : "max cost per month"}. There is no verdict. Every finished card is saved in the round files.`, "");
  L.push("## What was finished", "");
  const done = [1, 2, 3].filter((r) => (st.seats || []).some((k) => st.cards[r][k]));
  if (!done.length) L.push("No seat finished a card.");
  for (const r of done) {
    L.push(`### Round ${r}`, "");
    for (const k of st.seats.filter((x) => st.cards[r][x])) {
      const c = st.cards[r][k];
      const sc = Object.entries(c.parsed.optionScores).map(([o, v]) => `${o} ${v}`).join(" · ");
      L.push(`- ${byKey[k].short} (${c.model}): ${c.parsed.vote || c.parsed.stance || "no stance"}${sc ? ` · ${sc}` : ""}`);
    }
    const missing = st.seats.filter((x) => !st.cards[r][x]);
    if (missing.length) L.push(`- Not finished: ${missing.map((x) => byKey[x].short).join(", ")}`);
    if (st.scores[r]) L.push("", `Weighted option scores after Round ${r}: ${st.options.map((o) => `${o.id} ${st.scores[r][o.id]?.score ?? "-"}`).join(" · ")}`);
    L.push("");
  }
  L.push("## To finish this decision", "", "Raise the cap, pick cheaper models, or run it in quick mode. Then ask again.", "", "---", DISCLAIMER);
  return L.join("\n") + "\n" + costMarkdown(st);
}

function verdictMarkdown(st) {
  const v = st.verdict;
  const opt = (id) => st.options.find((o) => o.id === id)?.label || id;
  const L = [];
  L.push(`# Roast Room: ${st.title}`, "", `${new Date().toISOString().slice(0, 10)} · Seats: ${st.seats.map((k) => byKey[k].short).join(", ")} · Rounds: ${st.rounds.length} · Mode: ${st.mode}`, "");
  L.push(`## Verdict: ${v.label} (Option ${v.recommended}: ${opt(v.recommended)})`, "", `**The call:** ${v.call}`, "");
  L.push(`Option scores: ${st.options.map((o) => `${o.id} ${v.scores[o.id]?.score ?? "-"}`).join(" · ")}${v.support != null ? ` · Support for the resolution ${v.support}/10` : ""} · Confidence ${v.confidence ?? "-"}/10 · Spread ${v.spread}`);
  if (v.override_note) L.push("", v.override_note);
  L.push("", "Math: " + st.options.map((o) => `${o.id} ${v.scores[o.id]?.math} = ${v.scores[o.id]?.score}`).join(" · "));
  L.push("", "## Why the council landed here", "", ...v.why.map((w) => `- ${w.point} (${w.seat}, ${w.framework})`));
  L.push("", "## Where they fought", "", ...v.fights.map((f) => `- **${f.crux}** ${f.story}`));
  L.push("", "## Minority report", "", `${v.minority.seat}: "${v.minority.quote}" For this to be right: ${v.minority.would_have_to_be_true}`);
  if (v.amendments?.length) L.push("", "## Amendments", "", ...v.amendments.map((a) => `- ${a.seat}: ${a.amendment} ${a.adopted ? "Adopted" : "Not adopted"}: ${a.reason}`));
  L.push("", "## Conditions", "", ...v.conditions.map((c, i) => `${i + 1}. ${c}`));
  L.push("", "## What to do next", "", ...v.next_steps.map((n) => `- **${n.when}:** ${n.action}`));
  L.push("", `**Cheapest test:** ${v.cheapest_test}`, `**Kill criteria:** ${v.kill_criteria}`, `**Revisit:** ${v.revisit}`, "", "---", DISCLAIMER, "");
  return L.join("\n");
}

export function listSaved() {
  if (!fs.existsSync(SESSIONS_DIR)) return [];
  return fs.readdirSync(SESSIONS_DIR)
    .map((d) => path.join(SESSIONS_DIR, d, "events.json"))
    .filter((p) => fs.existsSync(p))
    .map((p) => { const j = JSON.parse(fs.readFileSync(p, "utf8")); return { id: j.id, title: j.title || j.prompt.slice(0, 60), prompt: j.prompt, mode: j.mode, status: j.status, file: p }; })
    .sort((a, b) => (a.id < b.id ? 1 : -1));
}

export function loadSaved(id) {
  const hit = listSaved().find((x) => x.id === id);
  return hit ? JSON.parse(fs.readFileSync(hit.file, "utf8")) : null;
}
