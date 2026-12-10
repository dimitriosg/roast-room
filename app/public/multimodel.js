// Multi model council: settings dialog, cost estimate with confirm, and the cost lines.
// The browser never sees the OpenRouter key. It only talks to this app's own /api routes.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const get = (u) => fetch(u).then((x) => x.json());

/** $0.004, $0.42, $12.00 */
export const usd = (n) => (n == null || Number.isNaN(Number(n)) ? "-" : `$${Number(n).toFixed(Number(n) > 0 && Number(n) < 0.1 ? 3 : 2)}`);
const perM = (n) => `$${Number(n) < 1 ? String(Number(Number(n).toFixed(4))) : Number(n).toFixed(2)}`;

const mm = { seats: [], runner: "viewer", enabled: false, hasKey: false, adminSet: false, models: null, toast: () => {} };
const ROLE_NAME = (k) => (k === "chair" ? "The Chair" : mm.seats.find((s) => s.key === k)?.name || k);

export function init({ seats, info, toast }) {
  Object.assign(mm, { seats, runner: info.runner, toast, ...(info.multimodel || {}) });
  const api = mm.runner === "api";
  $("#modelsBtn").hidden = !api;
  $("#modelsBtn").addEventListener("click", openSettings);
  $("#mmForm").addEventListener("submit", saveSettings);
  $("#mmForm").addEventListener("input", (e) => { if (e.target.matches("[data-model]")) hint(e.target); });
  syncRunToggle();
  refreshCosts();
}

/** Is the next run a multi model run? The setting turns it on for every run; the box does it for one. */
export const isOn = () => mm.runner === "api" && (mm.enabled || $("#mmRunBox").checked);

function syncRunToggle() {
  const show = mm.runner === "api" && (mm.enabled || mm.hasKey);
  $("#mmRun").hidden = !show;
  const box = $("#mmRunBox");
  if (mm.enabled) { box.checked = true; box.disabled = true; } else box.disabled = false;
  $("#mmRunNote").textContent = mm.enabled ? "On for every run. You confirm the cost first." : "Each seat on its own model. You confirm the cost first.";
}

// ------------------------------------------------------------- month to date
export async function refreshCosts() {
  const c = await get("/api/costs").catch(() => null);
  const el = $("#monthCost");
  if (!c || (!mm.enabled && !c.month.spent_usd)) { el.textContent = ""; return c; }
  el.textContent = `Month: ${usd(c.month.spent_usd)} of ${usd(c.month.cap_usd)}`;
  el.title = "Spent through OpenRouter this calendar month, against the monthly cap";
  return c;
}

/** Cost block for the verdict sheet and the stopped-run plate. */
export function costHtml(cost) {
  if (!cost) return "";
  return `<p class="v-meta v-cost"><b>Cost of this run:</b> ${usd(cost.actual_usd)} actual · ${usd(cost.estimate_usd)} estimated · cap ${usd(cost.run_cap_usd)}<br><b>Month to date:</b> ${usd(cost.month_usd)} of ${usd(cost.month_cap_usd)}</p>`;
}

// ------------------------------------------------------------- settings
async function loadModels() {
  if (mm.models) return mm.models;
  const j = await get("/api/models");
  if (j.error) throw new Error(j.error);
  mm.models = Object.fromEntries(j.models.map((m) => [m.id, m]));
  $("#mmModelList").innerHTML = j.models.map((m) => `<option value="${esc(m.id)}" label="${esc(m.name)} · ${perM(m.in_per_m)} in / ${perM(m.out_per_m)} out per 1M"></option>`).join("");
  return mm.models;
}

function hint(input) {
  const el = input.parentElement.querySelector(".mm-hint");
  const id = input.value.trim();
  const m = mm.models?.[id];
  const isRole = input.dataset.model !== "default_model" && input.dataset.model !== "fallback_model";
  el.classList.toggle("bad", Boolean(id) && !m);
  el.textContent = !id ? (isRole ? "Uses the default model" : "Not set") : m ? `${perM(m.in_per_m)} in · ${perM(m.out_per_m)} out per 1M tokens${input.dataset.model === "chair" && !m.structured ? " · cannot be the Chair (no structured output)" : ""}` : "Not in the OpenRouter list";
}

