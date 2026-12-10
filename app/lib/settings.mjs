// Multi model settings. One JSON file in data/ (never served as a static file).
// Model names live only in that file: nothing here names a model.
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./env.mjs";
import { SEATS } from "./seats.mjs";

export const ROLES = [...SEATS.map((s) => s.key), "chair"];
const FILE = () => path.join(DATA_DIR, "settings.json");

export const DEFAULTS = Object.freeze({
  multimodel_enabled: false,
  default_model: "",
  fallback_model: "",
  seat_models: Object.fromEntries(ROLES.map((r) => [r, ""])),
  max_cost_per_run_usd: 1.0,
  max_cost_per_month_usd: 15.0,
  call_timeout_s: 120,
});

const MODEL_ID = /^[A-Za-z0-9~][A-Za-z0-9._:\/~-]{1,119}$/;
const cleanModel = (v, name) => {
  const s = String(v ?? "").trim();
  if (s && !MODEL_ID.test(s)) throw new Error(`${name}: "${s.slice(0, 60)}" is not a valid model id.`);
  return s;
};
const cleanMoney = (v, name, max) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > max) throw new Error(`${name} must be a number above 0 and at most ${max}.`);
  return Math.round(n * 100) / 100;
};

/** Fill in defaults and drop anything unknown. Throws a plain message on a bad value. */
export function normalize(raw = {}) {
  const sm = raw.seat_models || {};
  return {
    multimodel_enabled: raw.multimodel_enabled === true,
    default_model: cleanModel(raw.default_model, "Default model"),
    fallback_model: cleanModel(raw.fallback_model, "Fallback model"),
    seat_models: Object.fromEntries(ROLES.map((r) => [r, cleanModel(sm[r], `Model for ${r}`)])),
    max_cost_per_run_usd: cleanMoney(raw.max_cost_per_run_usd ?? DEFAULTS.max_cost_per_run_usd, "Max cost per run", 1000),
    max_cost_per_month_usd: cleanMoney(raw.max_cost_per_month_usd ?? DEFAULTS.max_cost_per_month_usd, "Max cost per month", 100000),
    call_timeout_s: Math.max(20, Math.min(600, Math.round(Number(raw.call_timeout_s) || DEFAULTS.call_timeout_s))),
  };
}

export function load() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(FILE(), "utf8")); } catch { /* no file yet, or unreadable: defaults */ }
  try { return normalize(raw); } catch (e) {
    // A hand-edited file with a bad value must never switch spending on.
    console.error(`data/settings.json ignored: ${e.message}`);
    return normalize({});
  }
}

export function save(patch) {
  const next = normalize({ ...load(), ...patch, seat_models: { ...load().seat_models, ...(patch.seat_models || {}) } });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  fs.renameSync(tmp, FILE());
  return next;
}

/** The model a seat (or "chair") runs on: its own entry, or the default. */
export const modelFor = (settings, role) => settings.seat_models[role] || settings.default_model;
