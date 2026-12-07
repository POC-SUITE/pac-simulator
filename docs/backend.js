"use strict";
/* Everything the old Python server did, now inside the browser:
   profiles and preferences (saved in this browser's storage), profile codes,
   Excel template / export / import (SheetJS), and the calls to ENGINE.
   The interface talks to it with the same "API" paths it used before. */

const BACKEND = (() => {
  const KEY = "pac-simulator-v1";
  const EXPORT_FORMAT = "pac-simulator-profile";
  const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

  // ------------------------------------------------------------ storage
  const DEFAULT_PORTFOLIO = {
    settings: { months: 120, sims: 10000, block: 12, target: null, inflation: 0, inflation_auto: true, seed: 42, extend_history: true, climate: false },
    assets: [
      { id: "d1", kind: "etf", name: "iShares Core MSCI World UCITS ETF (Acc)", isin: "IE00B4L5Y983", value: 5000, monthly: 150, annual_return: null, enabled: true },
      { id: "d2", kind: "etf", name: "iShares Core S&P 500 UCITS ETF (Acc)", isin: "IE00B5BMR087", value: 2000, monthly: 50, annual_return: null, enabled: true },
      { id: "d3", kind: "etf", name: "iShares Core MSCI EM IMI UCITS ETF (Acc)", isin: "IE00BKM4GZ66", value: 1000, monthly: 30, annual_return: null, enabled: true },
      { id: "d4", kind: "cash", name: "Cash account", value: 3000, monthly: 70, annual_return: null, tax: 0.26, enabled: true },
    ],
  };
  const now = () => new Date().toISOString().slice(0, 19);
  function db() {
    let d = null;
    try { d = JSON.parse(localStorage.getItem(KEY)); } catch (e) { d = null; }
    if (!d || !Array.isArray(d.profiles) || !d.profiles.length) {
      d = { profiles: [{ id: 1, name: "Example portfolio", note: "An example: replace it with your holdings (Holdings page or Import Excel).",
        is_main: true, portfolio: structuredClone(DEFAULT_PORTFOLIO), last_result: null, created_at: now(), updated_at: now() }],
        active: 1, next: 2, prefs: {} };
      save(d);
    }
    return d;
  }
  function save(d) {
    try { localStorage.setItem(KEY, JSON.stringify(d)); }
    catch (e) { throw new Error("The browser storage is full or disabled: export your profiles to Excel to keep them."); }
  }
  function row(p, full = true) {
    const assets = (p.portfolio.assets || []);
    const r = { id: p.id, name: p.name, note: p.note || "", is_main: !!p.is_main, created_at: p.created_at, updated_at: p.updated_at,
      last_result: p.last_result || null, n_assets: assets.length,
      monthly: assets.filter(a => a.enabled !== false).reduce((t, a) => t + (+a.monthly || 0), 0) };
    if (full) r.portfolio = structuredClone(p.portfolio);
    return r;
  }
  const find = (d, id) => { const p = d.profiles.find(x => x.id === +id); if (!p) throw new Error("Profile not found"); return p; };
  function uniqueName(d, name) {
    const names = new Set(d.profiles.map(p => p.name)); let n = name, i = 2;
    while (names.has(n)) n = `${name} (${i++})`;
    return n;
  }
  function create(d, name, portfolio, note = "") {
    const p = { id: d.next++, name: uniqueName(d, (name || "").trim() || "New profile"), note, is_main: false,
      portfolio: structuredClone(portfolio), last_result: null, created_at: now(), updated_at: now() };
    d.profiles.push(p); d.active = p.id; save(d); return p;
  }
  // ------------------------------------------------------------ products mapped in this browser (Products page)
  const PKEY = "pac-simulator-products-v1";
  let products = null, productsVer = 1, sentVer = 0;
  function prodDb() {
    if (!products) { try { products = JSON.parse(localStorage.getItem(PKEY)); } catch (e) { products = null; }
      products = products && products.instruments ? products : { instruments: {}, bonds: {} }; }
    return products;
  }
  function prodSave() {
    try { localStorage.setItem(PKEY, JSON.stringify(products)); }
    catch (e) { throw new Error("The browser storage is full: remove some mapped products you don't use."); }
    productsVer++; ENGINE.setCustom(products);
  }
  function productRow(k, x, custom) {
    const st = x.stats || {};
    return { key: k, name: x.name, symbol: x.symbol, kind: x.kind, custom, mapped_at: x.mapped_at || null, last_date: x.last_date,
      start: (st.start || "").slice(0, 7), ext_start: x.ext_start, proxies: (x.proxies || []).map(p => p.label),
      cagr: st.cagr_full, vol: st.vol, quoted: x.quoted || null };
  }
  async function mapProduct(q) {
    const Q = (q || "").trim().toUpperCase(), k = ENGINE.pack().byKey[Q] || (ENGINE.pack().bonds[Q] ? Q : null);
    if (k && ENGINE.isBase(k)) throw new Error(`${ENGINE.pack().instruments[k]?.name || Q} is already in the app: add it straight to your portfolio.`);
    const res = await MAPPER.map(q);
    const d = prodDb();
    if (res.bond) { d.bonds[res.key] = res.bond; prodSave(); return { key: res.key, bond: res.bond, kind: "bond", name: `${res.bond.issuer} ${res.bond.coupon}% ${res.bond.maturity.slice(0, 4)}` }; }
    d.instruments[res.key] = res; prodSave();
    return productRow(res.key, res, true);
  }

  const sorted = d => [...d.profiles].sort((a, b) => (b.is_main - a.is_main) || a.name.localeCompare(b.name));

  // ------------------------------------------------------------ profile code (PAC1:… = zlib + base64url, same as before)
  async function zip(text, how) {
    const s = new Blob([text]).stream().pipeThrough(how === "c" ? new CompressionStream("deflate") : new DecompressionStream("deflate"));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  const b64u = bytes => { let s = ""; bytes.forEach(b => { s += String.fromCharCode(b); }); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
  const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
  async function codeOf(p) {
    const doc = { format: EXPORT_FORMAT, version: 1, name: p.name, note: p.note, portfolio: p.portfolio };
    return "PAC1:" + b64u(await zip(JSON.stringify(doc), "c"));
  }
  async function decode(code) {
    code = (code || "").replace(/\s+/g, "");
    if (!code.startsWith("PAC1:")) throw new Error("This is not a PAC Simulator profile code (it should start with PAC1:)");
    try { return JSON.parse(new TextDecoder().decode(await zip(unb64u(code.slice(5)), "d"))); }
    catch (e) { throw new Error("The code is incomplete or damaged: copy it again in full"); }
  }
  function importDoc(d, doc) {
    if (doc.format !== EXPORT_FORMAT || typeof doc.portfolio !== "object") throw new Error("This file is not a PAC Simulator profile");
    if (!Array.isArray(doc.portfolio.assets)) throw new Error("The profile has no holdings list");
    return row(create(d, doc.name || "Imported profile", doc.portfolio, doc.note || ""));
  }

  // ------------------------------------------------------------ Excel (one-sheet template; export adds calculation sheets)
  const COLS = [
    ["ISIN or ticker", "isin", "The ISIN of the product (e.g. IE00B4L5Y983). For crypto write the ticker (BTC). Leave empty for cash."],
    ["Product name (optional)", "name", "Optional: the app finds the name from the ISIN. For cash write e.g. 'Cash' or 'Conto corrente'."],
    ["Current value €", "value", "What it is worth today, in euro. Required."],
    ["Paid in total € (optional)", "cost_basis", "What you paid for it in total. Optional: if you fill it, the app shows how much you gained."],
    ["Monthly plan € (optional)", "monthly", "Your savings plan (PAC) on this product, in euro per month. Optional."],
  ];
  const CASH_RE = /cash|liquidit|conto|account|deposit/i;
  const TYPE_NAME = { etf: "ETF", stock: "Stock", bond: "Bond", crypto: "Crypto", private: "Private markets", manual: "Fixed return", cash: "Cash" };
  const SECTIONS = ["Securities account", "Private Markets", "Fixed income", "Crypto wallet", "Cash"];
  const SECTION_OF = { etf: "Securities account", stock: "Securities account", private: "Private Markets", bond: "Fixed income",
    crypto: "Crypto wallet", cash: "Cash", manual: "Securities account" };

  function holdingsSheet(assets) {
    const aoa = [COLS.map(c => c[0])];
    const rows = assets.filter(a => a.enabled !== false).map(a => {
      let name = a.name || "";
      if (a.kind === "cash" && !CASH_RE.test(name)) name = `${name} (cash)`.trim();
      let code = a.isin || "";
      if (a.kind === "crypto") code = code.replace(/-EUR$/i, "");
      return [a.kind === "cash" ? "" : code, name, a.value ?? null, a.cost_basis ?? null, a.monthly || null];
    });
    aoa.push(...(rows.length ? rows : [["IE00B4L5Y983", "", 1000, 900, 50]]));
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws["!cols"] = [{ wch: 18 }, { wch: 44 }, { wch: 16 }, { wch: 22 }, { wch: 22 }];
    COLS.forEach((c, i) => { const cell = ws[XLSX.utils.encode_cell({ r: 0, c: i })]; cell.c = [{ a: "PAC Simulator", t: c[2] }]; cell.c.hidden = true; });
    ws["!autofilter"] = { ref: `A1:E${aoa.length}` };
    return ws;
  }
  function f(formula, z) { return { t: "n", f: formula, z }; }
  const EUR = '#,##0.00 "€"', PCTF = "0.0%";
  function buildWorkbook(p, results) {
    const wb = XLSX.utils.book_new();
    const assets = p ? (p.portfolio.assets || []).filter(a => a.enabled !== false) : [];
    XLSX.utils.book_append_sheet(wb, holdingsSheet(assets), "Holdings");
    if (!p || !assets.length) return wb;
    const sim = results.sim || {}, s = sim.summary || {}, per = Object.fromEntries((sim.assets || []).map(x => [x.id, x]));
    const n = assets.length, last = n + 1, tr = last + 1;
    // Details
    const head = ["Product", "ISIN / ticker", "Type", "Section", "Value today €", "Weight", "Paid €", "Gained €", "Gained %", "Monthly plan €",
      "Share of PAC", "Expected return / yr", "How the return is worked out", "Tax on gains", "Forecast: pessimistic €", "Forecast: most likely €", "Forecast: optimistic €"];
    const de = [head];
    assets.forEach((a, i) => {
      const r = i + 2, x = per[a.id] || {}, st = x.stats || {}, auto = x.auto;
      let ret, how;
      if (ENGINE.PRICED.has(a.kind)) { ret = st.cagr_ext ?? st.cagr_full ?? null; how = "Average of its real price history" + (st.cagr_ext != null ? " (extended with an index before listing)" : ""); }
      else if (auto) { ret = auto.annual_return ?? null; how = auto.note || ""; }
      else { ret = a.annual_return ?? null; how = "Set by you"; }
      de.push([a.name, a.isin || "", TYPE_NAME[a.kind] || a.kind, a.section || SECTION_OF[a.kind] || "", +a.value || 0,
        f(`E${r}/SUM($E$2:$E$${last})`, PCTF), a.cost_basis ?? null, f(`IF(G${r}="","",E${r}-G${r})`, EUR),
        f(`IF(OR(G${r}="",G${r}=0),"",H${r}/G${r})`, PCTF), +a.monthly || 0, f(`IF(SUM($J$2:$J$${last})=0,"",J${r}/SUM($J$2:$J$${last}))`, PCTF),
        ret, how, x.tax_rate ?? null, x.net_p10 ?? null, x.net_p50 ?? null, x.net_p90 ?? null]);
    });
    de.push(["TOTAL", "", "", "", f(`SUM(E2:E${last})`, EUR), "", f(`SUM(G2:G${last})`, EUR), f(`SUM(H2:H${last})`, EUR), "", f(`SUM(J2:J${last})`, EUR),
      "", "", "", "", f(`SUM(O2:O${last})`, EUR), f(`SUM(P2:P${last})`, EUR), f(`SUM(Q2:Q${last})`, EUR)]);
    de.push([]); de.push(["Forecasts are per holding and do not add up exactly to the portfolio forecast. See Summary for the portfolio."]);
    const dws = XLSX.utils.aoa_to_sheet(de);
    dws["!cols"] = [44, 16, 14, 18, 14, 9, 12, 12, 10, 13, 11, 12, 46, 10, 15, 15, 15].map(w => ({ wch: w }));
    for (let r = 2; r <= last; r++) {
      for (const c of ["E", "G", "O", "P", "Q", "J"]) { const cell = dws[c + r]; if (cell && cell.t === "n") cell.z = EUR; }
      for (const c of ["L", "N"]) { const cell = dws[c + r]; if (cell && cell.t === "n") cell.z = PCTF; }
    }
    // Summary
    const su = [[p.name], []];
    const title = t => { su.push([]); su.push([t]); };
    title("Today");
    su.push(["What you have today", f(`Details!E${tr}`, EUR)]);
    su.push(["What you put in (where 'Paid' is filled)", f(`IF(COUNT(Details!G2:G${last})=0,"",Details!G${tr})`, EUR), "fill 'Paid in total' in Holdings to see it"]);
    su.push(["What you gained", f(`IF(COUNT(Details!G2:G${last})=0,"",SUMIFS(Details!E2:E${last},Details!G2:G${last},"<>")-Details!G${tr})`, EUR)]);
    su.push(["Gained %", f(`IF(OR(B${su.length}="",Details!G${tr}=0),"",B${su.length}/Details!G${tr})`, PCTF)]);
    title("My PAC (monthly plan)");
    su.push(["Total per month", f(`Details!J${tr}`, EUR)]);
    su.push(["Invested in ETFs, stocks and other products", f(`SUMIFS(Details!J2:J${last},Details!C2:C${last},"<>Cash")`, EUR)]);
    su.push(["To cash", f(`SUMIFS(Details!J2:J${last},Details!C2:C${last},"Cash")`, EUR)]);
    su.push(["Per year", f(`B${su.length - 2}*12`, EUR)]);
    if (s.net) {
      title(`Forecast · ${+(s.months / 12).toFixed(1)} years · after tax${s.real_terms ? " · in today's money" : ""}`);
      su.push(["Most likely value", s.net.p50]); su.push(["Pessimistic (worse only 1 time in 10)", s.net.p10]);
      su.push(["Optimistic (better only 1 time in 10)", s.net.p90]); su.push(["Put in by then (today + monthly plans)", s.invested]);
      su.push(["Return per year" + (s.real_terms ? " after inflation" : ""), s.irr_p50]); su.push(["Chance of ending below what you put in", s.prob_loss]);
      if (s.target) su.push([`Chance of reaching your goal of ${s.target} €`, s.prob_target]);
      if (s.real_terms && s.inflation_now != null) su.push(["Inflation used", s.inflation_now, "euro area today, then the ECB's 2%"]);
    }
    const periods = (results.past || {}).periods || {};
    if (Object.keys(periods).length) {
      title("Past · what your ETFs and stocks did (real prices, before tax)");
      su.push(["Period", "You would have invested", "Worth today", "Return", "Per year"]);
      for (const y of ["1", "3", "5", "10"]) { const q = periods[y]; if (q && !q.empty) su.push([`${y} ${y === "1" ? "year" : "years"} ago`, q.then, q.now, q.ret, q.ann]); }
      const left = (results.past.not_priced || []).map(x => x.name);
      if (left.length) su.push(["Not included (no market price history): " + left.join(", ")]);
    }
    const sws = XLSX.utils.aoa_to_sheet(su);
    sws["!cols"] = [{ wch: 46 }, { wch: 20 }, { wch: 20 }, { wch: 14 }, { wch: 12 }];
    Object.keys(sws).forEach(k => { const c = sws[k]; if (k[0] === "!" || c.t !== "n" || c.z) return;
      const label = String((sws["A" + k.slice(1)] || {}).v || ""); c.z = /return|chance|inflation|%/i.test(label) || ["D", "E"].includes(k[0]) ? PCTF : EUR; });
    // Allocation
    const ex = results.exposure;
    const al = [];
    if (ex) for (const [name, key] of [["Asset classes", "classes"], ["Sectors (equity part, inside ETFs)", "sectors"], ["Regions (equity part, ETF splits approximate)", "regions"],
      ["Biggest underlying companies", "lookthrough"], ["Themes & commodities", "themes"]]) {
      if (!(ex[key] || []).length) continue;
      al.push([name, "€", "%"]); ex[key].forEach(it => al.push([it.name, it.value, it.weight])); al.push([]);
    }
    // Statement check
    const totals = (p.portfolio.statement || {}).totals || {};
    const sc = [];
    if (Object.values(totals).some(v => v != null)) {
      sc.push(["Section", "On the statement €", "In this file €", "Difference €", "Check"]);
      for (const sec of SECTIONS) if (totals[sec] != null) { const r = sc.length + 1;
        sc.push([sec, totals[sec], f(`SUMIFS(Details!E2:E${last},Details!D2:D${last},A${r})`, EUR), f(`C${r}-B${r}`, EUR), { t: "s", f: `IF(ABS(D${r})<0.01,"OK","CHECK")` }]); }
      const r = sc.length + 1;
      sc.push(["TOTAL", f(`SUM(B2:B${r - 1})`, EUR), f(`Details!E${tr}`, EUR), f(`C${r}-B${r}`, EUR), { t: "s", f: `IF(ABS(D${r})<0.01,"OK","CHECK")` }]);
    }
    XLSX.utils.book_append_sheet(wb, sws, "Summary");
    XLSX.utils.book_append_sheet(wb, dws, "Details");
    if (al.length) { const aws = XLSX.utils.aoa_to_sheet(al); aws["!cols"] = [{ wch: 36 }, { wch: 14 }, { wch: 10 }];
      Object.keys(aws).forEach(k => { const c = aws[k]; if (k[0] !== "!" && c.t === "n") c.z = k[0] === "B" ? EUR : PCTF; }); XLSX.utils.book_append_sheet(wb, aws, "Allocation"); }
    if (sc.length) { const cws = XLSX.utils.aoa_to_sheet(sc); cws["!cols"] = [{ wch: 24 }, { wch: 18 }, { wch: 16 }, { wch: 14 }, { wch: 10 }]; XLSX.utils.book_append_sheet(wb, cws, "Statement check"); }
    // keep Summary second, Details third
    wb.SheetNames = ["Holdings", "Summary", "Details", ...wb.SheetNames.filter(x => !["Holdings", "Summary", "Details"].includes(x))];
    return wb;
  }

  function num(v) {
    if (v == null || v === "") return null;
    if (typeof v === "number") return v;
    let s = String(v).replace(/€|\s/g, "");
    s = /^-?\d{1,3}(\.\d{3})*(,\d+)?$/.test(s) ? s.replace(/\./g, "").replace(",", ".") : s.replace(",", ".");
    const x = parseFloat(s); return isNaN(x) ? null : x;
  }
  function parseWorkbook(bytes) {
    let wb;
    try { wb = XLSX.read(bytes, { type: "array" }); } catch (e) { throw new Error("This file is not a valid Excel workbook (.xlsx)"); }
    const ws = wb.Sheets.Holdings || wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
    const head = (rows[0] || []).map(h => String(h || "").trim().toLowerCase());
    const col = {};
    const tests = [["isin", t => t.includes("isin") || t === "ticker"], ["name", t => t.includes("name")], ["value", t => t.includes("current value") || t === "value"],
      ["cost_basis", t => t.startsWith("paid")], ["monthly", t => t.includes("monthly")], ["kind", t => t.startsWith("type")], ["section", t => t.startsWith("section")],
      ["units", t => t.startsWith("units")], ["unit_price", t => t.includes("price per unit")], ["currency", t => t.includes("currency")]];
    head.forEach((h, i) => { for (const [k, t] of tests) if (h && !(k in col) && t(h)) { col[k] = i; break; } });
    if (!("isin" in col) || !("value" in col)) throw new Error("The first sheet needs the columns 'ISIN or ticker' and 'Current value €'");
    const kinds = Object.fromEntries(Object.entries(TYPE_NAME).map(([k, v]) => [v.toLowerCase(), k]));
    const assets = [], report = [];
    rows.slice(1).forEach((r, i) => {
      const rowN = i + 2, get = k => (k in col ? r[col[k]] : null);
      let code = String(get("isin") ?? "").trim().toUpperCase();
      const name = String(get("name") ?? "").trim(), value = num(get("value"));
      if (!code && !name && value == null) return;
      let kind = kinds[String(get("kind") ?? "").trim().toLowerCase()] || null;
      const a = { id: "x" + rowN + "_" + Date.now().toString(36), enabled: true, isin: code || null, name, value: value || 0,
        cost_basis: num(get("cost_basis")), monthly: num(get("monthly")) || 0, annual_return: null };
      if (!kind && !code && CASH_RE.test(name)) kind = "cash";
      if (kind === "cash") Object.assign(a, { kind: "cash", isin: null, name: name.replace(/\s*\(cash\)$/i, "") || "Cash", tax: 0.26 });
      else if (code) {
        if (/^[A-Z]{2,6}$/.test(code) && (!kind || kind === "crypto")) { code = code.includes("-") ? code : code + "-EUR"; a.isin = code; }
        let info = null;
        try { if (kind !== "bond" && kind !== "private") info = ENGINE.resolve(code); } catch (e) { info = null; }
        if (info && info.kind !== "bond") { a.kind = kind || info.kind; a.symbol = info.symbol; a.name = name || info.name; }
        else if (kind === "bond" || (info && info.kind === "bond")) {
          a.kind = "bond"; a.name = name || (info ? info.name : code);
        } else {
          a.kind = kind || (/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(code) ? "etf" : "stock");
          a.name = name || code;
          if (!kind) report.push({ row: rowN, code, msg: "Not mapped yet: imported as an ETF and simulated with a similar index until you map it on the Products page. Change its type in Holdings if it is a private fund or a bond." });
        }
      } else { a.kind = kind || "manual"; report.push({ row: rowN, code: name, msg: "No ISIN: imported as Fixed return; set its expected return in Holdings." }); }
      if (a.kind === "crypto") a.tax = 0.33;
      const units = num(get("units")), price = num(get("unit_price"));
      if (units != null) { if (a.kind === "bond") a.nominal = `${units} ${String(get("currency") || "EUR").trim().toUpperCase()}`; else a.units = units; }
      if (price != null) a.unit_price = price;
      if (a.kind === "bond" && price == null) report.push({ row: rowN, code: code || name, msg: "Recognised as a bond. Its expected return uses a prudent 3% until you add its price (% of par) in Holdings." });
      a.section = String(get("section") ?? "").trim() || SECTION_OF[a.kind] || "Securities account";
      if (value == null) report.push({ row: rowN, code: code || name, msg: "Current value missing: set to 0." });
      assets.push(a);
    });
    const statement = {};
    const st = wb.Sheets["Statement check"] || wb.Sheets.Statement;
    if (st) {
      const totals = {};
      XLSX.utils.sheet_to_json(st, { header: 1, raw: true, defval: null }).forEach(r => {
        if (r && SECTIONS.includes(r[0]) && num(r[1]) != null) totals[r[0]] = num(r[1]);
      });
      if (Object.keys(totals).length) statement.totals = totals;
    }
    let name = null;
    if (wb.Sheets.Summary) name = String((wb.Sheets.Summary.A1 || {}).v || "").trim() || null;
    if (wb.Sheets.Settings) { const kv = Object.fromEntries(XLSX.utils.sheet_to_json(wb.Sheets.Settings, { header: 1 }).filter(r => r && r[0]).map(r => [String(r[0]).trim(), r[1]])); name = (kv["Profile name"] || "").trim() || name; }
    return { name, assets, statement, report };
  }
  const KEEP = ["kind", "symbol", "section", "units", "unit_price", "nominal", "price_date", "custody", "description", "ter", "sri", "proxy", "tax",
    "annual_return", "volatility", "gov_share", "asset_class", "id"];
  function merge(oldA, newA) {
    const key = a => (a.isin || "").toUpperCase() || (a.kind === "cash" ? "cash" : (a.name || "").toLowerCase());
    const old = Object.fromEntries(oldA.map(a => [key(a), a]));
    return newA.map(a => { const o = old[key(a)]; if (!o) return a; const m = { ...a }; KEEP.forEach(k => { if (k in o) m[k] = o[k]; }); m.name = a.name || o.name; return m; });
  }
  function reconcile(pf) {
    const totals = (pf.statement || {}).totals || {}, sums = {};
    (pf.assets || []).filter(a => a.enabled !== false).forEach(a => { const s = a.section || SECTION_OF[a.kind] || "Securities account"; sums[s] = (sums[s] || 0) + (+a.value || 0); });
    const totApp = +Object.values(sums).reduce((x, y) => x + y, 0).toFixed(2);
    const vals = Object.entries(totals).filter(([k, v]) => k !== "Total" && v != null).map(([, v]) => v);
    const totSt = totals.Total != null ? totals.Total : (vals.length ? +vals.reduce((x, y) => x + y, 0).toFixed(2) : null);
    return { total_app: totApp, total_statement: totSt, total_diff: totSt == null ? null : +(totApp - totSt).toFixed(2) };
  }
  function saveFile(content, filename, mime) {
    const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
  const safe = n => (n || "profile").replace(/[\\/:*?"<>|]+/g, "").trim() || "profile";

  // ------------------------------------------------------------ the "API"
  const snapshot = r => { const s = r.summary; return { date: new Date().toISOString().slice(0, 10), months: s.months, invested: s.invested,
    p10: s.net.p10, p50: s.net.p50, p90: s.net.p90, irr_p50: s.irr_p50, prob_loss: s.prob_loss }; };
  const tick = () => new Promise(r => setTimeout(r, 0));   // let the page repaint before heavy maths

  // The heavy maths runs in a background worker (worker.js) so clicks and typing never wait for it.
  // Opened from a file (double-click) browsers refuse workers: then it runs here, as before.
  let worker = null, wSeq = 0;
  const wPending = new Map();
  try {
    if (location.protocol !== "file:") {
      worker = new Worker("worker.js" + (document.currentScript ? new URL(document.currentScript.src).search : ""));
      worker.onmessage = e => { const p = wPending.get(e.data.id); if (!p) return; wPending.delete(e.data.id);
        if (e.data.err != null) p.reject(new Error(e.data.err)); else p.resolve(e.data.ok); };
      worker.onerror = () => { worker = null; for (const p of wPending.values()) p.reject(new Error("The calculation stopped, please retry")); wPending.clear(); };
    }
  } catch (e) { worker = null; }
  async function heavy(fn, ...args) {
    if (!worker) { await tick(); return ENGINE[fn](...args); }
    const id = ++wSeq;
    return new Promise((resolve, reject) => { wPending.set(id, { resolve, reject }); const custom = sentVer !== productsVer ? prodDb() : undefined; sentVer = productsVer;
      worker.postMessage({ id, fn, args, url: ENGINE.dataUrl(), custom }); });
  }

  async function call(path, opts = {}) {
    await ENGINE.load();
    if (!products) ENGINE.setCustom(prodDb());
    const method = (opts.method || "GET").toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : {};
    const [route, qs] = path.split("?");
    const q = new URLSearchParams(qs || "");
    const d = db();
    let m;
    if (route === "/api/profiles" && method === "GET") return { active: d.active, profiles: sorted(d).map(p => row(p, false)) };
    if (route === "/api/profiles" && method === "POST") {
      const src = body.from ?? "empty";
      const pf = src === "excel" ? structuredClone(DEFAULT_PORTFOLIO) : src === "empty" ? { settings: structuredClone(DEFAULT_PORTFOLIO.settings), assets: [] } : find(d, src).portfolio;
      return row(create(d, body.name, pf, body.note || ""));
    }
    if ((m = route.match(/^\/api\/profiles\/(\d+)$/))) {
      const p = find(d, m[1]);
      if (method === "GET") { d.active = p.id; save(d); return row(p); }
      if (method === "PATCH") {
        if (body.portfolio) p.portfolio = body.portfolio;
        if (body.name != null) { if (!body.name.trim()) throw new Error("The name can't be empty"); p.name = body.name.trim(); }
        if (body.note != null) p.note = body.note;
        if (body.is_main) d.profiles.forEach(x => { x.is_main = x.id === p.id; });
        p.updated_at = now(); save(d); return { ok: true };
      }
      if (method === "DELETE") {
        if (d.profiles.length <= 1) throw new Error("You can't delete the only profile");
        d.profiles = d.profiles.filter(x => x.id !== p.id);
        if (p.is_main) d.profiles[0].is_main = true;
        if (d.active === p.id) d.active = d.profiles[0].id;
        save(d); return { active: d.active };
      }
    }
    if ((m = route.match(/^\/api\/profiles\/(\d+)\/code$/))) return { code: await codeOf(find(d, m[1])) };
    if (route === "/api/profiles/import_code") return importDoc(d, await decode(body.code));
    if (route === "/api/profiles/import") return importDoc(d, body);
    if (route === "/api/prefs") { if (method === "PUT") { d.prefs = { ...(d.prefs || {}), ...body }; save(d); } return d.prefs || {}; }
    if (route === "/api/products" && method === "GET") {
      const pk = ENGINE.pack(), d = prodDb();
      const mine = Object.entries(d.instruments).map(([k, x]) => productRow(k, x, true))
        .concat(Object.entries(d.bonds).map(([k, b]) => ({ key: k, name: `${b.issuer} ${b.coupon}% ${b.maturity.slice(0, 4)}`, kind: "bond", custom: true, maturity: b.maturity })));
      const base = Object.entries(pk.instruments).filter(([k]) => ENGINE.isBase(k)).map(([k, x]) => productRow(k, x, false))
        .concat(Object.entries(pk.bonds).filter(([k]) => ENGINE.isBase(k)).map(([k, b]) => ({ key: k, name: `${b.issuer} ${b.coupon}% ${b.maturity.slice(0, 4)}`, kind: "bond", custom: false, maturity: b.maturity })));
      return { bridge: MAPPER.bridge(), built: pk.built, mine, base };
    }
    if (route === "/api/products/map") return mapProduct(body.q);
    if ((m = route.match(/^\/api\/products\/([^/]+)$/)) && method === "DELETE") {
      const d = prodDb(), k = decodeURIComponent(m[1]); delete d.instruments[k]; delete d.bonds[k]; prodSave(); return { ok: true };
    }
    if (route === "/api/products/refresh") {      // prices of mapped products older than a day
      const d = prodDb(), out = [];
      for (const [k, x] of Object.entries(d.instruments)) {
        if (x.mapped_at && Date.now() - new Date(x.mapped_at) < 20 * 3600e3 && !body.force) continue;
        try { d.instruments[k] = await MAPPER.map(k); out.push(k); } catch (e) { /* keep the old copy */ }
      }
      if (out.length) prodSave();
      return { refreshed: out };
    }
    if (route === "/api/bridge") {
      if (method === "PUT") { if (body.url) await MAPPER.test(body.url); MAPPER.setBridge(body.url || ""); }
      return { url: MAPPER.bridge() };
    }
    if (route === "/api/search") return ENGINE.search(q.get("q"));
    if (route === "/api/resolve") return ENGINE.resolve(q.get("q"));
    if (route === "/api/simulate") {
      const r = await heavy("simulate", body.portfolio);
      if (body.profile_id) { const p = d.profiles.find(x => x.id === +body.profile_id); if (p) { p.portfolio = body.save || body.portfolio; p.last_result = snapshot(r); p.updated_at = now(); save(d); } }
      return r;
    }
    if (route === "/api/plan") return heavy("planGoal", body.portfolio, +body.target, +body.prob, { fromZero: !!body.from_zero, budget: body.budget != null ? +body.budget : null });
    if (route === "/api/analysis") return heavy("analyze", body.portfolio);
    if (route === "/api/exposure") return heavy("exposure", body.portfolio);
    if (route === "/api/past") return heavy("pastValue", body.portfolio);
    if (route === "/api/holding") return heavy("holding", body.asset, body.portfolio || {});
    if (route === "/api/holdings_forecast") return heavy("holdingsForecast", body.portfolio);
    if (route === "/api/holding_forecast") return heavy("holdingForecast", body.asset, body.portfolio || {}, body.monthly);
    if (route === "/api/compare") {
      const out = [];
      for (const id of (body.ids || []).slice(0, 6)) {
        const p = find(d, id), pf = structuredClone(p.portfolio);
        pf.settings = { ...(pf.settings || {}), seed: 42, ...(body.months ? { months: +body.months } : {}) };
        const r = await heavy("simulate", pf);
        out.push({ id: p.id, name: p.name, is_main: p.is_main, monthly: row(p, false).monthly, summary: r.summary, p50: r.bands.p50, p10: r.bands.p10, p90: r.bands.p90, invested: r.invested, dates: r.dates });
      }
      if (out.length < 2) throw new Error("Pick at least two profiles to compare");
      return { profiles: out };
    }
    if (route === "/api/excel/import") {
      const bytes = Uint8Array.from(atob(body.content), c => c.charCodeAt(0));
      const parsed = parseWorkbook(bytes);
      if (!parsed.assets.length) throw new Error("No holdings found in the first sheet");
      let p;
      if (body.mode === "update" && body.target) {
        p = find(d, body.target);
        p.portfolio.assets = merge(p.portfolio.assets || [], parsed.assets);
        if (parsed.statement.totals) p.portfolio.statement = parsed.statement;
        p.updated_at = now(); d.active = p.id; save(d);
      } else {
        const pf = { settings: structuredClone(DEFAULT_PORTFOLIO.settings), assets: parsed.assets };
        if (parsed.statement.totals) pf.statement = parsed.statement;
        p = create(d, body.name || parsed.name || "Imported from Excel", pf, "Imported from Excel");
      }
      return { profile: row(p), report: parsed.report, reconcile: reconcile(p.portfolio) };
    }
    throw new Error("Unknown request " + route);
  }

  async function download(url) {
    await ENGINE.load();
    const d = db();
    let m;
    if (url === "/download/template.xlsx") return saveFile(XLSX.write(buildWorkbook(null, {}), { type: "array", bookType: "xlsx" }), "PAC Simulator - template.xlsx", XLSX_MIME);
    if ((m = url.match(/^\/download\/profile\/(\d+)\.xlsx$/))) {
      const p = find(d, m[1]); await tick();
      const res = {};
      for (const [k, fn] of [["sim", "simulate"], ["past", "pastValue"], ["exposure", "exposure"]]) { try { res[k] = await heavy(fn, structuredClone(p.portfolio)); } catch (e) { res[k] = null; } }
      return saveFile(XLSX.write(buildWorkbook(p, res), { type: "array", bookType: "xlsx" }), safe(p.name) + ".xlsx", XLSX_MIME);
    }
    if ((m = url.match(/^\/download\/profile\/(\d+)\.json$/))) {
      const p = find(d, m[1]);
      const doc = { format: EXPORT_FORMAT, version: 1, name: p.name, note: p.note, portfolio: p.portfolio };
      return saveFile(JSON.stringify(doc, null, 1), safe(p.name) + ".json", "application/json");
    }
    throw new Error("Unknown download " + url);
  }

  return { call, download, parseWorkbook, buildWorkbook };
})();