async function openSettings() {
  const dlg = $("#modelsDialog");
  const j = await get("/api/settings");
  Object.assign(mm, { hasKey: j.hasKey, adminSet: j.adminSet, enabled: j.settings.multimodel_enabled });
  const s = j.settings;
  const row = (key, label, value) => `<label class="mm-row"><span>${esc(label)}</span><span class="mm-field"><input type="text" list="mmModelList" data-model="${esc(key)}" value="${esc(value)}" placeholder="${key.endsWith("_model") ? "Pick a model" : "Use the default model"}" autocomplete="off" spellcheck="false"><small class="mm-hint"></small></span></label>`;
  $("#mmBody").innerHTML = `
    ${j.hasKey ? "" : `<p class="mm-warn">OPENROUTER_API_KEY is not set in the server's .env file. Add it there and restart. The key is never typed here.</p>`}
    ${j.adminSet ? "" : `<p class="mm-warn">Set ADMIN_TOKEN in the server's .env file to change these settings from the browser.</p>`}
    <label class="mm-switch"><input type="checkbox" id="mmEnabled" ${s.multimodel_enabled ? "checked" : ""}><span><b>Multi model council</b><small>Each seat runs on its own model through OpenRouter. Off: the room works as before.</small></span></label>
    <div class="mm-grid">
      ${row("default_model", "Default model", s.default_model)}
      ${row("fallback_model", "Fallback model", s.fallback_model)}
    </div>
    <h4>Model per seat</h4>
    <div class="mm-grid">
      ${[...mm.seats.map((x) => x.key), "chair"].map((k) => row(k, ROLE_NAME(k), s.seat_models[k] || "")).join("")}
    </div>
    <h4>Cost caps</h4>
    <div class="mm-grid mm-caps">
      <label class="mm-row"><span>Max cost per run</span><span class="mm-field mm-money"><i>$</i><input type="number" id="mmRunCap" min="0.01" step="0.01" value="${esc(s.max_cost_per_run_usd)}" required></span></label>
      <label class="mm-row"><span>Max cost per month</span><span class="mm-field mm-money"><i>$</i><input type="number" id="mmMonthCap" min="0.01" step="0.01" value="${esc(s.max_cost_per_month_usd)}" required></span></label>
    </div>
    <p class="muted mm-month">Month to date: ${usd(j.month.spent_usd)} of ${usd(j.month.cap_usd)}. ${usd(j.month.remaining_usd)} left. A run stops before a call that could pass either cap.</p>
    <label class="mm-row mm-admin"><span>Admin token</span><span class="mm-field"><input type="password" id="mmAdmin" autocomplete="off" value="${esc(sessionStorage.getItem("roastAdmin") || "")}" placeholder="ADMIN_TOKEN from .env"></span></label>
    <p class="mm-error" id="mmError" hidden></p>`;
  $("#mmSave").disabled = !j.adminSet;
  if (!dlg.open) dlg.showModal();
  try { await loadModels(); $$("#mmBody [data-model]").forEach(hint); }
  catch (e) { showErr(`Could not load the model list: ${e.message}`); }
}

const showErr = (msg) => { const el = $("#mmError"); el.textContent = msg; el.hidden = !msg; };

async function saveSettings(e) {
  e.preventDefault();
  if (e.submitter?.value === "close") return $("#modelsDialog").close();
  const val = (k) => $(`#mmBody [data-model="${k}"]`).value.trim();
  const body = {
    multimodel_enabled: $("#mmEnabled").checked,
    default_model: val("default_model"), fallback_model: val("fallback_model"),
    seat_models: Object.fromEntries([...mm.seats.map((x) => x.key), "chair"].map((k) => [k, val(k)])),
    max_cost_per_run_usd: Number($("#mmRunCap").value), max_cost_per_month_usd: Number($("#mmMonthCap").value),
  };
  const token = $("#mmAdmin").value;
  $("#mmSave").disabled = true;
  const r = await fetch("/api/settings", { method: "PUT", headers: { "content-type": "application/json", "x-admin-token": token }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  $("#mmSave").disabled = false;
  if (!r.ok) return showErr(j.error || "Could not save the settings.");
  sessionStorage.setItem("roastAdmin", token);
  mm.enabled = j.settings.multimodel_enabled;
  syncRunToggle();
  refreshCosts();
  $("#modelsDialog").close();
  mm.toast(mm.enabled ? "Saved. Multi model council is on." : "Saved. Multi model council is off.");
}

// ------------------------------------------------------------- estimate + confirm
/**
 * Show the estimate for this run. Resolves to { estimate_id } when the user confirms,
 * { quick: true } when they pick quick mode instead, or null when they cancel or it is blocked.
 */
export async function confirmEstimate(prompt, mode) {
  const r = await fetch("/api/estimate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt, mode }) });
  const e = await r.json().catch(() => ({}));
  if (!r.ok) { mm.toast(e.error || "Could not estimate the cost."); return null; }
  const dlg = $("#estimateDialog");
  const rows = e.per_seat.map((p) => `<tr><td>${esc(ROLE_NAME(p.seat))}</td><td class="m">${esc(p.model || "not set")}</td><td class="n">${usd(p.usd)}</td></tr>`).join("") +
    `<tr><td>The Chair</td><td class="m">${esc(e.chair.model || "not set")}</td><td class="n">${usd(e.chair.usd)}</td></tr>`;
  $("#estimateBody").innerHTML = `
    <h3>Cost estimate</h3>
    <p class="muted">Nothing has been spent yet. This is what the ${e.mode === "quick" ? "quick council" : "full council"} should cost, at list prices.</p>
    <div class="est-top">
      <div><span class="label">This run</span><b>${usd(e.total_usd)}</b><small>cap ${usd(e.run_cap_usd)}</small></div>
      <div><span class="label">Left this month</span><b>${usd(e.month.remaining_usd)}</b><small>${usd(e.month.spent_usd)} of ${usd(e.month.cap_usd)} spent</small></div>
    </div>
    ${e.blocked ? `<p class="est-block">${esc(e.blocked_reason)}</p>${e.problems.length ? `<ul class="est-problems">${e.problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}` : ""}
    <table class="scorecard est-table"><thead><tr><th>Seat</th><th>Model</th><th>Estimate</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="muted est-notes">${e.calls} calls. ${e.quick_note ? `${esc(e.quick_note)} ` : ""}${e.optional_vote_usd ? `If the room splits, the vote round adds about ${usd(e.optional_vote_usd)}. ` : ""}Fallback model: ${esc(e.fallback_model || "not set")}. The run stops by itself before a call that could pass a cap.${e.prices_stale ? " Prices are older than 24 hours because OpenRouter could not be reached." : ""}</p>
    <div class="est-actions">
      ${e.blocked ? "" : `<button class="pill" type="button" data-act="run">Run the council</button>`}
      ${e.blocked && e.blocked !== "setup" && e.mode !== "quick" ? `<button class="pill" type="button" data-act="quick">Try quick mode</button>` : ""}
      ${e.blocked ? `<button class="ghost" type="button" data-act="models">Change models</button>` : ""}
      <button class="ghost" type="button" data-act="cancel">Cancel</button>
    </div>`;
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; dlg.removeEventListener("close", onClose); if (dlg.open) dlg.close(); resolve(v); };
    const onClose = () => finish(null);
    dlg.addEventListener("close", onClose);
    $$("#estimateBody [data-act]").forEach((b) => b.addEventListener("click", () => {
      const a = b.dataset.act;
      if (a === "run") finish({ estimate_id: e.id });
      else if (a === "quick") finish({ quick: true });
      else { finish(null); if (a === "models") openSettings(); }
    }));
    dlg.showModal();
  });
}
