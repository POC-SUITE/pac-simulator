"use strict";

// ================================================================ helpers
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const eur = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
const eur2 = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (v, d = 1) => (v === null || v === undefined || isNaN(v)) ? "–" : (v * 100).toFixed(d) + "%";
const spct = (v, d = 1) => (v === null || v === undefined || isNaN(v)) ? "–" : (v >= 0 ? "+" : "") + (v * 100).toFixed(d) + "%";
const num = (v, d = 2) => v === null || v === undefined ? "–" : v.toFixed(d);
const fmtDate = d => { const [y, m, dd] = d.split("-"); return dd ? `${dd}/${m}/${y}` : `${m}/${y}`; };
const mon = s => { const [y, m] = s.split("-"); return new Date(+y, +m - 1, 1).toLocaleString("en-GB", { month: "short" }) + " " + y.slice(2); };
const compactEur = v => Math.abs(v) >= 1e6 ? "€" + (v / 1e6).toFixed(1) + "M" : Math.abs(v) >= 1e4 ? "€" + Math.round(v / 1e3) + "k" : eur.format(v);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const yrsM = m => m >= 12 ? `${(m / 12).toFixed(1)} yrs` : `${m} mo`;
const cls = v => v > 0 ? "pos" : v < 0 ? "neg" : "";
const numOrNull = v => (v === "" || v === null || isNaN(parseFloat(v))) ? null : parseFloat(v);

const KIND_LABEL = { etf: "ETF", stock: "Stock", crypto: "Crypto", bond: "Bond", private: "Private markets", manual: "Fixed return", cash: "Cash" };
const unitsFmt = n => (+n).toLocaleString("en-GB", { maximumFractionDigits: 6 });
function statementLine(a) {
  // what the broker statement says: units x price on date, custody
  if (a.nominal) return `${esc(a.nominal)} nominal × ${a.unit_price}%${a.price_date ? " · " + fmtDate(a.price_date) : ""}`;
  if (a.units == null) return "";
  return `${unitsFmt(a.units)} ${a.units === 1 ? "unit" : "units"} × ${eur2.format(a.unit_price)}${a.price_date ? " · " + fmtDate(a.price_date) : ""}${a.custody ? " · custody: " + esc(a.custody) : ""}`;
}
const PRICED = new Set(["etf", "stock", "crypto"]);
const AUTO_KINDS = new Set(["bond", "private", "cash"]);   // return worked out by the app when left empty

function renderAutoTags() {
  const auto = (lastResult && lastResult.auto) || {};
  $$("#assets tbody tr[data-id]").forEach(tr => {
    const box = $(".auto-ret", tr); if (!box) return;
    const a = portfolio.assets.find(x => x.id === tr.dataset.id);
    const info = auto[tr.dataset.id];
    const r = info && info.annual_return != null ? info.annual_return : null;
    box.innerHTML = a && a.annual_return == null && info
      ? `<span class="tag ok" title="${esc(info.note)}">auto ${r != null ? pct(r, 2) : "· history"}</span>` : "";
  });
}

let portfolio = null, profileId = null, profileList = [];
let lastResult = null, lastExposure = null, lastPast = null, lastAnalysis = null;
const pacState = { pct: {}, extra: new Set() };   // My PAC editing state
let perfYears = 5, timer = null, runId = 0;
let holdDirty = false;
let bridgeUrl = "", productsDirty = true;   // data bridge and whether the list of products you added must be reloaded
let prefs = {}, prefTimer = null;
const pref = (k, d) => prefs[k] ?? localStorage.getItem(k) ?? d;
function setPref(k, v) {
  prefs[k] = v;
  try { localStorage.setItem(k, v); } catch (e) { /* ignore */ }
  clearTimeout(prefTimer);
  prefTimer = setTimeout(() => api("/api/prefs", { method: "PUT", body: JSON.stringify(prefs) }).catch(() => {}), 300);
}

// everything runs in this page (engine.js + backend.js): no server
async function api(path, opts = {}) {
  return structuredClone(await BACKEND.call(path, opts));
}
function setStatus(text, busy = false) { const s = $("#status"); s.textContent = text; s.classList.toggle("busy", busy); }

// ================================================================ navigation
function showPage(name) {
  if (!$("#page-" + name)) name = name === "products" ? "holdings" : "home";
  if (holdDirty && name !== "holdings") askSaveHoldings();
  $$(".page").forEach(p => p.hidden = p.id !== "page-" + name);
  $$(".nav button").forEach(b => b.classList.toggle("active", b.dataset.page === name));
  setPref("page", name);
  redrawVisible();
}
const OLD_TABS = { detail: "holdings", climate: "projection", analytics: "projection" };
function showTab(group, name) {
  name = OLD_TABS[name] || name;
  $$(`[data-tabs="${group}"] button`).forEach(b => b.classList.toggle("active", b.dataset.tab === name));
  $$(`[id^="tab-${group}-"]`).forEach(t => t.hidden = t.id !== `tab-${group}-${name}`);
  setPref("tab-" + group, name);
  if (group === "forecast" && name === "holdings") { loadHoldingsForecast(); if (!$("#detail-body").innerHTML) loadDetail(); }
  if (group === "forecast" && name === "compare") openCompare();
  redrawVisible();
}
function redrawVisible() {
  // SVG charts measure their box: redraw when they become visible
  requestAnimationFrame(() => {
    if (lastResult) { drawFan(lastResult); drawMiniFan(lastResult); }
    if (lastPast) drawPerf();
  });
}

// ================================================================ settings
function syncHorizon() {
  const y = (parseInt($("#s-years").value) || 0) + (parseInt($("#s-months").value) || 0) / 12;
  if (document.activeElement !== $("#plan-years")) $("#plan-years").value = Math.max(1, Math.round(y));
}
function loadSettings() {
  const st = portfolio.settings;
  $("#s-years").value = Math.floor((st.months || 36) / 12);
  $("#s-months").value = (st.months || 36) % 12;
  $("#s-target").value = st.target ?? "";
  $("#s-inflation").checked = st.inflation_auto !== false;
  $("#s-extend").checked = st.extend_history !== false;
  $("#s-climate").checked = !!st.climate;
  if (document.activeElement !== $("#plan-target")) $("#plan-target").value = st.target ?? "";
  const have = portfolio.assets.filter(a => a.enabled !== false).reduce((t, a) => t + (+a.value || 0), 0);
  $("#plan-already-note").textContent = `${eur.format(have)} invested today`;
  syncHorizon();
}
function readSettings() {
  const st = portfolio.settings;
  st.months = Math.max(1, (parseInt($("#s-years").value) || 0) * 12 + (parseInt($("#s-months").value) || 0));
  const t = parseFloat($("#s-target").value);
  st.target = isNaN(t) || t <= 0 ? null : t;
  st.inflation_auto = $("#s-inflation").checked;
  st.inflation = 0;
  st.sims = 10000;
  st.extend_history = $("#s-extend").checked;
  st.climate = $("#s-climate").checked;
}

// ================================================================ holdings editor
function rowHtml(a) {
  const k = a.kind, priced = PRICED.has(k), cash = k === "cash";
  const ret = a.annual_return === null || a.annual_return === undefined ? "" : +(a.annual_return * 100).toFixed(3);
  const vol = a.volatility ? +(a.volatility * 100).toFixed(2) : "";
  const gov = a.gov_share ? +(a.gov_share * 100).toFixed(1) : "";
  const tax = a.tax === null || a.tax === undefined || a.tax === "" || cash ? "" : +(a.tax * 100).toFixed(1);
  const tag = priced ? (a._err ? `<span class="tag err">${esc(a._err)}</span>` : a.symbol ? `<span class="tag ok">${esc(a.symbol)}</span>`
    : a._busy ? `<span class="tag">${a._busy === "map" ? "new product: looking it up on the internet…" : "looking up…"}</span>` : "") : "";
  const sub = [`<span class="kind-tag">${KIND_LABEL[k] || k}</span>`, statementLine(a)].filter(Boolean).join("");
  return `
    <td><input type="checkbox" data-f="enabled" ${a.enabled === false ? "" : "checked"} title="Include in the forecast"></td>
    <td><input class="name" data-f="name" value="${esc(a.name)}" ${priced ? 'data-ac="1" autocomplete="off"' : ""}><div class="sym">${sub}</div></td>
    <td>${k === "cash" || k === "manual" ? `<span class="sym">—</span>` : `<input class="isin" data-f="isin" value="${esc(a.isin || "")}"
        placeholder="${priced || k === "bond" ? "ISIN, name or ticker" : "ISIN (optional)"}" ${priced ? 'data-ac="1" autocomplete="off"' : ""}><div class="sym">${tag}</div>`}</td>
    <td><input class="num" type="number" step="10" data-f="cost_basis" value="${a.cost_basis ?? ""}" placeholder="= value" ${cash ? "disabled" : ""}></td>
    <td><input class="num" type="number" step="10" data-f="value" value="${a.value ?? 0}"></td>
    <td><input class="num" type="number" step="1" data-f="monthly" value="${a.monthly ?? 0}"></td>
    <td class="adv"><select data-f="kind">${Object.entries(KIND_LABEL).map(([v, l]) => `<option value="${v}" ${v === k ? "selected" : ""}>${l}</option>`).join("")}</select></td>
    <td class="adv"><input class="num" type="number" step="0.1" data-f="annual_return" value="${ret}" placeholder="${priced ? "history" : AUTO_KINDS.has(k) ? "auto" : "0"}"><div class="sym auto-ret"></div></td>
    <td class="adv"><input class="num" type="number" step="0.5" data-f="volatility" value="${vol}" ${k === "manual" || k === "bond" || k === "private" ? "" : "disabled"} placeholder="${priced ? "hist." : AUTO_KINDS.has(k) ? "auto" : "0"}"></td>
    <td class="adv"><input class="num" type="number" step="1" min="0" max="100" data-f="gov_share" value="${gov}" ${k === "etf" || k === "manual" || k === "bond" ? "" : "disabled"} placeholder="0"></td>
    <td class="adv"><input class="num" type="number" step="0.5" data-f="tax" value="${tax}" ${cash ? "disabled" : ""} placeholder="${k === "crypto" ? "33" : "26"}"></td>
    <td class="adv">${k === "etf" || k === "stock" ? `<input class="proxy" data-f="proxy" value="${a.proxy && a.proxy !== "auto" ? esc(a.proxy) : ""}" placeholder="auto">` : `<span class="sym">—</span>`}</td>
    <td class="num weight"></td>
    <td><button class="icon" data-del title="Remove">✕</button></td>`;
}

function renderAssets() {
  const tb = $("#assets tbody");
  tb.innerHTML = "";
  sortSections();
  const totals = {};
  portfolio.assets.forEach(a => { if (a.section && a.enabled !== false) totals[a.section] = (totals[a.section] || 0) + (+a.value || 0); });
  let lastSection = null;
  portfolio.assets.forEach(a => {
    if (a.section && a.section !== lastSection) {
      const h = document.createElement("tr");
      h.className = "section-row";
      const n = portfolio.assets.filter(x => x.section === a.section).length;
      h.innerHTML = `<td></td><td colspan="3">${esc(a.section)} <span class="sym">· ${n} ${n === 1 ? "position" : "positions"}</span></td>
        <td class="num">${eur2.format(totals[a.section] || 0)}</td><td colspan="9"></td>`;
      tb.appendChild(h);
    }
    lastSection = a.section || null;
    const tr = document.createElement("tr");
    tr.dataset.id = a.id;
    tr.className = a.enabled === false ? "off" : "";
    tr.innerHTML = rowHtml(a);
    tb.appendChild(tr);
  });
  renderTotals();
  fillDetailSelect();
  renderAutoTags();
  renderRecon();
  renderPac();
}

const SECTIONS = ["Securities account", "Private Markets", "Fixed income", "Crypto wallet", "Cash"];
// When the holdings are grouped by statement section, put a holding in the section of its type
// and keep the list in section order (new holdings would otherwise land under the last group).
function placeInSection(a, oldKind) {
  if (!portfolio.assets.some(x => x.section)) return;
  if (!a.section || (oldKind && a.section === SECTION_OF[oldKind])) a.section = SECTION_OF[a.kind] || "Securities account";
  sortSections();
}
function sortSections() {
  if (!portfolio.assets.some(x => x.section)) return;
  portfolio.assets.forEach(x => { if (!x.section) x.section = SECTION_OF[x.kind] || "Securities account"; });
  const order = s => { const i = SECTIONS.indexOf(s); return i < 0 ? SECTIONS.length : i; };
  const pos = new Map(portfolio.assets.map((x, i) => [x.id, i]));
  portfolio.assets.sort((x, y) => order(x.section) - order(y.section) || pos.get(x.id) - pos.get(y.id));
}
const SECTION_OF = { etf: "Securities account", stock: "Securities account", manual: "Securities account",
  private: "Private Markets", bond: "Fixed income", crypto: "Crypto wallet", cash: "Cash" };

function renderRecon() {
  const st = (portfolio.statement = portfolio.statement || { totals: {} });
  st.totals = st.totals || {};
  const sums = {}, counts = {};
  portfolio.assets.filter(a => a.enabled !== false).forEach(a => {
    const s = a.section || SECTION_OF[a.kind] || "Securities account";
    sums[s] = (sums[s] || 0) + (+a.value || 0); counts[s] = (counts[s] || 0) + 1;
  });
  const secs = [...SECTIONS, ...Object.keys(sums).filter(s => !SECTIONS.includes(s))].filter(s => sums[s] || st.totals[s] != null);
  const mark = (app, stv) => stv == null || stv === "" ? `<span class="muted">—</span>`
    : Math.abs(app - stv) < 0.005 ? `<span class="ok">✓</span>` : `<span class="ko">${app - stv >= 0 ? "+" : ""}${eur2.format(app - stv)}</span>`;
  const totApp = Object.values(sums).reduce((x, y) => x + y, 0);
  const totSt = st.totals.Total != null ? st.totals.Total
    : secs.some(s => st.totals[s] != null) ? secs.reduce((x, s) => x + (+st.totals[s] || 0), 0) : null;
  $("#recon").innerHTML = `<thead><tr><th>Section</th><th class="num">Positions</th><th class="num">In the app</th>
      <th class="num">On the statement</th><th class="num">Check</th></tr></thead>
    <tbody>${secs.map(s => `<tr><td>${esc(s)}</td><td class="num">${counts[s] || 0}</td><td class="num">${eur2.format(sums[s] || 0)}</td>
      <td class="num"><input type="number" step="0.01" data-sec="${esc(s)}" value="${st.totals[s] ?? ""}" placeholder="type it"></td>
      <td class="num">${mark(sums[s] || 0, st.totals[s])}</td></tr>`).join("")}</tbody>
    <tfoot><tr><td>Total</td><td class="num">${Object.values(counts).reduce((x, y) => x + y, 0)}</td><td class="num">${eur2.format(totApp)}</td>
      <td class="num">${totSt == null ? "—" : eur2.format(totSt)}</td><td class="num">${mark(totApp, totSt)}</td></tr></tfoot>`;
  $("#recon-sub").textContent = st.date ? `statement of ${fmtDate(st.date)}` : "";
}

