"use strict";
/* Maps a new product right in the browser, the same way the nightly job does:
   finds its listing on Yahoo Finance (via the data bridge, a small Cloudflare Worker,
   because Yahoo doesn't let browsers read it directly), downloads its whole price history,
   converts it to EUR, extends young histories with an index (from the data pack),
   and works out its statistics and market-climate signals.
   The result has the same shape as an instrument of data/market.json. */

const MAPPER = (() => {
  const DEFAULT_BRIDGE = "https://pac-bridge.poc-suite-consulting.workers.dev";   // bridge/worker.js on Cloudflare
  const BRIDGE_KEY = "pac-simulator-bridge";
  const bridge = () => (localStorage.getItem(BRIDGE_KEY) || DEFAULT_BRIDGE).trim().replace(/\/+$/, "");
  const setBridge = url => { if (url) localStorage.setItem(BRIDGE_KEY, url.trim()); else localStorage.removeItem(BRIDGE_KEY); };

  const EUR_SUFFIXES = [".MI", ".DE", ".AS", ".PA"];
  const FIGI_EXCH = [["IM", ".MI"], ["GY", ".DE"], ["GR", ".DE"], ["NA", ".AS"], ["FP", ".PA"], ["LN", ".L"], ["SW", ".SW"], ["US", ""]];
  const KIND = { ETF: "etf", MUTUALFUND: "etf", EQUITY: "stock", CRYPTOCURRENCY: "crypto" };
  const isIsin = q => /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(q);

  // same rules as builder/proxies.py
  const WORLD = [["^990100-USD-STRD", 0.023, "MSCI World index"]], US = [["VFINX", 0, "Vanguard S&P 500 fund"]];
  const RULES = [
    [["gold"], [["GLD", 0, "SPDR Gold Shares ETF"], ["GC=F", 0, "gold futures"]]],
    [["nasdaq"], [["QQQ", 0, "Invesco QQQ ETF"], ["^NDX", 0.008, "Nasdaq-100 index"]]],
    [["small cap", "smallcap", "small-cap"], [["NAESX", 0, "Vanguard Small Cap fund (US)"]]],
    [["emerging", " em ", "em imi", "msci em"], [["VEIEX", 0, "Vanguard Emerging Markets fund"]]],
    [["switzerland", "swiss", "svizzera"], [["EWL", 0, "iShares MSCI Switzerland ETF"]]],
    [["ftse mib", "italy", "italia"], [["EWI", 0, "iShares MSCI Italy ETF"]]],
    [["s&p 500", "s&p500", "sp 500", "cape us", " usa", "us sector", "msci usa"], US],
    [["msci world", "all-world", "all world", "all cap", "all-cap", "acwi", "ftse developed", "world"], WORLD],
  ];
  const LEV_BASE = { nasdaq: [["^NDX", 0.008, "Nasdaq-100 index"]], "s&p": [["^GSPC", 0.018, "S&P 500 index"]] };

  // ------------------------------------------------------------ helpers
  const mean = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  const std = a => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1)); };
  const clip = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const r5 = x => (x == null || !isFinite(x) ? null : Math.round(x * 1e5) / 1e5);
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  const mIdx = ym => { const [y, m] = ym.split("-").map(Number); return y * 12 + (m - 1); };
  const mStr = i => `${Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, "0")}`;

  async function yget(path, params) {
    if (!bridge()) throw new Error("The data bridge is not set up yet (Products page).");
    const u = new URL(`${bridge()}/yahoo/${path}`);
    Object.entries(params || {}).forEach(([k, v]) => u.searchParams.set(k, v));
    const r = await fetch(u);
    if (!r.ok) return null;
    return r.json();
  }
  async function figi(isin) {
    if (!bridge()) return [];
    try {
      const r = await fetch(`${bridge()}/openfigi`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify([{ idType: "ID_ISIN", idValue: isin }]) });
      if (!r.ok) return [];
      return ((await r.json())[0] || {}).data || [];
    } catch (e) { return []; }
  }

  /* Whole daily history of a Yahoo symbol: {d: ["YYYY-MM-DD"], p: [], meta} or null. */
  async function chart(sym) {
    let j;
    try { j = await yget(`v8/finance/chart/${encodeURIComponent(sym)}`, { period1: 0, period2: Math.floor(Date.now() / 1000), interval: "1d", events: "div,split" }); }
    catch (e) { if (/bridge/.test(e.message)) throw e; return null; }
    const res = j && j.chart && j.chart.result && j.chart.result[0];
    if (!res || !res.timestamp) return null;
    const ind = res.indicators || {};
    const closes = ((ind.adjclose || [])[0] || {}).adjclose || ((ind.quote || [])[0] || {}).close;
    if (!closes) return null;
    const byDay = new Map();
    res.timestamp.forEach((t, i) => { const v = closes[i]; if (v != null && isFinite(v)) byDay.set(day(t * 1000), v); });
    let d = [...byDay.keys()].sort(), p = d.map(k => byDay.get(k));
    // data-quality guard (as builder/data.py clean): keep only what comes after impossible points
    let cut = -1;
    for (let i = 0; i < p.length; i++) { const r = i ? p[i] / p[i - 1] - 1 : 0; if (p[i] <= 0 || r < -0.9 || r > 4) cut = i; }
    if (cut >= 0) { d = d.slice(cut + 1); p = p.slice(cut + 1); }
    if (!p.length) return null;
    const m = res.meta || {};
    return { d, p, meta: { currency: m.currency, type: m.instrumentType, name: m.longName || m.shortName || sym } };
  }

  /* Price history in EUR (same days). */
  async function toEur(h) {
    let cur = h.meta.currency || "EUR", f = 1;
    if (cur === "EUR") return h;
    if (cur === "GBp" || cur === "GBX") { cur = "GBP"; f = 0.01; }
    const fx = await chart(`EUR${cur}=X`);           // units of currency per 1 EUR
    const pk = ENGINE.pack();
    const fxUsd = cur === "USD" && pk.fx_usd ? pk.fx_usd : null;   // monthly since 1971 (before Yahoo's daily rates)
    const fxMap = new Map(fx ? fx.d.map((k, i) => [k, fx.p[i]]) : []);
    const firstFx = fx ? fx.d[0] : "9999";
    const d = [], p = [];
    let last = null;
    for (let i = 0; i < h.d.length; i++) {
      const k = h.d[i];
      if (fxMap.has(k)) last = fxMap.get(k);
      let rate = k >= firstFx ? last : null;
      if (rate == null && fxUsd) { const j = mIdx(k.slice(0, 7)) - mIdx(fxUsd.start); if (j >= 0 && j < fxUsd.v.length) rate = fxUsd.v[j]; }
      if (rate) { d.push(k); p.push(h.p[i] * f / rate); }
    }
    return { d, p, meta: { ...h.meta, currency: "EUR", quoted: h.meta.currency } };
  }

  // ------------------------------------------------------------ finding the listing
  async function findListing(q) {
    const isin = isIsin(q);
    let cands = [];
    const s = await yget("v1/finance/search", { q, quotesCount: 10, newsCount: 0 }).catch(() => null);
    const quotes = ((s && s.quotes) || []).filter(x => x.symbol);
    const rank = sym => { const i = EUR_SUFFIXES.findIndex(x => sym.endsWith(x)); return i < 0 ? EUR_SUFFIXES.length : i; };
    if (isin) {
      cands = quotes.map(x => x.symbol).sort((a, b) => rank(a) - rank(b));
      for (const [code, suf] of FIGI_EXCH) for (const r of await figiRows(q)) if (r.exchCode === code && r.ticker) cands.push(r.ticker.replace("/", "-") + suf);
      // US companies: the main US listing has by far the longest history (converted to EUR)
      if (q.startsWith("US")) cands.sort((a, b) => (/[.]/.test(a) ? 1 : 0) - (/[.]/.test(b) ? 1 : 0));
    } else {
      cands = [q.toUpperCase(), ...quotes.map(x => x.symbol)];
    }
    cands = [...new Set(cands)].slice(0, 8);
    let best = null;
    for (const sym of cands) {
      const h = await chart(sym);
      if (!h || h.p.length < 20) continue;
      const c = { symbol: sym, h };
      if ((h.meta.currency === "EUR" || (isin && q.startsWith("US") && !/[.]/.test(sym))) && h.p.length >= 250) return c;   // a long EUR (or main US) listing: done
      if (!best || h.p.length > best.h.p.length + 250 || (best.h.p.length < 250 && h.p.length > best.h.p.length)) best = c;
    }
    return best;
  }
  let figiCache = {};
  async function figiRows(isin) { if (!figiCache[isin]) figiCache[isin] = await figi(isin); return figiCache[isin]; }

  async function bondTerms(isin) {
    const d = (await figiRows(isin))[0] || {};
    const m = /\s(\d+(?:\.\d+)?)\s+(\d{2})\/(\d{2})\/(\d{2,4})/.exec(d.ticker || "");
    if (!m) return null;
    let y = +m[4]; if (y < 100) y += 2000;
    const title = s => (s || "").toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
    return { coupon: +m[1], maturity: `${y}-${m[2]}-${m[3]}`, issuer: title(d.name), ticker: d.ticker };
  }

  // ------------------------------------------------------------ history and statistics
  function monthlyOf(h) {           // last price of each month
    const months = [], p = [];
    h.d.forEach((k, i) => { const m = k.slice(0, 7); if (months[months.length - 1] === m) p[p.length - 1] = h.p[i]; else { months.push(m); p.push(h.p[i]); } });
    return { start: months[0], months, p };
  }
  function cagrYears(h, years) {
    const end = new Date(h.d[h.d.length - 1]), start = new Date(end); start.setFullYear(start.getFullYear() - years);
    if (new Date(h.d[0]) > new Date(start.getTime() + 10 * 864e5)) return null;
    const s = start.toISOString().slice(0, 10);
    let i = 0; while (i + 1 < h.d.length && h.d[i + 1] <= s) i++;
    return Math.pow(h.p[h.p.length - 1] / h.p[i], 1 / years) - 1;
  }
  function chainFor(kind, name, isin, lev) {
    if (kind === "crypto") return [];
    if (kind === "stock") return (isin || "").startsWith("US") ? US : WORLD;
    const n = ` ${(name || "").toLowerCase()} `;
    if (lev > 1) { for (const [k, c] of Object.entries(LEV_BASE)) if (n.includes(k)) return c; return []; }
    for (const [keys, chain] of RULES) if (keys.some(k => n.includes(k))) return chain;
    return [];
  }
  function leverage(name) {
    const n = (name || "").toLowerCase(), m = /(\d(?:\.\d)?)\s*x\b/.exec(n);
    return m && (/leverag|daily/.test(n) || +m[1] >= 2) ? +m[1] : 1;
  }
  function climateOf(lr, h) {
    // 1. volatility: last month of trading days vs long run
    const dr = []; for (let i = Math.max(1, h.p.length - 21); i < h.p.length; i++) dr.push(h.p[i] / h.p[i - 1] - 1);
    const volNow = h.p.length > 30 ? std(dr) * Math.sqrt(252) : null, volLong = std(lr.map(Math.expm1)) * Math.sqrt(12);
    const volRatio = volNow && volLong ? clip(volNow / volLong, 0.6, 2.0) : 1;
    // 2. momentum: last 12 months vs the usual 12 months
    const mom12 = lr.length >= 24 ? Math.expm1(lr.slice(-12).reduce((s, x) => s + x, 0)) : null, avg12 = Math.expm1(mean(lr) * 12);
    const momTilt = mom12 != null ? clip(0.15 * (mom12 - avg12), -0.02, 0.02) : 0;
    // 3. valuation: distance from the long-run log-linear trend, half of it closed in 10 years
    const cum = [0]; lr.forEach(x => cum.push(cum[cum.length - 1] + x));
    const n = cum.length, tm = (n - 1) / 2, cm = mean(cum);
    let sxy = 0, sxx = 0; cum.forEach((c, t) => { sxy += (t - tm) * (c - cm); sxx += (t - tm) ** 2; });
    const slope = sxy / sxx, icpt = cm - slope * tm, dev = Math.expm1(cum[n - 1] - (slope * (n - 1) + icpt));
    const valTilt = lr.length >= 120 ? clip(-0.5 * Math.log1p(dev) / 10, -0.02, 0.02) : 0;
    return { vol_now: volNow, vol_long: volLong, vol_ratio: volRatio, mom12, avg12, mom_tilt: momTilt, trend_dev: dev, val_tilt: valTilt,
      trend_years: +(lr.length / 12).toFixed(1), sentiment: { score: 0, n: 0, n_scored: 0, headlines: [] }, sent_tilt: 0,
      tilt_12m: momTilt + valTilt };
  }

  /* Everything about one product, like an instrument of market.json. */
  async function map(query) {
    const q = (query || "").trim().toUpperCase();
    if (!q) throw new Error("Type an ISIN or a ticker");
    if (!bridge()) throw new Error("The data bridge is not set up yet: see the Products page.");
    const found = await findListing(q);
    if (!found) {
      if (isIsin(q)) { const b = await bondTerms(q); if (b) return { key: q, bond: b }; }
      throw new Error(`No price history found for ${q}`);
    }
    const { symbol } = found;
    const meta = found.h.meta;
    const kind = KIND[(meta.type || "").toUpperCase()] || "etf";
    const h = await toEur(found.h);
    if (h.p.length < 20) throw new Error(`Not enough prices in EUR for ${symbol}`);
    const name = meta.name;

    // monthly returns on complete months
    const mo = monthlyOf(h), curMonth = new Date().toISOString().slice(0, 7);
    let mp = mo.p.slice(), mm = mo.months.slice();
    if (mm[mm.length - 1] >= curMonth) { mp = mp.slice(0, -1); mm = mm.slice(0, -1); }
    const rOwn = []; for (let i = 1; i < mp.length; i++) rOwn.push(mp[i] / mp[i - 1] - 1);
    const ownStart = mm[1] || mm[0];

    // statistics on its own history
    const yrs = (new Date(h.d[h.d.length - 1]) - new Date(h.d[0])) / (365.25 * 864e5);
    let peak = 0, dd = 0; for (const v of h.p) { peak = Math.max(peak, v); dd = Math.min(dd, v / peak - 1); }
    const stats = { symbol, start: h.d[0], last_date: h.d[h.d.length - 1], last_price: r5(h.p[h.p.length - 1]), years: +yrs.toFixed(1),
      months: rOwn.length, cagr_full: yrs > 0.5 ? r5(Math.pow(h.p[h.p.length - 1] / h.p[0], 1 / yrs) - 1) : null,
      cagr_1y: r5(cagrYears(h, 1)), cagr_3y: r5(cagrYears(h, 3)), cagr_5y: r5(cagrYears(h, 5)), cagr_10y: r5(cagrYears(h, 10)),
      vol: rOwn.length > 2 ? r5(std(rOwn) * Math.sqrt(12)) : null, max_drawdown: r5(dd), fresh: true };

    // extended history: the months before it existed come from an index of the same market
    const lev = kind === "etf" ? leverage(name) : 1, ter = kind === "etf" ? 0.002 : 0;
    const P = ENGINE.pack().proxies || {};
    let ext = rOwn.slice(), extStart = mIdx(ownStart);
    const used = [];
    // a single stock with 15+ years of its own is not extended: decades of market-like growth would hide its own record
    const chain = kind === "stock" && rOwn.length >= 180 ? [] : chainFor(kind, name, q, lev);
    for (const [sym, div, label] of chain) {
      const px = P[sym]; if (!px) continue;
      let pr = px.r.slice(), note = label;
      const ps = mIdx(px.start);
      if (lev > 1) { const fee = ter || 0.0075; pr = pr.map(r => Math.max(-0.95, lev * (r + div / 12) - fee / 12)); note = `${label} at ${lev}x leverage (monthly approximation)`; }
      else if (div) pr = pr.map(r => r + (div - ter) / 12);
      if (kind === "stock") {
        // a single stock: the market's swings scaled to the stock's own (1x-3x), same long-run growth as the market
        const a = rOwn.slice(-36), off = mIdx(ownStart) + rOwn.length - a.length - ps, b = pr.slice(Math.max(0, off), Math.max(0, off) + a.length);
        const k = a.length >= 12 && b.length >= 12 ? clip(std(a) / std(b), 1, 3) : 2;
        const mu = mean(pr), lr = pr.map(r => Math.log1p(Math.max(-0.95, mu + (r - mu) * k))), shift = mean(pr.map(Math.log1p)) - mean(lr);
        pr = lr.map(l => Math.expm1(l + shift)); note = `${label}, swings ×${k.toFixed(1)}`;
      }
      const nBefore = extStart - ps;
      if (nBefore > 0) {
        const before = pr.slice(0, Math.min(nBefore, pr.length));
        if (before.length === nBefore) {
          used.push({ symbol: sym, label: note, from: mStr(ps), to: mStr(extStart - 1) });
          ext = before.concat(ext); extStart = ps;
        }
      }
    }

    // weekly prices of the last 10 years (Fridays) and monthly prices since listing
    const lastD = new Date(h.d[h.d.length - 1] + "T00:00:00Z"), from = new Date(lastD); from.setUTCFullYear(from.getUTCFullYear() - 10);
    while (from.getUTCDay() !== 5) from.setUTCDate(from.getUTCDate() + 1);
    const w = { start: from.toISOString().slice(0, 10), p: [] };
    let j = 0;
    for (let t = new Date(from); t <= lastD; t.setUTCDate(t.getUTCDate() + 7)) {
      const k = t.toISOString().slice(0, 10);
      while (j + 1 < h.d.length && h.d[j + 1] <= k) j++;
      if (h.d[j] <= k) w.p.push(r5(h.p[j]));
      else if (!w.p.length) w.start = new Date(t.getTime() + 7 * 864e5).toISOString().slice(0, 10);
    }

    const lr = ext.map(Math.log1p);
    return {
      key: q, custom: true, mapped_at: new Date().toISOString(),
      name, kind, symbol, quoted: h.meta.quoted || "EUR",
      last: r5(h.p[h.p.length - 1]), last_date: h.d[h.d.length - 1],
      own_start: ownStart, ext_start: mStr(extStart),
      r: ext.map(r5), proxies: used, stats,
      w, m: { start: mo.start, p: mo.p.map(r5) },
      profile: {}, climate: lr.length > 12 ? climateOf(lr, h) : null,
    };
  }

  /* Is the bridge answering? */
  async function test(url) {
    const r = await fetch(`${(url || bridge()).replace(/\/+$/, "")}/yahoo/v1/finance/search?q=IWDA&quotesCount=1&newsCount=0`);
    if (!r.ok) throw new Error(`The bridge answered ${r.status}`);
    const j = await r.json();
    if (!j || !j.quotes) throw new Error("The bridge answered, but not with Yahoo data");
    return true;
  }

  return { map, test, bridge, setBridge, isIsin };
})();