function initRecon() {
  $("#recon").addEventListener("change", e => {
    const s = e.target.dataset.sec; if (!s) return;
    const v = numOrNull(e.target.value);
    portfolio.statement.totals[s] = v;
    delete portfolio.statement.totals.Total;
    renderRecon();
    if (holdDirty) markDirty(); else saveProfile().then(markSaved).catch(() => {});
  });
}

function renderTotals() {
  const on = portfolio.assets.filter(a => a.enabled !== false);
  const totV = on.reduce((s, a) => s + (+a.value || 0), 0);
  const totM = on.reduce((s, a) => s + (+a.monthly || 0), 0);
  $$("#assets tbody tr[data-id]").forEach(tr => {
    const a = portfolio.assets.find(x => x.id === tr.dataset.id);
    $(".weight", tr).textContent = a && a.enabled !== false && totV ? pct((+a.value || 0) / totV) : "–";
  });
  const totP = on.reduce((s, a) => s + (a.cost_basis != null && a.cost_basis !== "" ? +a.cost_basis : +a.value || 0), 0);
  const gain = totV - totP;
  $("#assets tfoot").innerHTML = `<tr><td></td><td colspan="2">Total (${on.length} holdings)${Math.abs(gain) >= 0.5 ? ` · <span class="${gain >= 0 ? "pos" : "neg"}">${gain >= 0 ? "+" : ""}${eur.format(gain)} gain</span>` : ""}</td>
    <td class="num">${eur.format(totP)}</td><td class="num">${eur.format(totV)}</td><td class="num">${eur.format(totM)}/mo</td><td class="adv" colspan="6"></td><td></td><td></td></tr>`;
}

function onAssetInput(e) {
  const tr = e.target.closest("tr"); if (!tr) return;
  const a = portfolio.assets.find(x => x.id === tr.dataset.id);
  const f = e.target.dataset.f; if (!a || !f) return;
  const v = e.target.type === "checkbox" ? e.target.checked : e.target.value;
  if (f === "enabled") { a.enabled = v; tr.className = v ? "" : "off"; }
  else if (f === "kind") {
    const oldKind = a.kind;
    a.kind = v;
    placeInSection(a, oldKind);
    if (!PRICED.has(v)) delete a.symbol;
    if (v === "crypto" && (a.tax === undefined || a.tax === null)) a.tax = 0.33;
    renderAssets();
  }
  else if (f === "name") a.name = v;
  else if (f === "isin") return;                       // handled on change / autocomplete
  else if (f === "proxy") a.proxy = v.trim() || "auto";
  else if (["annual_return", "volatility", "gov_share", "tax"].includes(f)) { const n = numOrNull(v); a[f] = n === null ? null : n / 100; }
  else { a[f] = numOrNull(v) ?? (f === "cost_basis" ? null : 0); if (f === "monthly") { pacState.dirty = false; renderPac(); } }
  if (f === "value") askValueDate();
  renderTotals();
  renderRecon();
  markDirty();
}

async function resolveAsset(a, q) {
  a.isin = q; delete a.symbol; delete a._err;
  if (!q || !PRICED.has(a.kind)) { renderAssets(); markDirty(); return; }
  a._busy = true; renderAssets();
  try {
    let info;
    try { info = await api("/api/resolve?q=" + encodeURIComponent(q)); }
    catch (err) {
      // a product the app doesn't know yet: look it up online now, then use it
      if (!/Not mapped yet/.test(err.message) || !bridgeUrl) throw err;
      a._busy = "map"; renderAssets();
      const m = await api("/api/products/map", { method: "POST", body: JSON.stringify({ q }) });
      productsDirty = true;
      info = m.bond ? { symbol: null, name: m.name, kind: "bond" } : await api("/api/resolve?q=" + encodeURIComponent(q));
    }
    a.symbol = info.symbol;
    if (!a.name || a.name.startsWith("New ")) a.name = info.name;
    if (info.kind && info.kind !== a.kind) { const ok = a.kind; a.kind = info.kind; placeInSection(a, ok); if (a.kind === "crypto" && a.tax == null) a.tax = 0.33; }
  } catch (err) { a._err = err.message; }
  a._busy = false;
  renderAssets();
  markDirty();
}

function addAsset(kind) {
  const id = "a" + Date.now();
  const base = { id, kind, value: 0, monthly: 0, enabled: true, name: `New ${KIND_LABEL[kind].toLowerCase()}` };
  if (kind === "etf" || kind === "stock") Object.assign(base, { isin: "", annual_return: null });
  if (kind === "crypto") Object.assign(base, { isin: "", annual_return: null, tax: 0.33 });
  if (kind === "bond") Object.assign(base, { isin: "", annual_return: null, volatility: null });
  if (kind === "manual") Object.assign(base, { annual_return: 0.04, volatility: 0 });
  if (kind === "private") Object.assign(base, { isin: "", annual_return: null, volatility: null });
  if (kind === "cash") Object.assign(base, { name: "Cash account", annual_return: null, tax: 0.26 });
  portfolio.assets.push(base);
  placeInSection(base);
  renderAssets();
  const inp = $(`tr[data-id="${id}"] input.isin`) || $(`tr[data-id="${id}"] input.name`);
  if (inp) { inp.focus(); inp.select(); }
  markDirty();
}

// ---------------------------------------------------------------- autocomplete
const ac = { input: null, items: [], sel: -1, timer: null, seq: 0 };
function acClose() { $("#ac").hidden = true; ac.input = null; ac.items = []; }
function acPosition() {
  const r = ac.input.getBoundingClientRect(), box = $("#ac");
  box.style.left = Math.min(r.left, window.innerWidth - 440) + "px";
  box.style.top = (r.bottom + 4) + "px";
}
async function acQuery(input) {
  const q = input.value.trim();
  if (q.length < 2) { acClose(); return; }
  const seq = ++ac.seq;
  const items = await api("/api/search?q=" + encodeURIComponent(q)).catch(() => []);
  if (seq !== ac.seq || document.activeElement !== input) return;
  ac.input = input; ac.items = items; ac.sel = items.length ? 0 : -1;
  const box = $("#ac");
  box.innerHTML = items.length ? items.map((it, i) => `<div class="ac-item ${i === 0 ? "sel" : ""}" data-i="${i}">
      <b>${esc(it.name)}</b><span class="k tag">${KIND_LABEL[it.kind] || it.type}</span>
      <small>${it.isin ? esc(it.isin) + " · " : ""}${esc(it.symbol)}${it.exchange ? " · " + esc(it.exchange) : ""}</small></div>`).join("")
    : `<div class="ac-empty">No match. Press Enter to look up "${esc(q)}" directly.</div>`;
  box.hidden = false;
  acPosition();
}
function acPick(i) {
  const it = ac.items[i], input = ac.input; if (!it || !input) return;
  const tr = input.closest("tr");
  const a = portfolio.assets.find(x => x.id === tr.dataset.id);
  acClose();
  const oldKind = a.kind;
  a.kind = it.kind || a.kind;
  if (a.kind !== oldKind) placeInSection(a, oldKind);
  if (a.kind === "crypto" && a.tax == null) a.tax = 0.33;
  a.name = it.name;
  a._picked = Date.now();      // the text typed so far must not be looked up on top of this choice
  delete a._err;
  if (it.isin) { resolveAsset(a, it.isin); }       // verified catalog entry
  else { a.isin = it.symbol; a.symbol = it.symbol; renderAssets(); markDirty(); }
}
function initAutocomplete() {
  const tb = $("#assets tbody");
  tb.addEventListener("input", e => {
    if (!e.target.dataset.ac) return;
    clearTimeout(ac.timer);
    const inp = e.target;
    ac.timer = setTimeout(() => acQuery(inp), 220);
  });
  tb.addEventListener("keydown", e => {
    if (!e.target.dataset.ac) return;
    const box = $("#ac");
    if (!box.hidden && ac.items.length && ["ArrowDown", "ArrowUp"].includes(e.key)) {
      e.preventDefault();
      ac.sel = (ac.sel + (e.key === "ArrowDown" ? 1 : -1) + ac.items.length) % ac.items.length;
      $$(".ac-item", box).forEach((el, i) => el.classList.toggle("sel", i === ac.sel));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!box.hidden && ac.sel >= 0) acPick(ac.sel);
      else if (e.target.dataset.f === "isin") { acClose(); e.target.blur(); }
    } else if (e.key === "Escape") acClose();
  });
  tb.addEventListener("focusout", e => {
    if (!e.target.dataset.ac) return;
    setTimeout(() => { if (ac.input === e.target || !ac.input) acClose(); }, 180);
  });
  tb.addEventListener("change", e => {
    if (e.target.dataset.f !== "isin") return;
    const tr = e.target.closest("tr"), a = portfolio.assets.find(x => x.id === tr.dataset.id);
    const q = e.target.value.trim().toUpperCase();
    if (q === (a.isin || "").toUpperCase()) return;
    setTimeout(() => {
      if (a._picked && Date.now() - a._picked < 1500) return;
      if (a.isin?.toUpperCase() !== q && !a._busy) resolveAsset(a, q);
    }, 200);
  });
  $("#ac").addEventListener("mousedown", e => { const it = e.target.closest(".ac-item"); if (it) { e.preventDefault(); acPick(+it.dataset.i); } });
  window.addEventListener("scroll", () => ac.input && acPosition(), true);
}

// ================================================================ simulation
function schedule(delay = 600) { clearTimeout(timer); timer = setTimeout(run, delay); }
function markDirty() { holdDirty = true; $("#hold-bar").hidden = false; }
function clearDirty() { holdDirty = false; $("#hold-bar").hidden = true; $("#hold-date-wrap").hidden = true; }
function saveHoldings() {
  if (!holdDirty) return;
  // values were retyped: they all refer to the date in the bar (today unless changed)
  if (!$("#hold-date-wrap").hidden && $("#hold-date").value) portfolio.settings.values_as_of = $("#hold-date").value;
  clearDirty(); schedule(0);   // run() saves the profile and recalculates
}
async function discardHoldings() { clearDirty(); await loadProfile(profileId); }
function askSaveHoldings() {
  if (confirm("You changed your holdings without saving.\n\nOK = save the changes and update the forecast\nCancel = discard them")) saveHoldings();
  else discardHoldings();
}
function fullPortfolio() {
  return { settings: portfolio.settings, statement: portfolio.statement, assets: portfolio.assets.map(({ _busy, _err, _picked, ...a }) => a) };
}
function cleanPortfolio() {
  const f = fullPortfolio();
  const bad = new Set(portfolio.assets.filter(a => a._err).map(a => a.id));
  f.assets = f.assets.filter(a => !(PRICED.has(a.kind) && (!(a.isin || a.symbol) || bad.has(a.id))));
  return f;
}
async function saveProfile(extra = {}) {
  if (!profileId) return;
  await api(`/api/profiles/${profileId}`, { method: "PATCH", body: JSON.stringify({ portfolio: fullPortfolio(), ...extra }) });
}
function markSaved() { $("#p-saved").textContent = "Saved automatically · " + new Date().toLocaleString("en-GB"); }

async function run() {
  readSettings();
  const my = ++runId;
  const body = cleanPortfolio();
  if (!body.assets.some(a => a.enabled !== false)) { setStatus("Add at least one holding"); saveProfile().catch(() => {}); return; }
  setStatus("Updating prices and simulating…", true);
  try {
    const res = await api("/api/simulate", { method: "POST", body: JSON.stringify({ portfolio: body, save: fullPortfolio(), profile_id: profileId }) });
    if (my !== runId) return;
    markSaved();
    let changed = false;
    for (const a of portfolio.assets) if (res.symbols[a.id] && a.symbol !== res.symbols[a.id]) { a.symbol = res.symbols[a.id]; changed = true; }
    if (changed && !$("#assets").contains(document.activeElement)) renderAssets();
    lastResult = res;
    renderForecast(res);
    const dates = res.assets.map(a => a.stats && a.stats.last_date).filter(Boolean).sort();
    setStatus(dates.length ? `Prices as of ${fmtDate(dates[dates.length - 1])}` : "Forecast ready");
    runAnalysis(body, my);
    if (!$("#tab-forecast-holdings").hidden && !$("#page-forecast").hidden) loadHoldingsForecast();
    else hfData = null;
    refreshHome(body, my);
    checkAsOf();
  } catch (err) {
    if (my === runId) setStatus("Error: " + err.message);
  }
}

// ================================================================ HOME
async function refreshHome(body, my) {
  try {
    const [ex, past] = await Promise.all([
      api("/api/exposure", { method: "POST", body: JSON.stringify({ portfolio: body }) }),
      api("/api/past", { method: "POST", body: JSON.stringify({ portfolio: body }) }),
    ]);
    if (my !== runId) return;
    lastExposure = ex; lastPast = past;
    renderHome();
    renderExposure();
    if (!$("#tab-forecast-holdings").hidden && !$("#page-forecast").hidden && !$("#detail-body").innerHTML) loadDetail();
  } catch (err) { $("#home-sub").textContent = "Error: " + err.message; }
}

function renderHome() {
  const ex = lastExposure, on = portfolio.assets.filter(a => a.enabled !== false);
  const total = on.reduce((t, a) => t + (+a.value || 0), 0);
  const withPaid = on.filter(a => a.cost_basis != null && a.cost_basis !== "" && a.kind !== "cash");
  const paid = withPaid.reduce((t, a) => t + (+a.cost_basis || 0), 0);
  const paidValue = withPaid.reduce((t, a) => t + (+a.value || 0), 0);
  const monthly = on.reduce((t, a) => t + (+a.monthly || 0), 0);
  const s = lastResult && lastResult.summary;
  const card = (label, value, foot, hero) => `<div class="kpi ${hero ? "hero" : ""}"><div class="label">${label}</div><div class="value">${value}</div><div class="foot">${foot}</div></div>`;
  const future = s ? card(`In ${horizonText(s.months)} you could have`, eur.format(s.net.p50),
      `likely between ${compactEur(s.net.p10)} and ${compactEur(s.net.p90)}${s.real_terms ? " · in today's money" : ""} · after tax`
      + (s.target ? `<br><b>${pct(s.prob_target, 0)} chance</b> of reaching your goal of ${eur.format(s.target)}` : ""), true)
    : card("In a few years", "…", "calculating");
  const cards = [card("What you have today", eur.format(total), `${on.length} holdings`)];
  if (withPaid.length) {
    const g = paidValue - paid;
    const partial = withPaid.length < on.filter(a => a.kind !== "cash").length;
    cards.push(card("What you put in", eur.format(paid), partial ? `on ${withPaid.length} holdings where you entered it` : "total paid for your holdings"));
    cards.push(card("What you gained", `<span class="${cls(g)}">${g >= 0 ? "+" : ""}${eur.format(g)}</span>`, `${spct(paid ? g / paid : null)} on what you put in`));
  } else {
    cards.push(card("Monthly plan", eur.format(monthly), `${eur.format(monthly * 12)} a year · edit it below`));
  }
  cards.push(future);
  $("#home-kpis").innerHTML = cards.join("");
  $("#home-sub").textContent = `${profileList.find(p => p.id === profileId)?.name || ""} · ${eur.format(total)}`;

  donut($("#alloc-donut"), ex.classes, "Total", compactEur(total), v => eur.format(v));
  drawPerf();
  renderPac();

  const posColors = { etf: "var(--c1)", stock: "var(--c4)", crypto: "var(--c3)", bond: "var(--c2)", private: "var(--c7)", manual: "var(--c6)", cash: "var(--c8)" };
  $("#top-positions").innerHTML = `<div class="pos-list">${ex.positions.slice(0, 6).map(p => `
    <div class="pos-row" data-id="${p.id}">
      <span class="tico" style="background:${posColors[p.kind] || "var(--c5)"}">${esc(initials(p.name))}</span>
      <span class="nm">${esc(p.name)}<small>${KIND_LABEL[p.kind] || p.kind}${p.sector ? " · " + esc(p.sector) : ""}</small></span>
      <span class="val">${eur2.format(p.value)}</span><span class="wt">${pct(p.weight)}</span>
    </div>`).join("")}</div>`;
  $$("#top-positions .pos-row").forEach(r => r.addEventListener("click", () => {
    showPage("forecast"); showTab("forecast", "holdings"); openDetail(r.dataset.id);
  }));
}

function initials(name) {
  const words = (name || "?").replace(/^(iShares|Xtrackers|Vanguard|Amundi|WisdomTree|Ossiam|Trade Republic)\s+(Core\s+)?/i, "")
    .replace(/[^A-Za-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  return ((words[0] || "?")[0] + (words[1] ? words[1][0] : (words[0] || "")[1] || "")).toUpperCase();
}

function drawPerf() {
  const past = lastPast; if (!past) return;
  const el = $("#perf-chart");
  const p = past.periods[String(perfYears)];
  const names = list => list.map(x => esc(x.name)).join(", ");
  const left = past.not_priced.length
    ? `<div>Not in this chart (no market price history): ${names(past.not_priced)} · ${eur.format(past.not_priced_value)}.</div>` : "";
  if (!p || p.empty) {
    el.innerHTML = `<p class="muted" style="padding:20px 0">None of your ETFs or stocks existed ${perfYears} years ago.</p>`;
    $("#perf-sub").textContent = "";
    $("#perf-note").innerHTML = left;
    return;
  }
  $("#perf-sub").innerHTML = `To have today's <b>${eur.format(p.now)}</b> in these holdings, ${perfYears} ${perfYears === 1 ? "year" : "years"} ago
    you would have invested <b>${eur.format(p.then)}</b>: <b class="${cls(p.ret)}">${spct(p.ret)}</b>${perfYears > 1 ? ` (${spct(p.ann)} a year)` : ""}`;
  if (el.offsetParent) {
    lineChart(el, {
      labels: p.dates, xfmt: d => mon(d.slice(0, 7)), yfmt: compactEur,
      series: [{ values: p.values, color: "var(--accent)", width: 2.4 }],
      area: { values: p.values, fill: "var(--accent-soft)" },
      tip: i => `<b>${fmtDate(p.dates[i])}</b><br>${eur.format(p.values[i])}<br>${spct(p.values[i] / p.values[0] - 1)} since start`,
    });
  }
  $("#perf-note").innerHTML = `<div>Real market prices, before tax, ${p.included.length} ETFs and stocks.</div>
    ${p.late.length ? `<div>Left out of this period (listed later): ${p.late.map(x => `${esc(x.name)} (${x.since})`).join(", ")}.</div>` : ""}
    ${left}`;
}

function renderExposure() {
  const ex = lastExposure;
  $("#exp-total").textContent = eur.format(ex.total);
  donut($("#exp-classes"), ex.classes, "Total", compactEur(ex.total), v => eur.format(v));
  bars($("#exp-regions"), ex.regions.map(r => ({ name: r.name, weight: r.weight, sub: eur.format(r.value) })), "var(--c2)");
  bars($("#exp-sectors"), ex.sectors.map(r => ({ name: r.name, weight: r.weight, sub: eur.format(r.value) })));
  bars($("#exp-look"), ex.lookthrough.map(r => ({ name: r.name, weight: r.weight, sub: eur2.format(r.value) + " of your money" })), "var(--c4)");
  $("#exp-themes").innerHTML = ex.themes.length ? ex.themes.map(t => `<div class="chip"><b>${esc(t.name)}</b>
    <span>${eur.format(t.value)} · ${pct(t.weight)} of portfolio</span></div>`).join("") : `<p class="muted">No specific themes detected.</p>`;
}

// ---------------------------------------------------------------- holding detail
function fillDetailSelect() {
  const sel = $("#detail-select");
  const cur = pref("detail");
  sel.innerHTML = portfolio.assets.filter(a => a.enabled !== false)
    .sort((a, b) => (+b.value || 0) - (+a.value || 0))
    .map(a => `<option value="${a.id}">${esc(a.name)} — ${eur.format(+a.value || 0)}</option>`).join("");
  if (cur && portfolio.assets.some(a => a.id === cur)) sel.value = cur;
}

function openDetail(id) {
  setPref("detail", id); $("#detail-select").value = id; loadDetail();
  requestAnimationFrame(() => $("#detail-anchor").scrollIntoView({ behavior: "smooth", block: "start" }));
}
let detailSeq = 0;
async function loadDetail() {
  const sel = $("#detail-select");
  if (!sel.value) return;
  setPref("detail", sel.value);
  const a = portfolio.assets.find(x => x.id === sel.value);
  const body = $("#detail-body");
  const seq = ++detailSeq;
  body.innerHTML = `<div class="card"><p class="status busy" style="color:var(--muted)">Loading ${esc(a.name)}…</p></div>`;
  let d = { asset: a };
  try {
    if (PRICED.has(a.kind) && (a.isin || a.symbol))
      d = await api("/api/holding", { method: "POST", body: JSON.stringify({ asset: { ...a }, portfolio: { settings: portfolio.settings } }) });
  } catch (err) { d.error = err.message; }
  if (seq !== detailSeq) return;
  renderDetail(a, d);
}

function renderDetail(a, d) {
  const total = portfolio.assets.filter(x => x.enabled !== false).reduce((s, x) => s + (+x.value || 0), 0) || 1;
  const v = +a.value || 0, basis = a.cost_basis != null ? +a.cost_basis : v;
  const sim = lastResult && lastResult.assets.find(x => x.id === a.id);
  const p = d.profile || {}, st = d.stats || {}, m = d.metrics || {}, mo = d.metrics_own || {};
  const fact = (l, val) => `<div><small>${l}</small><b>${val}</b></div>`;
  const facts = [];
  if (a.nominal) facts.push(fact("Nominal", esc(a.nominal)), fact("Price (% of par)", a.unit_price + "%"));
  else if (a.units != null) facts.push(fact("Units", unitsFmt(a.units)), fact("Price per unit", eur2.format(a.unit_price)));
  if (a.price_date) facts.push(fact("Statement price date", fmtDate(a.price_date)));
  if (a.custody) facts.push(fact("Custody", esc(a.custody)));
  facts.push(
    fact("Weight", pct(v / total)),
    fact("Unrealised gain", a.cost_basis != null ? `<span class="${cls(v - basis)}">${eur2.format(v - basis)}</span>` : "– (no cost basis)"),
    fact("Monthly plan", eur.format(+a.monthly || 0)),
    fact("Tax rate", pct(a.kind === "cash" ? 0.26 : a.tax != null ? a.tax : a.kind === "crypto" ? 0.33 : 0.26 - 0.135 * (a.gov_share || 0), 1)),
  );
  if (PRICED.has(a.kind)) facts.push(
    fact("1 year", `<span class="${cls(st.cagr_1y)}">${spct(st.cagr_1y)}</span>`), fact("3 yrs /yr", spct(st.cagr_3y)),
    fact("5 yrs /yr", spct(st.cagr_5y)), fact("10 yrs /yr", spct(st.cagr_10y)),
    fact("Long-run avg /yr", spct(m.cagr)), fact("Volatility", pct(m.vol)), fact("Max drawdown", `<span class="neg">${pct(m.max_dd, 0)}</span>`),
    fact("Time under water", m.max_underwater_m != null ? yrsM(m.max_underwater_m) : "–"));
  const autoInfo = lastResult && lastResult.auto && lastResult.auto[a.id];
  const effRet = a.annual_return != null ? a.annual_return : autoInfo ? autoInfo.annual_return : null;
  if (!PRICED.has(a.kind)) facts.push(
    fact(a.annual_return == null && autoInfo ? "Expected return (auto)" : "Expected return", effRet != null ? pct(effRet, 2) : "from history"),
    fact("Volatility", a.volatility != null ? pct(a.volatility) : autoInfo && autoInfo.volatility != null ? pct(autoInfo.volatility) : "from history"));
  if (autoInfo && autoInfo.ytm != null) facts.push(fact("Yield to maturity", pct(autoInfo.ytm, 2)), fact("Coupon", autoInfo.coupon + "%"),
    fact("Maturity", fmtDate(autoInfo.maturity)), fact("Duration", autoInfo.duration.toFixed(1) + " yrs"));
  else if (autoInfo && autoInfo.coupon != null) facts.push(fact("Coupon", autoInfo.coupon + "%"), fact("Maturity", fmtDate(autoInfo.maturity)));
  if (sim) facts.push(fact(`Forecast median (${horizonText(lastResult.summary.months)})`, eur.format(sim.net_p50)),
    fact("Pessimistic / optimistic", `${compactEur(sim.net_p10)} / ${compactEur(sim.net_p90)}`));

  let profileHtml = "";
  if (p.sectors && Object.keys(p.sectors).length) {
    const secs = Object.entries(p.sectors).filter(([, w]) => w > 0.001).sort((x, y) => y[1] - x[1]);
    profileHtml = `<div class="grid-1-1">
      <div class="card"><div class="card-head"><h2>Sectors</h2></div><div id="d-sectors"></div></div>
      <div class="card"><div class="card-head"><h2>Top holdings</h2><span class="muted">${p.stock != null ? pct(p.stock, 0) + " stocks" : ""}${p.bond ? " · " + pct(p.bond, 0) + " bonds" : ""}</span></div><div id="d-hold"></div></div></div>`;
    setTimeout(() => {
      bars($("#d-sectors"), secs.map(([n, w]) => ({ name: n, weight: w })));
      bars($("#d-hold"), (p.holdings || []).map(h => ({ name: h.name || h.symbol, weight: h.weight || 0, sub: h.symbol })), "var(--c4)");
    });
  } else if (p.sector || p.industry || p.country) {
    profileHtml = `<div class="card"><div class="card-head"><h2>Company</h2></div>
      <div class="facts">${fact("Sector", esc(p.sector || "–"))}${fact("Industry", esc(p.industry || "–"))}${fact("Country", esc(p.country || "–"))}</div>
      ${p.summary ? `<p class="desc">${esc(p.summary)}${p.summary.length >= 600 ? "…" : ""}</p>` : ""}</div>`;
  }
  const c = d.climate;
  const climateHtml = c ? `<div class="card"><div class="card-head"><h2>Today's market</h2><span class="muted">used only if "Adjust for today's market" is on</span></div>
    <div class="facts">${fact("Volatility now / normal", `${pct(c.vol_now)} / ${pct(c.vol_long)}`)}
      ${fact("Last 12 months vs average", `${spct(c.mom12)} / ${spct(c.avg12)}`)}
      ${fact("Price vs long-term trend", spct(c.trend_dev, 0))}
      ${fact("News tone (30 days)", c.sentiment.n_scored ? `${c.sentiment.score > 0.2 ? "positive" : c.sentiment.score < -0.2 ? "negative" : "mixed"} · ${c.sentiment.n} headlines` : `${c.sentiment.n} headlines, no clear tone`)}
      ${fact("Effect on next 12 months", pp(c.tilt_12m))}</div></div>` : "";
  const proxy = d.proxies && d.proxies.length ? `<p class="note">History before ${fmtDate(st.start).slice(3)} extended with ${d.proxies.map(x => `${esc(x.label)} (from ${x.from.slice(0, 4)})`).join(", ")}.</p>` : "";

  $("#detail-body").innerHTML = `
    <div class="card">
      <div class="d-head">
        <div><h2>${esc(a.name)}</h2><div class="codes">${a.section ? esc(a.section) + " · " : ""}${KIND_LABEL[a.kind]}${a.isin ? " · " + esc(a.isin) : ""}${d.symbol ? " · " + esc(d.symbol) : ""}</div>
          ${a.description ? `<div class="codes">${esc(a.description)}</div>` : ""}</div>
        <div class="big">${eur2.format(v)}<small>${st.last_price ? `price ${eur2.format(st.last_price)} on ${fmtDate(st.last_date)}` : "current value"}</small></div>
      </div>
      ${d.prices ? `<div class="card-head" style="margin:14px 0 4px"><span class="muted">Price in EUR, weekly</span>
        <div class="seg" id="d-range"><button data-y="1">1Y</button><button data-y="5" class="active">5Y</button><button data-y="0">Max</button></div></div>
        <div class="chart" id="d-chart"></div>${proxy}` : ""}
      ${d.error ? `<div class="warn">${esc(d.error)}</div>` : ""}
      <div class="facts" style="margin-top:12px">${facts.join("")}</div>
    </div>
    ${autoInfo && a.annual_return == null ? `<div class="card"><div class="card-head"><h2>How the expected return is worked out</h2></div><p class="desc" style="margin:0">${esc(autoInfo.note)}</p></div>` : ""}
    ${profileHtml}${climateHtml}`;
  const fc = document.createElement("div");
  fc.className = "card"; fc.id = "d-fc";
  fc.innerHTML = `<div class="card-head"><div><h2>Forecast for this holding</h2><p class="card-sub">on its own, with its monthly plan · after tax</p></div></div><div class="fc-body"></div>`;
  $("#detail-body").children[0].after(fc);
  loadHoldingForecast(a);
  if (d.prices) {
    const draw = y => {
      const n = d.prices.dates.length, k = y ? Math.min(n, y * 52 + 1) : n;
      const ds = d.prices.dates.slice(-k), vs = d.prices.values.slice(-k);
      lineChart($("#d-chart"), { labels: ds, xfmt: s => mon(s.slice(0, 7)), yfmt: v => "€" + (v >= 100 ? v.toFixed(0) : v.toFixed(2)),
        series: [{ values: vs, color: "var(--accent)", width: 2 }], area: { values: vs, fill: "var(--accent-soft)" },
        tip: i => `<b>${fmtDate(ds[i])}</b><br>${eur2.format(vs[i])}<br>${spct(vs[i] / vs[0] - 1)} in period` });
    };
    draw(5);
    $$("#d-range button").forEach(b => b.addEventListener("click", () => {
      $$("#d-range button").forEach(x => x.classList.toggle("active", x === b)); draw(+b.dataset.y);
    }));
  }
}

// ================================================================ FORECAST
const horizonText = m => m >= 12 ? `${+(m / 12).toFixed(1)} yrs` : `${m} mo`;

function renderForecast(res) {
  const s = res.summary, base = res.baseline && res.baseline.summary;
  const gain = s.net.p50 - s.invested;
  $("#infl-note").textContent = s.inflation_now != null
    ? `inflation ${pct(s.inflation_now)} now (euro area, ${mon(s.inflation_date)}), then 2% ECB target`
    : "inflation worked out automatically";
  const vs = (cur, b) => base ? `<br>history only: ${eur.format(b)}` : "";
  const cards = [
    { l: "Total invested", v: eur.format(s.invested), f: `today ${eur.format(s.start_value)} + plans` },
    { l: `Median net value · ${horizonText(s.months)}${s.real_terms ? " · today's money" : ""}${base ? " · with climate" : ""}`, v: eur.format(s.net.p50), hero: true,
      f: `<span class="${cls(gain)}">${gain >= 0 ? "+" : ""}${eur.format(gain)}</span> over invested${base ? `<br>history only: ${eur.format(base.net.p50)} (${s.net.p50 - base.net.p50 >= 0 ? "+" : ""}${eur.format(s.net.p50 - base.net.p50)})` : ""}` },
    { l: "Pessimistic (10th pct)", v: eur.format(s.net.p10), f: "worse only 1 time in 10" + vs(s.net.p10, base?.net.p10) },
    { l: "Optimistic (90th pct)", v: eur.format(s.net.p90), f: "better only 1 time in 10" + vs(s.net.p90, base?.net.p90) },
    { l: s.real_terms ? "Real annual return" : "Net annual return", v: pct(s.irr_p50),
      f: (s.real_terms ? `after tax and inflation · ${pct(s.irr_nominal_p50)} before inflation` : "after tax, median") + (base ? `<br>history only: ${pct(base.irr_p50)}` : "") },
    { l: "Chance of a loss", v: pct(s.prob_loss), f: s.real_terms ? "ending below what you put in, in today's money" : "ending below what you put in" },
    s.target ? { l: `Chance of reaching ${eur.format(s.target)}`, v: pct(s.prob_target), f: "net of tax" }
      : { l: "Estimated tax on sale", v: eur.format(s.tax_p50), f: `gross median ${eur.format(s.gross_p50)}` },
  ];
  $("#kpis").innerHTML = cards.map(c => `<div class="kpi ${c.hero ? "hero" : ""}"><div class="label">${c.l}</div><div class="value">${c.v}</div><div class="foot">${c.f}</div></div>`).join("");
  const w = [...res.warnings];
  if (s.history_months && s.history_months < 120) w.push(`Shared history covers only ${Math.round(s.history_months / 12)} years: treat the forecast as indicative.`);
  $("#warnings").innerHTML = w.map(x => `<div class="warn">⚠ ${esc(x)}</div>`).join("");
  drawFan(res); drawMiniFan(res);
  renderResults(res);
  renderClimate(res);
  renderAutoTags();
  if (lastExposure) renderHome();
}

function drawFan(res) {
  const el = $("#chart"); if (!el.offsetParent) return;
  const b = res.bands;
  lineChart(el, {
    labels: res.dates, xfmt: mon, yfmt: compactEur, minY: 0,
    bands: [{ lo: b.p5, hi: b.p95, fill: "var(--accent-soft)" }, { lo: b.p25, hi: b.p75, fill: "var(--accent-mid)", opacity: .75 }],
    hlines: res.summary.target ? [{ y: res.summary.target, color: "var(--good)", label: "goal" }] : [],
    series: [
      { values: b.p50, color: "var(--accent)", width: 2.6 },
      { values: res.invested, color: "var(--muted)", width: 1.5, dash: "6 4" },
      { values: res.deterministic, color: "var(--violet)", width: 1.5, dash: "2 3" },
      ...(res.baseline ? [{ values: res.baseline.p50, color: "var(--muted)", width: 1.8 }] : []),
    ],
    tip: i => `<b>${mon(res.dates[i])}</b> · month ${i}<br>Optimistic: ${eur.format(b.p90[i])}<br><b>Median: ${eur.format(b.p50[i])}</b><br>
      Pessimistic: ${eur.format(b.p10[i])}<br>Steady average: ${eur.format(res.deterministic[i])}<br>
      ${res.baseline ? `History-only median: ${eur.format(res.baseline.p50[i])}<br>` : ""}Invested: ${eur.format(res.invested[i])}`,
  });
  $("#lg-base").hidden = !res.baseline;
}

function drawMiniFan(res) {
  const el = $("#mini-fan");
  const b = res.bands, s = res.summary;
  $("#fut-sub").innerHTML = `Everything you hold plus your monthly plan, after tax${s.real_terms ? ", in today's money" : ""}.
    Dark band: likely range; light band: 9 times out of 10.`;
  if (el.offsetParent) {
    lineChart(el, {
      labels: res.dates, xfmt: mon, yfmt: compactEur, minY: 0,
      bands: [{ lo: b.p10, hi: b.p90, fill: "var(--accent-soft)" }, { lo: b.p25, hi: b.p75, fill: "var(--accent-mid)", opacity: .7 }],
      hlines: s.target ? [{ y: s.target, color: "var(--good)", label: `goal ${compactEur(s.target)}` }] : [],
      series: [{ values: b.p50, color: "var(--accent)", width: 2.4 }, { values: res.invested, color: "var(--muted)", width: 1.3, dash: "5 4" }],
      tip: i => `<b>${mon(res.dates[i])}</b><br>Most likely ${eur.format(b.p50[i])}<br>Range ${compactEur(b.p10[i])} – ${compactEur(b.p90[i])}<br>Put in: ${eur.format(res.invested[i])}`,
    });
  }
  $("#mini-fan-kpis").innerHTML = `<div><small>Most likely · ${horizonText(s.months)}</small><b>${eur.format(s.net.p50)}</b></div>
    <div><small>${s.real_terms ? "Real return /yr" : "Return /yr"}</small><b>${pct(s.irr_p50)}</b></div>
    ${s.target ? `<div class="goal-kpi"><small>Chance of reaching ${eur.format(s.target)}</small><b>${pct(s.prob_target, 0)}</b></div>`
               : `<div><small>Put in by then</small><b>${eur.format(s.invested)}</b></div>`}`;
}

// ---------------------------------------------------------------- My PAC
// The amount you decide to invest each month stays fixed; shares (%) split it.
// While the shares don't add up to 100% (dirty) the app keeps your numbers and warns.
function pacModel() {
  const on = portfolio.assets.filter(a => a.enabled !== false);
  const cashAsset = on.find(a => a.kind === "cash");
  const members = on.filter(a => a.kind !== "cash" && ((+a.monthly || 0) > 0 || pacState.extra.has(a.id)));
  const actual = members.reduce((t, a) => t + (+a.monthly || 0), 0);
  if (!pacState.dirty) {
    if (actual > 0) members.forEach(a => { pacState.pct[a.id] = (+a.monthly || 0) / actual; });
    pacState.target = actual;
  }
  members.forEach(a => { if (pacState.pct[a.id] == null) pacState.pct[a.id] = 0; });
  const sumPct = members.reduce((t, a) => t + pacState.pct[a.id], 0);
  return { on, cashAsset, members, invested: pacState.target ?? actual, actual, sumPct,
           cash: cashAsset ? (+cashAsset.monthly || 0) : 0 };
}

function renderPac() {
  if (!portfolio) return;
  const m = pacModel();
  const total = m.actual + m.cash;
  $("#pac-total").innerHTML = `<b>${eur2.format(total)}</b> / month`;
  if (document.activeElement !== $("#pac-invested")) $("#pac-invested").value = +(+m.invested).toFixed(2);
  if (document.activeElement !== $("#pac-cash")) $("#pac-cash").value = +m.cash.toFixed(2);
  $("#pac-cash").disabled = !m.cashAsset;
  $("#pac-cash").title = m.cashAsset ? `Goes to "${m.cashAsset.name}"` : "Add a Cash holding in Holdings first";
  const inv = total ? m.actual / total : 0;
  $("#pac-bar").innerHTML = total ? `<span style="width:${inv * 100}%;background:var(--accent)">${inv > .12 ? pct(inv, 0) + " invested" : ""}</span>
    <span style="width:${(1 - inv) * 100}%;background:var(--c3)">${1 - inv > .12 ? pct(1 - inv, 0) + " cash" : ""}</span>` : "";
  const order = [...m.members].sort((a, b) => pacState.pct[b.id] - pacState.pct[a.id]);
  $("#pac-table").innerHTML = m.members.length ? `<thead><tr><th>In the plan</th><th class="num">Share</th><th class="num">€ / month</th><th class="num">Value today</th><th></th></tr></thead>
    <tbody>${order.map(a => `<tr data-id="${a.id}">
      <td>${esc(a.name)}<div class="sym">${KIND_LABEL[a.kind] || a.kind}</div></td>
      <td class="num"><span class="inline pct-in"><input type="number" min="0" max="100" step="0.5" data-pac-pct value="${+(pacState.pct[a.id] * 100).toFixed(1)}"> %</span></td>
      <td class="num">${eur2.format(+a.monthly || 0)}</td>
      <td class="num">${eur2.format(+a.value || 0)}</td>
      <td><button class="icon" data-pac-del title="Remove from the plan">✕</button></td></tr>`).join("")}</tbody>
    <tfoot><tr><td>Total</td><td class="num ${Math.abs(m.sumPct - 1) > 0.001 ? "neg" : ""}">${pct(m.sumPct)}</td><td class="num">${eur2.format(m.actual)}</td><td></td><td></td></tr></tfoot>`
    : `<tbody><tr><td class="muted">No ETF or stock in the plan yet: add one below.</td></tr></tbody>`;
  const off = Math.abs(m.sumPct - 1) > 0.001 && m.members.length;
  $("#pac-warn").innerHTML = off
    ? `Shares add up to ${pct(m.sumPct)}: you would invest ${eur2.format(m.actual)} instead of ${eur2.format(m.invested)}. <button class="link" id="pac-fix">Fix to 100%</button>` : "";
  const candidates = m.on.filter(a => a.kind !== "cash" && !m.members.includes(a));
  $("#pac-add").innerHTML = `<option value="">+ Add a holding to the plan…</option>` +
    candidates.map(a => `<option value="${a.id}">${esc(a.name)}</option>`).join("");
  $("#pac-add").hidden = !candidates.length;
}

function pacSpread(m, invested) {
  // monthly = share x invested, rounded to cents, remainder on the biggest shares
  const sum = m.members.reduce((t, a) => t + pacState.pct[a.id], 0) || 1;
  let left = Math.round(invested * 100);
  const parts = m.members.map(a => ({ a, c: Math.floor(invested * 100 * pacState.pct[a.id] / sum) }));
  parts.forEach(p => { left -= p.c; });
  parts.sort((x, y) => pacState.pct[y.a.id] - pacState.pct[x.a.id]);
  for (let i = 0; left > 0 && parts.length; i = (i + 1) % parts.length, left--) parts[i].c++;
  parts.forEach(p => { p.a.monthly = p.c / 100; });
}

function pacCommit() {
  renderAssets();                    // Holdings table + My PAC
  if (lastExposure) renderHome();    // key numbers update right away
  schedule(400);                     // save + new forecast
}

function initPac() {
  $("#pac-invested").addEventListener("change", e => {
    const m = pacModel();
    const v = Math.max(0, numOrNull(e.target.value) || 0);
    if (m.sumPct > 0) m.members.forEach(a => { pacState.pct[a.id] /= m.sumPct; });
    else m.members.forEach(a => { pacState.pct[a.id] = 1 / (m.members.length || 1); });
    pacState.target = v; pacState.dirty = false;
    pacSpread(m, v);
    pacCommit();
  });
  $("#pac-cash").addEventListener("change", e => {
    const m = pacModel(); if (!m.cashAsset) return;
    m.cashAsset.monthly = Math.max(0, numOrNull(e.target.value) || 0);
    pacCommit();
  });
  $("#pac-table").addEventListener("change", e => {
    if (!e.target.matches("[data-pac-pct]")) return;
    const id = e.target.closest("tr").dataset.id;
    const m = pacModel();
    pacState.pct[id] = Math.max(0, numOrNull(e.target.value) || 0) / 100;
    const sum = m.members.reduce((t, a) => t + pacState.pct[a.id], 0);
    // each holding gets its share of the amount you decided; nothing else moves
    m.members.forEach(a => { a.monthly = Math.round(m.invested * pacState.pct[a.id] * 100) / 100; });
    pacState.dirty = Math.abs(sum - 1) > 0.001;
    pacState.extra.add(id);
    pacCommit();
  });
  $("#pac-table").addEventListener("click", e => {
    if (!e.target.matches("[data-pac-del]")) return;
    const id = e.target.closest("tr").dataset.id;
    const m = pacModel();
    portfolio.assets.find(x => x.id === id).monthly = 0;
    pacState.extra.delete(id); delete pacState.pct[id];
    const rest = m.members.filter(a => a.id !== id);
    pacState.dirty = rest.length > 0 && Math.abs(rest.reduce((t, a) => t + pacState.pct[a.id], 0) - 1) > 0.001;
    pacCommit();
  });
  $("#pac-card").addEventListener("click", e => {
    if (e.target.id !== "pac-fix") return;
    const m = pacModel();
    if (!m.sumPct) return;
    m.members.forEach(a => { pacState.pct[a.id] /= m.sumPct; });
    pacSpread(m, m.invested);
    pacState.dirty = false;
    pacCommit();
  });
  $("#pac-add").addEventListener("change", e => {
    if (!e.target.value) return;
    pacState.extra.add(e.target.value); pacState.pct[e.target.value] = 0;
    renderPac();
  });
}

function sparkline(vals, w = 90, h = 24) {
  if (!vals || vals.length < 2) return "";
  const mn = Math.min(...vals), mx = Math.max(...vals);
  const pts = vals.map((v, i) => `${(i / (vals.length - 1) * w).toFixed(1)},${(h - 2 - (v - mn) / (mx - mn || 1) * (h - 4)).toFixed(1)}`);
  return `<svg width="${w}" height="${h}" style="vertical-align:middle"><polyline fill="none" stroke="${vals[vals.length - 1] >= vals[0] ? "var(--good)" : "var(--bad)"}" stroke-width="1.4" points="${pts.join(" ")}"/></svg>`;
}

function renderResults(res) {
  const c = v => `<td class="num ${cls(v)}">${spct(v)}</td>`;
  $("#results").innerHTML = `<thead><tr><th>Holding</th><th>Ticker</th><th>History</th><th class="num">1Y</th><th class="num">3Y</th>
    <th class="num">5Y</th><th class="num">10Y</th><th class="num">Avg /yr</th><th class="num">Volatility</th><th class="num">Max drawdown</th>
    <th class="num">Invested</th><th class="num">Net 10th</th><th class="num">Net median</th><th class="num">Net 90th</th><th class="num">Tax</th></tr></thead>
    <tbody>${res.assets.map(a => {
      const st = a.stats, ext = st && st.cagr_ext !== undefined;
      const hist = st ? `${sparkline(st.spark)} <span class="sym">since ${fmtDate(st.start).slice(3)}</span>
        ${ext ? `<div class="sym ext" title="${esc(st.proxies.map(p => p.label + " from " + p.from).join(", "))}">extended to ${st.ext_start.slice(0, 4)} · ${esc(st.proxies[0].label)}</div>` : ""}`
        : `<span class="tag">${KIND_LABEL[a.kind] || a.kind}</span>`;
      const mean = ext ? st.cagr_ext : st && st.cagr_full;
      return `<tr><td>${esc(a.name)}</td><td class="sym">${a.symbol || "—"}</td><td>${hist}</td>
        ${st ? c(st.cagr_1y) + c(st.cagr_3y) + c(st.cagr_5y) + c(st.cagr_10y) +
          `<td class="num"><b class="${cls(mean)}">${spct(mean)}</b>${ext ? `<div class="sym">own: ${spct(st.cagr_full)}</div>` : ""}</td>
           <td class="num">${pct(ext ? st.vol_ext : st.vol)}</td><td class="num neg">${pct(ext ? st.dd_ext : st.max_drawdown, 0)}</td>`
          : `<td colspan="7" class="sym" title="${esc(a.auto ? a.auto.note : "")}">${a.auto ? `<b>auto ${pct(a.annual_return, 2)}/yr</b> · ${esc(a.auto.note.length > 110 ? a.auto.note.slice(0, 110) + "…" : a.auto.note)}`
            : `${pct(a.annual_return, 2)}/yr set by you`}</td>`}
        <td class="num">${eur.format(a.invested)}</td><td class="num">${eur.format(a.net_p10)}</td>
        <td class="num"><b>${eur.format(a.net_p50)}</b></td><td class="num">${eur.format(a.net_p90)}</td>
        <td class="num">${a.kind === "cash" ? "at source" : eur.format(a.tax_p50)}</td></tr>`;
    }).join("")}</tbody>`;
}

// ---------------------------------------------------------------- holdings forecast (table)
let hfData = null, hfSort = { key: "ret50", asc: false }, hfSeq = 0;
async function loadHoldingsForecast(force) {
  if (hfData && !force) return renderHoldingsForecast();
  const seq = ++hfSeq;
  $("#hf-table").innerHTML = `<tbody><tr><td class="muted">Simulating each holding…</td></tr></tbody>`;
  try {
    const r = await api("/api/holdings_forecast", { method: "POST", body: JSON.stringify({ portfolio: cleanPortfolio() }) });
    if (seq !== hfSeq) return;
    hfData = r; renderHoldingsForecast();
  } catch (err) { $("#hf-table").innerHTML = `<tbody><tr><td class="warn">${esc(err.message)}</td></tr></tbody>`; }
}
function rangeBar(lo, mid, hi, min, max) {
  const x = v => Math.max(0, Math.min(100, (v - min) / (max - min || 1) * 100));
  return `<span class="range"><span class="rb"><i style="left:${x(lo)}%;right:${100 - x(hi)}%"></i><b style="left:calc(${x(mid)}% - 1px)"></b></span></span>`;
}
function renderHoldingsForecast() {
  const d = hfData; if (!d) return;
  $("#hf-sub").innerHTML = `each product simulated on its own, with its own monthly plan · <b>${horizonText(d.months)}</b>${d.real ? " · in today's money" : ""} · after tax`;
  const val = (r, k) => ({ name: r.name.toLowerCase(), value: r.value, ret50: r.ret?.p50 ?? -9, ret10: r.ret?.p10 ?? -9, ret90: r.ret?.p90 ?? -9,
    end: r.empty ? -1 : r.net.p50, loss: r.prob_loss, vol: r.vol ?? 0, dd: r.max_dd ?? 0 })[k];
  const rows = [...d.rows].sort((a, b) => { const x = val(a, hfSort.key), y = val(b, hfSort.key); return (x > y ? 1 : x < y ? -1 : 0) * (hfSort.asc ? 1 : -1); });
  const all = d.rows.flatMap(r => [r.ret?.p10, r.ret?.p90]).filter(v => v != null && isFinite(v));
  const min = Math.min(0, ...all), max = Math.max(0.05, ...all);
  const th = (k, label, num = true) => `<th class="${num ? "num" : ""} ${hfSort.key === k ? "sorted" + (hfSort.asc ? " asc" : "") : ""}" data-sort="${k}">${label}</th>`;
  $("#hf-table").innerHTML = `<thead><tr>${th("name", "Holding", false)}${th("value", "Value today")}<th class="num">Monthly</th>
      ${th("ret50", "Return / yr")}<th>Range (pessimistic – optimistic)</th>${th("end", `In ${horizonText(d.months)}`)}
      ${th("loss", "Chance of loss")}${th("vol", "Volatility")}${th("dd", "Worst fall")}<th>Where the estimate comes from</th></tr></thead>
    <tbody>${rows.map(r => `<tr data-id="${r.id}">
      <td>${esc(r.name)}<div class="sym">${KIND_LABEL[r.kind] || r.kind}</div></td>
      <td class="num">${eur.format(r.value)}</td><td class="num">${r.monthly ? eur.format(r.monthly) : "–"}</td>
      <td class="num"><b class="${cls(r.ret?.p50)}">${spct(r.ret?.p50)}</b></td>
      <td>${r.ret?.p10 != null ? `${rangeBar(r.ret.p10, r.ret.p50, r.ret.p90, min, max)} <span class="sym">${spct(r.ret.p10, 0)} … ${spct(r.ret.p90, 0)}</span>` : "–"}</td>
      <td class="num">${r.empty ? `<span class="sym">nothing in it yet</span>` : `${eur.format(r.net.p50)}<div class="sym">put in ${eur.format(r.invested)}</div>`}</td>
      <td class="num ${r.prob_loss > 0.3 ? "neg" : ""}">${pct(r.prob_loss, 0)}</td>
      <td class="num">${r.vol != null ? pct(r.vol, 0) : "–"}</td>
      <td class="num neg">${r.max_dd != null ? pct(r.max_dd, 0) : "–"}</td>
      <td><div class="src" title="${esc(r.note || "")}">${esc(r.source)}</div></td></tr>`).join("")}</tbody>`;
  $$("#hf-table th[data-sort]").forEach(h => h.addEventListener("click", () => {
    const k = h.dataset.sort; hfSort = { key: k, asc: hfSort.key === k ? !hfSort.asc : k === "name" }; renderHoldingsForecast();
  }));
  $$("#hf-table tbody tr[data-id]").forEach(tr => tr.addEventListener("click", () => {
    openDetail(tr.dataset.id);
  }));
}

// ---------------------------------------------------------------- holding forecast (detail)
let fcSeq = 0;
// what-if settings of the holding forecast: only for this analysis, the portfolio's settings don't change
let fcWhat = { id: null };
function fcSettings(a) {
  if (fcWhat.id !== a.id) fcWhat = { id: a.id };
  const st = portfolio.settings || {};
  return { ...st, ...(fcWhat.months != null ? { months: fcWhat.months } : {}),
    ...(fcWhat.inflation_auto != null ? { inflation_auto: fcWhat.inflation_auto } : {}),
    ...(fcWhat.extend_history != null ? { extend_history: fcWhat.extend_history } : {}),
    ...(fcWhat.climate != null ? { climate: fcWhat.climate } : {}) };
}
async function loadHoldingForecast(a, monthly) {
  const box = $("#d-fc"); if (!box) return;
  const seq = ++fcSeq;
  const st = fcSettings(a);
  if (monthly == null && fcWhat.monthly != null) monthly = fcWhat.monthly;
  const body = box.querySelector(".fc-body");
  if (body.querySelector(".fc-grid")) body.classList.add("loading"); else body.innerHTML = `<p class="muted">Simulating ${esc(a.name)}…</p>`;
  try {
    const f = await api("/api/holding_forecast", { method: "POST", body: JSON.stringify({ asset: { ...a }, portfolio: { settings: st }, monthly }) });
    body.classList.remove("loading");
    f.settings = st;
    if (seq !== fcSeq) return;
    renderHoldingForecast(a, f);
  } catch (err) { box.querySelector(".fc-body").innerHTML = `<div class="warn">${esc(err.message)}</div>`; }
}
function renderHoldingForecast(a, f) {
  const s = f.summary, b = f.bands, H = f.months;
  const steps = [];
  if (f.history.cagr != null && ["etf", "stock", "crypto"].includes(f.kind))
    steps.push([`Historical average return${f.history.ext ? ` (with index since ${String(f.history.ext_start).slice(0, 4)})` : ""}`, spct(f.history.cagr)]);
  if (f.history.ext && f.history.own != null) steps.push(["Its own history only", spct(f.history.own)]);
  if (f.shrink && Math.abs(f.shrink.expected - f.shrink.hist) > 0.002)
    steps.push([`Pulled toward the world market (${pct(f.shrink.prior, 0)}): ${Math.round(f.shrink.years)} yrs of history with ${pct(f.shrink.vol, 0)} volatility count ${pct(f.shrink.weight, 0)}`, spct(f.shrink.expected)]);
  if (f.auto && f.auto.annual_return != null) steps.push(["Expected return worked out by the app", spct(f.auto.annual_return)]);
  if (f.auto && f.auto.matures_in_months != null && f.auto.matures_in_months < H) steps.push([`Matures in ${fmtDate(f.auto.maturity)}`,
    f.auto.method === "distressed" ? `repaid with a ${pct(Math.min(1, f.auto.price / 100), 0)} chance` : "repaid, then cash"]);
  if (f.climate_tilt != null) steps.push(["Today's market, next 12 months", pp(f.climate_tilt)]);
  if (["etf"].includes(f.kind)) steps.push(["Fund costs (TER)", "already in the price"]);
  steps.push(["Tax on gains when you sell", pct(f.tax_rate, 1)]);
  if (f.real) steps.push(["Inflation", `${pct(s.inflation_now)} now, then 2%`]);
  steps.push(["Most likely return / yr, after all that", spct(s.ret?.p50)]);
  const box = $("#d-fc");
  box.querySelector(".fc-body").innerHTML = `
    <div class="fc-grid">
      <div>
        <div class="chart" id="d-fc-chart"></div>
        <div class="legend" style="margin-top:6px"><span><i class="sw line-med"></i>Most likely</span><span><i class="sw band-in"></i>Likely range</span>
          <span><i class="sw band-out"></i>9 times out of 10</span><span><i class="sw line-inv"></i>Put in</span>${f.past ? `<span><i class="sw" style="height:3px;background:var(--muted)"></i>Its past (real prices)</span>` : ""}</div>
        <div class="pg-row">${f.p_gain.map(g => `<div><small>In gain after ${g.years} ${g.years === 1 ? "year" : "years"}</small><b class="${g.p >= .5 ? "pos" : "neg"}">${pct(g.p, 0)}</b></div>`).join("")}</div>
      </div>
      <div>
        <div class="facts" style="grid-template-columns:1fr 1fr">
          <div><small>Most likely in ${horizonText(H)}</small><b>${eur.format(s.net.p50)}</b></div>
          <div><small>Put in by then</small><b>${eur.format(s.invested)}</b></div>
          <div><small>Pessimistic</small><b>${eur.format(s.net.p10)}</b></div>
          <div><small>Optimistic</small><b>${eur.format(s.net.p90)}</b></div>
          <div><small>Return / yr (most likely)</small><b class="${cls(s.ret?.p50)}">${spct(s.ret?.p50)}</b></div>
          <div><small>Range / yr</small><b>${spct(s.ret?.p10, 0)} … ${spct(s.ret?.p90, 0)}</b></div>
        </div>
        <h3 style="margin-top:14px">How the expected return is built</h3>
        <ul class="steps">${steps.map(([l, v]) => `<li><span>${esc(l)}</span><span>${v}</span></li>`).join("")}</ul>
        <p class="note" style="margin-top:6px">Source: ${esc(f.source)}${f.real ? " · amounts in today's money" : ""}.</p>
        <div class="whatif-box">
          <h3>What if…</h3>
          <div class="whatif">I put <input type="number" min="0" step="10" id="d-fc-monthly" value="${+f.monthly || 0}"> € a month in it
            for <input type="number" min="1" max="50" step="1" id="d-fc-years" value="${+(H / 12).toFixed(1)}"> years</div>
          <div class="whatif-sw">
            <label class="switch"><input type="checkbox" id="d-fc-infl" ${f.settings.inflation_auto !== false ? "checked" : ""}><span class="track"></span><span>In today's money</span></label>
            <label class="switch"><input type="checkbox" id="d-fc-ext" ${f.settings.extend_history !== false ? "checked" : ""}><span class="track"></span><span>Include past crises</span></label>
            <label class="switch"><input type="checkbox" id="d-fc-clim" ${f.settings.climate ? "checked" : ""}><span class="track"></span><span>Adjust for today's market</span></label>
          </div>
          <div class="whatif"><button class="primary small" id="d-fc-go">Try</button>
            ${Object.keys(fcWhat).length > 1 ? `<button class="link" id="d-fc-reset">back to my portfolio's settings</button>` : `<span class="sym">only for this analysis: your portfolio's settings don't change</span>`}</div>
        </div>
      </div>
    </div>`;
  // chart: its past (scaled to today's value) then the forecast fan
  const pastN = f.past ? f.past.dates.length - 1 : 0;
  const labels = [...(f.past ? f.past.dates.slice(0, -1) : []), ...f.dates];
  const pad = arr => [...new Array(pastN).fill(null), ...arr];
  const bandPad = arr => [...new Array(pastN).fill(arr[0]), ...arr];
  lineChart($("#d-fc-chart"), {
    labels, xfmt: mon, yfmt: compactEur, minY: 0,
    bands: [{ lo: bandPad(b.p10), hi: bandPad(b.p90), fill: "var(--accent-soft)" }, { lo: bandPad(b.p25), hi: bandPad(b.p75), fill: "var(--accent-mid)", opacity: .7 }],
    series: [{ values: pad(b.p50), color: "var(--accent)", width: 2.4 }, { values: pad(f.invested), color: "var(--muted)", width: 1.3, dash: "5 4" },
      ...(f.past ? [{ values: [...f.past.values, ...new Array(f.dates.length - 1).fill(null)], color: "var(--muted)", width: 2 }] : [])],
    tip: i => i < pastN ? `<b>${mon(labels[i])}</b><br>Its value then: ${eur.format(f.past.values[i])}`
      : `<b>${mon(labels[i])}</b><br>Most likely ${eur.format(b.p50[i - pastN])}<br>Range ${compactEur(b.p10[i - pastN])} – ${compactEur(b.p90[i - pastN])}<br>Put in ${eur.format(f.invested[i - pastN])}`,
  });
  const st0 = portfolio.settings || {};
  const tryIt = () => {
    const m = Math.max(0, numOrNull($("#d-fc-monthly").value) || 0), y = Math.min(50, Math.max(1, numOrNull($("#d-fc-years").value) || 1));
    const set = (k, v, base) => { if (v === base) delete fcWhat[k]; else fcWhat[k] = v; };
    set("monthly", m, +a.monthly || 0); set("months", Math.round(y * 12), st0.months || 36);
    set("inflation_auto", $("#d-fc-infl").checked, st0.inflation_auto !== false);
    set("extend_history", $("#d-fc-ext").checked, st0.extend_history !== false);
    set("climate", $("#d-fc-clim").checked, !!st0.climate);
    loadHoldingForecast(a);
  };
  $("#d-fc-go").addEventListener("click", tryIt);
  ["d-fc-monthly", "d-fc-years"].forEach(id => $("#" + id).addEventListener("keydown", e => { if (e.key === "Enter") tryIt(); }));
  ["d-fc-infl", "d-fc-ext", "d-fc-clim"].forEach(id => $("#" + id).addEventListener("change", tryIt));
  const rs = $("#d-fc-reset"); if (rs) rs.addEventListener("click", () => { fcWhat = { id: a.id }; loadHoldingForecast(a); });
}

// ---------------------------------------------------------------- climate
const pp = v => (v >= 0 ? "+" : "") + (v * 100).toFixed(1) + " pts";
const pill = (v, txt) => `<span class="pill ${v > 0.0005 ? "up" : v < -0.0005 ? "down" : "flat"}">${txt}</span>`;
function renderClimate(res) {
  const on = !!res.climate;
  $("#climate-card").hidden = !on;
  if (!on) return;
  $("#climate-table").innerHTML = `<thead><tr><th>Holding</th><th>Volatility now / normal</th><th>12-month trend / average</th>
    <th>Valuation vs long-term trend</th><th>News (30 days)</th><th class="num">Effect, next 12 months</th></tr></thead>
    <tbody>${res.climate.map(c => {
      const vr = c.vol_ratio, lab = vr > 1.25 ? "turbulent" : vr < 0.8 ? "calm" : "normal";
      const se = c.sentiment, tone = se.n_scored ? (se.score > 0.2 ? "positive" : se.score < -0.2 ? "negative" : "mixed") : "neutral";
      return `<tr><td>${esc(c.name || c.symbol)}<div class="sym">${c.symbol}</div></td>
        <td>${pct(c.vol_now)} / ${pct(c.vol_long)} ${pill(lab === "turbulent" ? -1 : lab === "calm" ? 1 : 0, lab)}<div class="sym">scenario band ×${vr.toFixed(2)} at start</div></td>
        <td>${spct(c.mom12)} / ${spct(c.avg12)} ${pill(c.mom_tilt, pp(c.mom_tilt))}<div class="sym">for 12 months</div></td>
        <td>${spct(c.trend_dev, 0)} ${c.trend_dev >= 0 ? "above" : "below"} ${pill(c.val_tilt, pp(c.val_tilt))}<div class="sym">trend over ${c.trend_years} yrs · for 10 years</div></td>
        <td>${se.n} headlines · ${tone} ${se.n_scored >= 5 ? pill(c.sent_tilt, pp(c.sent_tilt)) : `<span class="pill flat">too few</span>`}<div class="sym">${se.n_scored} with a clear tone · for 3 months</div></td>
        <td class="num">${pill(c.tilt_12m, pp(c.tilt_12m))}</td></tr>`;
    }).join("")}</tbody>`;
  const news = res.climate.filter(c => c.sentiment.headlines.length);
  $("#news-list").innerHTML = news.length ? `<details class="news"><summary>Show the headlines analysed</summary>
    ${news.map(c => `<div><b>${esc(c.name)}</b><ul>${c.sentiment.headlines.map(h =>
      `<li><span class="d">${fmtDate(h.date)}</span>${h.score > 0 ? "🟢" : h.score < 0 ? "🔴" : "⚪"} ${esc(h.title)}</li>`).join("")}</ul></div>`).join("")}</details>` : "";
  const d = res.summary.net.p50 - res.baseline.summary.net.p50;
  $("#climate-sum").innerHTML = `Effect on final median: <b class="${cls(d)}">${d >= 0 ? "+" : ""}${eur.format(d)}</b>`;
}

// ---------------------------------------------------------------- analytics
let anId = 0;
async function runAnalysis(body, my) {
  const id = ++anId;
  $("#an-sub").textContent = "calculating…";
  try {
    const a = await api("/api/analysis", { method: "POST", body: JSON.stringify({ portfolio: body }) });
    if (id !== anId || my !== runId) return;
    lastAnalysis = a; renderAnalysis(a);
  } catch (err) { $("#an-sub").textContent = "Error: " + err.message; }
}
function corrColor(v) { return v === null ? "transparent" : `color-mix(in srgb, var(--accent) ${Math.round(8 + Math.max(0, v) * 55)}%, transparent)`; }
function renderAnalysis(a) {
  const p = a.portfolio;
  $("#an-sub").textContent = p ? `since ${p.start} (${p.years} yrs), today's weights rebalanced monthly` : "";
  const k = (l, v, f) => `<div class="kpi"><div class="label">${l}</div><div class="value">${v}</div><div class="foot">${f}</div></div>`;
  $("#an-port").innerHTML = p ? [
    k("Historical return /yr", pct(p.cagr), "gross, compounded"), k("Volatility /yr", pct(p.vol), "typical yearly swing"),
    k("Sharpe ratio", num(p.sharpe), `return per unit of risk (risk-free ${pct(a.rf)})`),
    k("Max drawdown", `<span class="neg">${pct(p.max_dd)}</span>`, `under the peak for ${yrsM(p.max_underwater_m)}`),
    k("Bad month (VaR 95%)", `<span class="neg">${pct(p.var95)}</span>`, `worst 5% average: ${pct(p.cvar95)}`),
    k("Best / worst year", `${pct(p.best_12m, 0)} / <span class="neg">${pct(p.worst_12m, 0)}</span>`, `${pct(p.pos_months, 0)} of months positive`),
    k("Beta vs MSCI World", num(p.beta), "1 = moves like the world market"),
  ].join("") : `<p class="muted">At least 2 years of shared history are needed.</p>`;
  const c = a.composition;
  const seg = [["Equity", c.equity, "var(--c1)"], ["Gov. bonds", c.gov_bonds, "var(--c2)"], ["Cash", c.cash, "var(--c3)"]];
  $("#an-comp").innerHTML = `<div style="display:flex;height:20px;border-radius:6px;overflow:hidden;margin:4px 0 8px">${seg.map(([l, v, col]) => `<span style="width:${v * 100}%;background:${col}" title="${l} ${pct(v)}"></span>`).join("")}</div>
    <div class="legend">${seg.map(([l, v, col]) => `<span><i class="dot" style="background:${col}"></i>${l} ${pct(v)}</span>`).join("")}</div>
    <table class="grid" style="margin-top:10px">${a.weights.map(w => `<tr><td>${esc(w.name)}</td><td class="num">${eur.format(w.money)}</td><td class="num">${pct(w.weight)}</td></tr>`).join("")}
      <tr><td><b>Weighted TER</b></td><td></td><td class="num">${pct(c.ter, 2)}</td></tr><tr><td><b>Average risk (SRI 1–7)</b></td><td></td><td class="num">${num(c.sri, 1)}</td></tr></table>`;
  $("#an-roll").innerHTML = p ? `<table class="grid"><thead><tr><th>Holding the portfolio for</th><th class="num">Times at a loss</th>
    <th class="num">Median /yr</th><th class="num">Worst</th><th class="num">Best</th></tr></thead><tbody>${p.rolling.filter(r => r.n).map(r => `<tr>
      <td>${r.years} ${r.years === 1 ? "year" : "years"} <span class="sym">(${r.n} periods)</span></td><td class="num ${r.p_loss > 0 ? "neg" : "pos"}">${pct(r.p_loss, 0)}</td>
      <td class="num">${pct(r.median)}</td><td class="num neg">${pct(r.worst)}</td><td class="num pos">${pct(r.best)}</td></tr>`).join("")}</tbody></table>
    <p class="note">Every possible historical start month. Gross of tax.</p>` : "";
  const roll = (i, y) => { const r = i.rolling.find(x => x.years === y); return r && r.n ? pct(r.p_loss, 0) : "–"; };
  $("#an-inst").innerHTML = `<thead><tr><th>Holding</th><th class="num">Since</th><th class="num">Return /yr</th><th class="num">Volatility</th>
    <th class="num" title="Excess return per unit of volatility">Sharpe</th><th class="num" title="Like Sharpe, counting only downside swings">Sortino</th>
    <th class="num">Max drawdown</th><th class="num">Under water</th><th class="num" title="Monthly loss exceeded only 5% of the time">VaR 95%</th>
    <th class="num">Best year</th><th class="num">Worst year</th><th class="num">Up months</th><th class="num">Beta</th><th class="num">Corr. World</th>
    <th class="num" title="Share of historical 5-year windows ending at a loss">Loss at 5Y</th><th class="num">Loss at 10Y</th></tr></thead>
    <tbody>${a.instruments.map(i => `<tr><td>${esc(i.name)}</td><td class="num sym">${i.start}</td><td class="num">${pct(i.cagr)}</td><td class="num">${pct(i.vol)}</td>
      <td class="num">${num(i.sharpe)}</td><td class="num">${num(i.sortino)}</td><td class="num neg">${pct(i.max_dd, 0)}</td><td class="num">${yrsM(i.max_underwater_m)}</td>
      <td class="num neg">${pct(i.var95)}</td><td class="num pos">${pct(i.best_12m, 0)}</td><td class="num neg">${pct(i.worst_12m, 0)}</td><td class="num">${pct(i.pos_months, 0)}</td>
      <td class="num">${num(i.beta)}</td><td class="num">${num(i.corr_world)}</td><td class="num">${roll(i, 5)}</td><td class="num">${roll(i, 10)}</td></tr>`).join("")}</tbody>`;
  const cr = a.correlation;
  $("#an-corr").innerHTML = cr ? `<table class="grid corr"><thead><tr><th></th>${cr.names.map((n, j) => `<th class="num" title="${esc(n)}">${j + 1}</th>`).join("")}</tr></thead>
    <tbody>${cr.matrix.map((row, i) => `<tr><td><span class="sym">${i + 1}.</span> ${esc(cr.names[i])}</td>${row.map(v => `<td class="c" style="background:${corrColor(v)}">${v === null ? "–" : num(v)}</td>`).join("")}</tr>`).join("")}</tbody></table>`
    : `<p class="muted">At least two priced holdings are needed.</p>`;
  $("#an-note").innerHTML = `Monthly returns in EUR ${a.extended ? "with the long history" : "of the instruments only"}, gross of tax. Fixed-return and cash enter at their set rate. Lower correlations = more diversification.`;
}

// ---------------------------------------------------------------- compare
const CMP = ["var(--c1)", "var(--c5)", "var(--c2)", "var(--c4)", "var(--c7)", "var(--c6)"];
async function openCompare() {
  await refreshProfiles();
  const pre = new Set([profileId, ...profileList.filter(p => p.is_main).map(p => p.id)]);
  if (pre.size < 2 && profileList.length > 1) pre.add(profileList.find(p => !pre.has(p.id)).id);
  $("#cmp-pick").innerHTML = profileList.map(p => `<label><input type="checkbox" value="${p.id}" ${pre.has(p.id) ? "checked" : ""}>
    ${p.is_main ? "★ " : ""}${esc(p.name)} <span class="muted">· ${eur.format(p.monthly)}/mo</span></label>`).join("");
  if (!$("#cmp-years").value) $("#cmp-years").value = Math.max(1, Math.round((portfolio.settings.months || 36) / 12));
  if (profileList.length < 2) $("#cmp-out").innerHTML = `<p class="muted">Create a second profile (Holdings → New profile or Duplicate) to compare.</p>`;
}
async function runCompare() {
  const ids = $$("#cmp-pick input:checked").map(i => +i.value);
  const out = $("#cmp-out");
  if (ids.length < 2) { out.innerHTML = `<p class="muted">Pick at least two profiles.</p>`; return; }
  await saveProfile().catch(() => {});
  out.innerHTML = `<p class="muted">Simulating ${ids.length} profiles…</p>`;
  try {
    const r = await api("/api/compare", { method: "POST", body: JSON.stringify({ ids, months: (parseInt($("#cmp-years").value) || 1) * 12 }) });
    const list = r.profiles;
    const bm = Math.max(...list.map(p => p.summary.net.p50)), b10 = Math.max(...list.map(p => p.summary.net.p10));
    out.innerHTML = `<div class="table-wrap"><table class="grid"><thead><tr><th>Profile</th><th class="num">Monthly</th><th class="num">Invested</th>
      <th class="num">Pessimistic</th><th class="num">Median</th><th class="num">Optimistic</th><th class="num">Net /yr</th><th class="num">Median gain</th><th class="num">Chance of loss</th></tr></thead>
      <tbody>${list.map((p, i) => { const s = p.summary; return `<tr><td><span class="dot" style="background:${CMP[i % 6]}"></span>${p.is_main ? "★ " : ""}${esc(p.name)}</td>
        <td class="num">${eur.format(p.monthly)}</td><td class="num">${eur.format(s.invested)}</td><td class="num ${s.net.p10 === b10 ? "best" : ""}">${eur.format(s.net.p10)}</td>
        <td class="num ${s.net.p50 === bm ? "best" : ""}"><b>${eur.format(s.net.p50)}</b></td><td class="num">${eur.format(s.net.p90)}</td><td class="num">${pct(s.irr_p50)}</td>
        <td class="num">${eur.format(s.net.p50 - s.invested)}</td><td class="num">${pct(s.prob_loss)}</td></tr>`; }).join("")}</tbody></table></div>
      <div class="chart" id="cmp-chart" style="margin-top:10px"></div><p class="note">Solid: median net value of each profile. Dashed: invested. Green: best.</p>`;
    lineChart($("#cmp-chart"), { labels: list[0].dates, xfmt: mon, yfmt: compactEur, minY: 0,
      series: list.flatMap((p, i) => [{ values: p.p50, color: CMP[i % 6], width: 2.4 }, { values: p.invested, color: CMP[i % 6], width: 1.2, dash: "5 4", opacity: .55 }]),
      tip: i => `<b>${mon(list[0].dates[i])}</b><br>${list.map(p => `${esc(p.name)}: ${eur.format(p.p50[i])}`).join("<br>")}` });
  } catch (err) { out.innerHTML = `<div class="warn">${esc(err.message)}</div>`; }
}

// ================================================================ profiles
async function refreshProfiles() {
  const r = await api("/api/profiles");
  profileList = r.profiles;
  const sel = $("#p-select");
  sel.innerHTML = profileList.map(p => `<option value="${p.id}">${p.is_main ? "★ " : ""}${esc(p.name)}</option>`).join("");
  sel.value = String(profileId ?? r.active);
  const cur = profileList.find(p => p.id === profileId);
  $("#p-main-badge").hidden = !(cur && cur.is_main);
  $("#p-setmain").disabled = !!(cur && cur.is_main);
  $("#p-del").disabled = profileList.length <= 1;
  return r;
}
async function loadProfile(id) {
  clearTimeout(timer); runId++; clearDirty();
  const p = await api(`/api/profiles/${id}`);
  profileId = p.id; portfolio = p.portfolio;
  portfolio.settings = portfolio.settings || {}; portfolio.assets = portfolio.assets || [];
  portfolio.assets.forEach(a => { if (a.enabled === undefined) a.enabled = true; });
  portfolio.assets.filter(a => !a.section).forEach(a => placeInSection(a));
  $("#p-note").value = p.note || "";
  $("#p-saved").textContent = p.updated_at ? "Last change · " + new Date(p.updated_at).toLocaleString("en-GB") : "";
  loadSettings(); renderAssets();
  await refreshProfiles();
  lastResult = lastExposure = lastPast = null;
  pacState.pct = {}; pacState.extra.clear(); pacState.dirty = false; pacState.target = null;
  schedule(0);
}
function askProfile({ title, name, showSource }) {
  const dlg = $("#dlg-profile");
  $("#dlg-title").textContent = title; $("#dlg-name").value = name || "";
  $("#dlg-src-wrap").hidden = !showSource; $("#dlg-src").value = "current";
  dlg.returnValue = ""; dlg.showModal(); $("#dlg-name").select();
  return new Promise(res => dlg.addEventListener("close", () => res(dlg.returnValue === "ok" ? { name: $("#dlg-name").value.trim(), src: $("#dlg-src").value } : null), { once: true }));
}
async function newProfile(dup) {
  const cur = profileList.find(p => p.id === profileId);
  const ans = await askProfile(dup ? { title: "Duplicate profile", name: `${cur ? cur.name : "Profile"} (copy)` }
    : { title: "New profile", name: "What-if " + (profileList.length + 1), showSource: true });
  if (!ans || !ans.name) return;
  await saveProfile();
  const p = await api("/api/profiles", { method: "POST", body: JSON.stringify({ name: ans.name, from: dup || ans.src === "current" ? profileId : ans.src }) });
  await loadProfile(p.id);
}
async function download(url, msg) {
  if (msg) setStatus(msg, true);
  try { await BACKEND.download(url); setStatus(msg ? msg.replace(/…$/, "") + " ✓" : "Downloaded"); }
  catch (err) { setStatus("Error: " + err.message); alert(err.message); }
}
async function excelTemplate() { download("/download/template.xlsx", "Template downloaded"); }
async function excelExport() {
  await saveProfile().catch(() => {});
  download(`/download/profile/${profileId}.xlsx`, "Preparing the Excel file with all the calculations…");
}
function askImport(fileName) {
  const dlg = $("#dlg-import");
  $("#imp-file").textContent = fileName;
  $("#imp-mode").value = "new"; $("#imp-name").value = ""; $("#imp-name-wrap").hidden = false;
  dlg.returnValue = ""; dlg.showModal();
  return new Promise(res => dlg.addEventListener("close", () => res(dlg.returnValue === "ok"
    ? { mode: $("#imp-mode").value, name: $("#imp-name").value.trim() } : null), { once: true }));
}
async function excelImport(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return excelImportData(file.name, btoa(bin));
}
async function excelImportData(fileName, b64) {
  const ans = await askImport(fileName);
  if (!ans) return;
  setStatus("Reading the Excel file and looking up the ISINs…", true);
  try {
    if (ans.mode === "update") await saveProfile().catch(() => {});
    const r = await api("/api/excel/import", { method: "POST",
      body: JSON.stringify({ content: b64, mode: ans.mode, target: profileId, name: ans.name }) });
    await loadProfile(r.profile.id);
    const rc = r.reconcile, rep = r.report;
    $("#rep-title").textContent = `Imported "${r.profile.name}": ${r.profile.n_assets} holdings`;
    $("#rep-body").innerHTML = `<p>Total in the app: <b>${eur2.format(rc.total_app)}</b>${rc.total_statement != null
        ? ` · statement: <b>${eur2.format(rc.total_statement)}</b> ${Math.abs(rc.total_diff) < 0.005 ? '<span class="pos">✓ matches</span>' : `<span class="neg">difference ${eur2.format(rc.total_diff)}</span>`}` : ""}</p>
      ${rep.length ? `<p class="muted">To check:</p><ul>${rep.map(x => `<li><b>Row ${x.row}</b> ${esc(x.code)}: ${esc(x.msg)}</li>`).join("")}</ul>` : `<p class="pos">All rows recognised.</p>`}`;
    $("#dlg-report").showModal();
  } catch (err) { setStatus("Import failed"); alert("Import failed: " + err.message); }
}

function codeDialog({ title, help, text, okLabel, prefill }) {
  const dlg = $("#dlg-code");
  $("#code-title").textContent = title; $("#code-help").textContent = help;
  $("#code-text").value = text || prefill || ""; $("#code-text").readOnly = !!text;
  $("#code-ok").textContent = okLabel;
  dlg.returnValue = ""; dlg.showModal();
  if (text) $("#code-text").select(); else $("#code-text").focus();
  return new Promise(res => dlg.addEventListener("close", () => res(dlg.returnValue === "ok" ? $("#code-text").value : null), { once: true }));
}
async function copyProfileCode() {
  await saveProfile().catch(() => {});
  const { code } = await api(`/api/profiles/${profileId}/code`);
  let copied = false;
  { try { await navigator.clipboard.writeText(code); copied = true; } catch (e) { /* not allowed: user copies by hand */ } }
  if (!copied) { try { $("#code-text").value = code; } catch (e) { /* ignore */ } }
  await codeDialog({ title: "Profile code", okLabel: "Done", text: code,
    help: copied ? "Copied! Send it to yourself (WhatsApp, e-mail, notes), then on the phone: Holdings → Paste profile code."
                 : "Select all the text below and copy it, then on the phone: Holdings → Paste profile code." });
}
async function pasteProfileCode() {
  let prefill = "";
  try { const t = await navigator.clipboard.readText(); if (t.trim().startsWith("PAC1:")) prefill = t.trim(); } catch (e) { /* not allowed */ }
  const code = await codeDialog({ title: "Paste profile code", okLabel: "Add profile", prefill,
    help: "Paste the whole code (it starts with PAC1:). It becomes a new profile; your other profiles are not touched." });
  if (!code || !code.trim()) return;
  try {
    const p = await api("/api/profiles/import_code", { method: "POST", body: JSON.stringify({ code }) });
    await loadProfile(p.id); setStatus(`Added "${p.name}"`); showPage("home");
  } catch (err) { alert(err.message); }
}

async function exportProfile() {
  await saveProfile().catch(() => {});
  download(`/download/profile/${profileId}.json`, "Profile downloaded");
}
async function importProfile(file) { return importProfileText(await file.text()); }
async function importProfileText(text) {
  try {
    const doc = JSON.parse(text);
    const p = await api("/api/profiles/import", { method: "POST", body: JSON.stringify(doc) });
    await loadProfile(p.id);
    setStatus(`Imported "${p.name}"`);
  } catch (err) { alert("Import failed: " + err.message); }
}

function initProfiles() {
  $("#p-code-copy").addEventListener("click", copyProfileCode);
  $("#p-code-paste").addEventListener("click", pasteProfileCode);
  initRecon();
  $("#x-template").addEventListener("click", excelTemplate);
  $("#x-export").addEventListener("click", excelExport);
  $("#x-import").addEventListener("click", () => $("#x-file").click());
  $("#x-file").addEventListener("change", e => { const f = e.target.files[0]; if (f) excelImport(f); e.target.value = ""; });
  $("#imp-mode").addEventListener("change", e => { $("#imp-name-wrap").hidden = e.target.value === "update"; });
  $("#p-export").addEventListener("click", exportProfile);
  $("#p-import").addEventListener("click", () => $("#p-file").click());
  $("#p-file").addEventListener("change", e => {
    const f = e.target.files[0]; e.target.value = "";
    if (f) (/\.xlsx$/i.test(f.name) ? excelImport(f) : importProfile(f));
  });
  $("#p-select").addEventListener("change", async e => {
    const keep = !holdDirty || confirm("You changed your holdings without saving.\n\nOK = save them before switching profile\nCancel = discard them");
    if (keep) await saveProfile().catch(() => {});
    loadProfile(+e.target.value);
  });
  $("#p-new").addEventListener("click", () => newProfile(false));
  $("#p-dup").addEventListener("click", () => newProfile(true));
  $("#p-rename").addEventListener("click", async () => {
    const cur = profileList.find(p => p.id === profileId);
    const ans = await askProfile({ title: "Rename profile", name: cur.name });
    if (!ans || !ans.name) return;
    await api(`/api/profiles/${profileId}`, { method: "PATCH", body: JSON.stringify({ name: ans.name }) });
    refreshProfiles();
  });
  $("#p-setmain").addEventListener("click", async () => {
    await api(`/api/profiles/${profileId}`, { method: "PATCH", body: JSON.stringify({ is_main: true }) }); refreshProfiles();
  });
  $("#p-del").addEventListener("click", async () => {
    const cur = profileList.find(p => p.id === profileId);
    if (!confirm(`Delete the profile "${cur.name}" permanently? This cannot be undone.`)) return;
    const r = await api(`/api/profiles/${profileId}`, { method: "DELETE" });
    loadProfile(r.active);
  });
  let nt;
  $("#p-note").addEventListener("input", e => {
    clearTimeout(nt);
    nt = setTimeout(async () => { await api(`/api/profiles/${profileId}`, { method: "PATCH", body: JSON.stringify({ note: e.target.value }) }); markSaved(); }, 700);
  });
}

// ================================================================ PRODUCTS you added by ISIN (Portfolio → ⋯)
let prodData = null;
async function loadProducts(force) {
  if (!force && !productsDirty && prodData) return renderProducts();
  prodData = await api("/api/products"); productsDirty = false;
  bridgeUrl = prodData.bridge || "";
  renderProducts();
}
function yrsSince(ym) { return ym ? String(ym).slice(0, 4) : "–"; }
function renderProducts() {
  const d = prodData; if (!d) return;
  $("#bridge-info").innerHTML = d.bridge ? `connected · <button class="link" id="bridge-change">change</button>`
    : `<b>not set</b>: without it new ISINs can't be looked up`;
  $("#bridge-edit").hidden = !!d.bridge;
  const bc = $("#bridge-change"); if (bc) bc.addEventListener("click", () => { $("#bridge-edit").hidden = false; $("#bridge-url").value = d.bridge; });
  const hist = p => p.kind === "bond" ? `matures ${fmtDate(p.maturity)}` :
    `since ${yrsSince(p.start)}${p.proxies && p.proxies.length ? ` <span class="sym">· index since ${yrsSince(p.ext_start)}</span>` : ""}`;
  $("#prod-mine").innerHTML = d.mine.length ? `<thead><tr><th>Product</th><th>History</th><th></th><th></th></tr></thead><tbody>${d.mine.map(p => `<tr>
      <td><b>${esc(p.name)}</b><div class="sym">${esc(p.key)} · ${KIND_LABEL[p.kind] || p.kind}${p.quoted && p.quoted !== "EUR" ? ` · quoted in ${esc(p.quoted)}, converted to EUR` : ""}</div></td>
      <td>${hist(p)}</td><td class="sym">${p.last_date ? "prices to " + fmtDate(p.last_date) : ""}</td>
      <td class="num"><button class="icon" data-pdel="${esc(p.key)}" title="Remove from the app">✕</button></td></tr>`).join("")}</tbody>`
    : `<tbody><tr><td class="muted">None yet: type an ISIN in the table and the app looks it up by itself.</td></tr></tbody>`;
}
function setMapStatus(el, text, cls = "") { el.textContent = text; el.className = "map-status " + cls; }
function initProducts() {
  $("#more-btn").addEventListener("click", () => {
    const p = $("#prof-more"); p.hidden = !p.hidden; $("#more-btn").setAttribute("aria-expanded", !p.hidden);
    if (!p.hidden) loadProducts().catch(err => setMapStatus($("#prod-status"), err.message, "err"));
  });
  $("#prod-mine").addEventListener("click", async e => {
    const del = e.target.closest("[data-pdel]"); if (!del) return;
    if (!confirm("Remove this product from the app? Holdings that use it will be simulated with a similar index until you add it again.")) return;
    await api("/api/products/" + encodeURIComponent(del.dataset.pdel), { method: "DELETE" });
    productsDirty = true; loadProducts();
  });
  $("#prod-refresh").addEventListener("click", async () => {
    const st = $("#prod-status"); setMapStatus(st, "Updating the prices of the products you added…", "busy");
    try { const r = await api("/api/products/refresh", { method: "POST", body: JSON.stringify({ force: true }) });
      productsDirty = true; await loadProducts(); setMapStatus(st, `✓ ${r.refreshed.length} updated`, "ok"); schedule(0); }
    catch (err) { setMapStatus(st, err.message, "err"); }
  });
  $("#bridge-save").addEventListener("click", async () => {
    const st = $("#bridge-status"), url = $("#bridge-url").value.trim();
    setMapStatus(st, "Testing the bridge…", "busy");
    try { await api("/api/bridge", { method: "PUT", body: JSON.stringify({ url }) }); productsDirty = true; await loadProducts(true);
      setMapStatus(st, "✓ Connected", "ok"); }
    catch (err) { setMapStatus(st, "It doesn't answer: " + err.message, "err"); }
  });
}
// small pop-up menus (⚙ Options, + Add): open on click, close on a click elsewhere or Esc
function initPops() {
  const pairs = [["#opt-btn", "#opt-pop"], ["#add-btn", "#add-pop"]];
  const close = except => pairs.forEach(([b, p]) => { if (p !== except) { $(p).hidden = true; $(b).setAttribute("aria-expanded", "false"); } });
  pairs.forEach(([b, p]) => $(b).addEventListener("click", e => {
    e.stopPropagation(); const open = $(p).hidden; close(p); $(p).hidden = !open; $(b).setAttribute("aria-expanded", String(open));
  }));
  document.addEventListener("click", e => { if (!e.target.closest(".pop")) close(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
  $$("#add-pop [data-add]").forEach(b => b.addEventListener("click", () => close()));
}
// prices of the products you added: refreshed once a day, quietly
async function refreshProductsQuietly() {
  try {
    const b = await api("/api/bridge"); bridgeUrl = b.url || "";
    if (!bridgeUrl) return;
    const r = await api("/api/products/refresh", { method: "POST", body: "{}" });
    if (r.refreshed.length) {
      productsDirty = true;
      const used = new Set(portfolio.assets.map(a => (a.isin || "").toUpperCase()));
      if (r.refreshed.some(k => used.has(k.toUpperCase())) && !holdDirty) schedule(0);
    }
  } catch (e) { /* offline: keep yesterday's prices */ }
}

// ================================================================ VALUES AS OF (date of the values you typed)
const isoToday = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); };
let asOf = null;   // last /api/rollforward answer
function askValueDate() {
  const w = $("#hold-date-wrap");
  if (w.hidden) { $("#hold-date").value = isoToday(); $("#hold-date").max = isoToday(); w.hidden = false; }
}
async function checkAsOf() {
  try { asOf = await api("/api/rollforward", { method: "POST", body: JSON.stringify({ portfolio: cleanPortfolio() }) }); }
  catch (e) { asOf = null; }
  renderAsOf();
}
function renderAsOf() {
  const st = portfolio.settings, priced = portfolio.assets.some(a => a.enabled !== false && PRICED.has(a.kind) && (+a.value || 0) > 0);
  const known = st.values_as_of, guess = portfolio.assets.map(a => a.price_date).filter(Boolean).sort().pop();
  const r = asOf, stale = r && r.stale;
  let html = "", warn = false;
  if (!priced) html = "";
  else if (!known) {
    warn = true;
    html = `<span>📅 <b>What date are these values from?</b> <span class="muted">e.g. the date of your broker statement</span></span>
      <input type="date" id="asof-pick" max="${isoToday()}" value="${guess || ""}"><button class="primary small" data-asof="set">Set</button>`;
  } else if (stale) {
    warn = true;
    html = `<span>📅 Values as of <b>${fmtDate(known)}</b> · prices available up to <b>${fmtDate(r.latest)}</b></span>
      <button class="primary small" data-asof="roll">Update to ${fmtDate(r.latest)}</button><button class="link" data-asof="edit">change date</button>`;
  } else {
    html = `<span>📅 Values as of <b>${fmtDate(known)}</b> <span class="muted">· up to date</span></span><button class="link" data-asof="edit">change date</button>`;
  }
  for (const id of ["#asof-hold", "#asof-home"]) {
    const el = $(id); el.innerHTML = html; el.classList.toggle("warn", warn);
    el.hidden = !html || (id === "#asof-home" && !warn);
  }
}
function asofClick(e) {
  const b = e.target.closest("[data-asof]"); if (!b) return;
  const bar = b.closest(".asof-bar");
  if (b.dataset.asof === "edit") {
    bar.innerHTML = `<span>📅 Values as of</span><input type="date" id="asof-pick" max="${isoToday()}" value="${portfolio.settings.values_as_of || ""}">
      <button class="primary small" data-asof="set">Set</button><button class="link" data-asof="cancel">cancel</button>`;
  } else if (b.dataset.asof === "cancel") renderAsOf();
  else if (b.dataset.asof === "set") {
    const v = $("#asof-pick", bar).value; if (!v) return;
    portfolio.settings.values_as_of = v; if (!holdDirty) saveProfile().catch(() => {}); checkAsOf();
  } else if (b.dataset.asof === "roll") openRoll();
}
let rollData = null, rollSeq = 0;
async function rollFetch() {
  const st = portfolio.settings, seq = ++rollSeq;
  const opts = { pac: $("#roll-pac").checked, day: Math.min(31, Math.max(1, parseInt($("#roll-day").value) || 1)) };
  st.roll_pac = opts.pac; st.pac_day = opts.day;
  $("#roll-day-wrap").classList.toggle("dim", !opts.pac);
  const r = await api("/api/rollforward", { method: "POST", body: JSON.stringify({ portfolio: cleanPortfolio(), opts }) });
  if (seq !== rollSeq) return;
  rollData = r; renderRoll();
}
function renderRoll() {
  const r = rollData, pac = r.pac;
  $("#roll-title").textContent = `Update to ${fmtDate(r.latest)}`;
  $("#roll-help").textContent = `Your values are as of ${fmtDate(r.as_of || (r.rows[0] && r.rows[0].from) || r.latest)}. ETFs, stocks and crypto follow their price since then.`;
  const tot = k => r.rows.reduce((t, x) => t + (x[k] || 0), 0);
  const ch = d => `<span class="${cls(d)}">${d >= 0 ? "+" : ""}${eur2.format(d)}</span>`;
  $("#roll-table").innerHTML = !r.rows.length ? `<tbody><tr><td class="muted">Nothing to update.</td></tr></tbody>` :
    `<thead><tr><th>Holding</th><th class="num">Before</th><th class="num">Price move</th>${pac ? `<th class="num">+ PAC</th>` : ""}<th class="num">After</th></tr></thead>
    <tbody>${r.rows.map(x => `<tr><td>${esc(x.name)}<div class="sym">${x.by === "none" ? "no price: value kept" : (x.by === "units" ? "units × price on " : "price on ") + fmtDate(x.to)}</div></td>
      <td class="num">${eur2.format(x.old)}</td><td class="num">${x.by === "none" ? "–" : ch(x.moved - x.old)}</td>
      ${pac ? `<td class="num">${x.pac_n ? `${eur2.format(x.pac_in)}<div class="sym">${x.pac_n} × ${eur.format(x.pac_in / x.pac_n)}</div>` : "–"}</td>` : ""}
      <td class="num"><b>${eur2.format(x.new)}</b></td></tr>`).join("")}</tbody>
    <tfoot><tr><td>Total</td><td class="num">${eur2.format(tot("old"))}</td><td class="num">${ch(r.rows.filter(x => x.by !== "none").reduce((t, x) => t + x.moved - x.old, 0))}</td>
      ${pac ? `<td class="num">${eur2.format(tot("pac_in"))}</td>` : ""}<td class="num"><b>${eur2.format(tot("new"))}</b></td></tr></tfoot>`;
  const day = r.day;
  $("#roll-note").innerHTML = (pac
    ? `Payments on day ${day} after ${fmtDate(r.as_of || r.latest)} and up to the price date are added (into ETFs and stocks at that day's price). "Paid" grows by the same amount.`
    : `Monthly payments are not added: type them in yourself, or switch on the PAC option above.`)
    + ` Cash, bonds, private markets and fixed return keep their value${pac ? " (plus their monthly payments)" : ""}.`
    + (r.skipped.length ? `<br>Not updated (no prices): ${r.skipped.map(x => esc(x.name)).join(", ")}.` : "");
  $("#roll-ok").disabled = !r.rows.length;
}
function openRoll() {
  if (!asOf || !asOf.stale) return;
  const st = portfolio.settings;
  $("#roll-pac").checked = !!st.roll_pac;
  $("#roll-day").value = st.pac_day || 1;
  rollData = asOf; renderRoll();
  rollFetch().catch(err => { $("#roll-note").textContent = err.message; });
  const dlg = $("#dlg-roll");
  dlg.returnValue = "";
  dlg.onclose = () => { if (dlg.returnValue === "ok" && rollData) applyRoll(rollData); };
  dlg.showModal();
}
function applyRoll(r) {
  for (const x of r.rows) {
    const a = portfolio.assets.find(y => y.id === x.id); if (!a) continue;
    a.value = x.new;
    if (x.units != null) { a.units = x.units; a.unit_price = x.price; a.price_date = x.to; }
    if (x.pac_in && a.cost_basis != null && a.cost_basis !== "") a.cost_basis = +(+a.cost_basis + x.pac_in).toFixed(2);
  }
  portfolio.settings.values_as_of = r.latest;
  renderAssets(); clearDirty(); schedule(0);
  setStatus(`Values updated to ${fmtDate(r.latest)}`);
}

// ================================================================ GOAL PLANNER (dashboard)
let planSeq = 0, lastPlan = null;
let planMode = "need";
function initPlan() {
  $("#plan-go").addEventListener("click", runPlan);
  $$("#plan-mode button").forEach(b => b.addEventListener("click", () => {
    planMode = b.dataset.m; $$("#plan-mode button").forEach(x => x.classList.toggle("active", x === b));
    $("#plan-budget-wrap").hidden = planMode !== "budget";
    if (planMode === "budget" && !$("#plan-budget").value) $("#plan-budget").value = Math.round(portfolio.assets.filter(a => a.enabled !== false).reduce((t, a) => t + (+a.monthly || 0), 0));
    $("#plan-out").innerHTML = "";
  }));
  $("#plan-already").addEventListener("change", () => { if ($("#plan-out").innerHTML) runPlan(); });
  ["plan-target", "plan-years", "plan-budget"].forEach(id => $("#" + id).addEventListener("keydown", e => { if (e.key === "Enter") runPlan(); }));
  // the goal and its years are also the forecast's goal and horizon (Future chart, chance of reaching it)
  $("#plan-target").addEventListener("change", () => { const t = parseFloat($("#plan-target").value); $("#s-target").value = t > 0 ? t : ""; schedule(0); });
  $("#plan-years").addEventListener("change", () => {
    const y = Math.min(50, Math.max(1, parseInt($("#plan-years").value) || 1));
    $("#s-years").value = y; $("#s-months").value = 0; syncHorizon(); schedule(0);
  });
}
async function runPlan() {
  const target = parseFloat($("#plan-target").value), years = parseInt($("#plan-years").value), prob = +$("#plan-prob").value;
  const out = $("#plan-out");
  if (!(target > 0) || !(years > 0)) { out.innerHTML = `<p class="muted">Type how much you want and in how many years.</p>`; return; }
  // the goal and horizon become the forecast's goal and horizon too
  $("#s-target").value = target; $("#s-years").value = years; $("#s-months").value = 0; syncHorizon();
  readSettings(); schedule(0);
  const seq = ++planSeq;
  out.innerHTML = `<p class="map-status busy">Working out the monthly amount…</p>`;
  try {
    const budget = planMode === "budget" ? Math.max(0, parseFloat($("#plan-budget").value) || 0) : null;
    const r = await api("/api/plan", { method: "POST", body: JSON.stringify({ portfolio: cleanPortfolio(), target, prob, budget, from_zero: !$("#plan-already").checked }) });
    if (seq !== planSeq) return;
    lastPlan = r; renderPlan(r);
  } catch (err) { out.innerHTML = `<div class="warn">${esc(err.message)}</div>`; }
}
function renderPlan(r) {
  const out = $("#plan-out"), chance = pct(r.prob, 0), real = r.real ? " in today's money" : "";
  const start = r.from_zero ? ` · starting from zero (the ${eur.format(r.already)} you already have is left out)` : "";
  if (r.mode === "budget") {
    const ok = r.at_horizon >= r.target;
    const when = r.reach_months == null ? `Even in 50 years it doesn't get there with a ${chance} chance.`
      : r.reach_months === 0 ? "You already have it." : `You get there in about <b>${horizonText(r.reach_months)}</b> (${chance} chance).`;
    out.innerHTML = `<div class="plan-out">
      <div class="plan-big">${ok ? "✓ " : ""}${eur.format(r.at_horizon)} <small>in ${horizonText(r.months)} with ${eur.format(r.monthly)} a month, with a ${chance} chance${real}${start}</small></div>
      <p>${ok ? `That's above your goal of ${eur.format(r.target)}.` : `Your goal is ${eur.format(r.target)}: ${eur.format(r.target - r.at_horizon)} short.`} ${when}</p>
      <p class="muted">Most likely (50% chance): ${eur.format(r.median_at_horizon)} · put in: ${eur.format(r.invested_at_horizon)}.</p>
      <p>${r.split_by === "plan" ? "Split like your current monthly plan:" : "Split like your current holdings:"}</p>
      <div class="plan-split">${r.split.filter(x => x.monthly >= 0.5).map(x => `<span>${esc(x.name)} <b>${eur.format(Math.round(x.monthly))}</b></span>`).join("")}</div>
      <div><button class="ghost small" id="plan-apply">Use this as my monthly plan</button></div></div>`;
    bindPlanApply(r); return;
  }
  if (r.impossible) { out.innerHTML = `<p class="warn">Even with ${eur.format(r.monthly)} a month the chance stays below ${chance}: try a longer time or a lower goal.</p>`; return; }
  const now = `<p class="muted">With your current plan (${eur.format(r.current_monthly)}/month) the chance of reaching it is <b>${pct(r.prob_now, 0)}</b>.</p>`;
  if (r.monthly <= 0.5) { out.innerHTML = `<div class="plan-out"><div class="plan-big">You're already on track <small>even without monthly payments, ${chance} chance${real}</small></div>${now}</div>`; return; }
  const diff = r.monthly - r.current_monthly;
  out.innerHTML = `<div class="plan-out">
    <div class="plan-big">${eur.format(Math.ceil(r.monthly))} a month <small>for ${horizonText(r.months)}, to reach ${eur.format(r.target)}${real} with a ${chance} chance${start}</small></div>
    ${now}
    <p>${Math.abs(diff) < 1 ? "That's what you put in now." : diff > 0 ? `That's <b>${eur.format(Math.ceil(diff))} more</b> than now.` : `That's ${eur.format(Math.floor(-diff))} less than now.`}
      ${r.split_by === "plan" ? "Split like your current monthly plan:" : "Split like your current holdings:"}</p>
    <div class="plan-split">${r.split.filter(x => x.monthly >= 0.5).map(x => `<span>${esc(x.name)} <b>${eur.format(Math.round(x.monthly))}</b></span>`).join("")}</div>
    <div><button class="ghost small" id="plan-apply">Use this as my monthly plan</button></div></div>`;
  bindPlanApply(r);
}
function bindPlanApply(r) {
  $("#plan-apply").addEventListener("click", () => {
    for (const x of r.split) { const a = portfolio.assets.find(y => y.id === x.id); if (a) a.monthly = Math.round(x.monthly); }
    pacState.pct = {}; pacState.dirty = false; renderAssets(); schedule(0);
    $("#plan-apply").textContent = "✓ Applied to your monthly plan"; $("#plan-apply").disabled = true;
  });
}

// ================================================================ init
async function init() {
  $$(".nav button").forEach(b => b.addEventListener("click", () => showPage(b.dataset.page)));
  $$("[data-tabs]").forEach(g => $$("button", g).forEach(b => b.addEventListener("click", () => showTab(g.dataset.tabs, b.dataset.tab))));
  $$("[data-goto]").forEach(b => b.addEventListener("click", () => showPage(b.dataset.goto)));
  $("#theme-toggle").addEventListener("click", () => {
    const t = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = t; setPref("theme", t); redrawVisible();
  });
  $$("#perf-range button").forEach(b => b.addEventListener("click", () => {
    perfYears = +b.dataset.y; setPref("perfYears", perfYears);
    $$("#perf-range button").forEach(x => x.classList.toggle("active", x === b)); drawPerf();
  }));
  $("#detail-select").addEventListener("change", loadDetail);
  initProfiles();
  initPac();
  initAutocomplete();
  const tb = $("#assets tbody");
  tb.addEventListener("input", onAssetInput);
  tb.addEventListener("click", e => {
    if (!e.target.matches("[data-del]")) return;
    const id = e.target.closest("tr").dataset.id;
    portfolio.assets = portfolio.assets.filter(a => a.id !== id);
    renderAssets(); renderTotals(); renderRecon(); markDirty();
  });
  $$("[data-add]").forEach(b => b.addEventListener("click", () => addAsset(b.dataset.add)));
  $$(".head-tools input").forEach(i => i.addEventListener("input", () => schedule()));
  $("#hold-save").addEventListener("click", saveHoldings);
  // Assumptions columns in the Portfolio table
  $("#show-adv").addEventListener("change", e => { $("#assets").classList.toggle("show-adv", e.target.checked); setPref("showAdv", e.target.checked); });
  $("#s-years").addEventListener("input", syncHorizon); $("#s-months").addEventListener("input", syncHorizon);
  initProducts();
  initPops();
  $("#asof-hold").addEventListener("click", asofClick);
  $("#roll-pac").addEventListener("change", () => rollFetch()); $("#roll-day").addEventListener("change", () => rollFetch()); $("#asof-home").addEventListener("click", asofClick);
  initPlan();
  $("#hold-discard").addEventListener("click", discardHoldings);
  window.addEventListener("beforeunload", e => { if (holdDirty) { e.preventDefault(); e.returnValue = ""; } });
  $("#cmp-run").addEventListener("click", runCompare);
  let rt; window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(redrawVisible, 120); });

  prefs = await api("/api/prefs").catch(() => ({}));
  document.documentElement.dataset.theme = pref("theme", "light");
  perfYears = +pref("perfYears", 5);
  $$("#perf-range button").forEach(x => x.classList.toggle("active", +x.dataset.y === perfYears));
  $("#show-adv").checked = !!pref("showAdv", false); $("#assets").classList.toggle("show-adv", $("#show-adv").checked);
  showPage(pref("page", "home"));
  ["forecast"].forEach(g => { const t = pref("tab-" + g); if (t && $(`#tab-${g}-${t}`)) showTab(g, t); });
  const r = await api("/api/profiles");
  await loadProfile(r.active);
  refreshProductsQuietly();
}
init().catch(err => setStatus("Error: " + err.message));
