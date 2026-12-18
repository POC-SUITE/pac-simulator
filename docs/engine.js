"use strict";
/* PAC Simulator engine, running entirely in the browser.
   A faithful port of the Python engine: Monte Carlo block bootstrap on real
   monthly returns, Italian taxes, automatic returns (bonds, private markets,
   cash), inflation, market climate, past performance, risk analytics, exposure.
   Market data comes from data/market.json, rebuilt every night on GitHub. */

const ENGINE = (() => {
  let PACK = null;
  const TAX_EQUITY = 0.26, TAX_GOV = 0.125, TAX_CRYPTO = 0.33, ECB_TARGET = 0.02;
  const PRICED = new Set(["etf", "stock", "crypto"]);
  const PCTS = [5, 10, 25, 50, 75, 90, 95];

  // ------------------------------------------------------------ helpers
  const mIdx = ym => { const [y, m] = ym.split("-").map(Number); return y * 12 + (m - 1); };
  const mStr = i => `${Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, "0")}`;
  function rng(seed) {            // mulberry32: reproducible scenarios
    let a = seed >>> 0;
    return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  }
  function gauss(rand) { let u = 0, v = 0; while (u === 0) u = rand(); while (v === 0) v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
  const mean = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  function std(a) { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1)); }
  function pctSorted(sorted, p) {   // numpy 'linear' percentile on a sorted array
    const n = sorted.length; if (!n) return null;
    const h = (n - 1) * p / 100, lo = Math.floor(h), hi = Math.ceil(h);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (h - lo);
  }
  const percentile = (arr, p) => pctSorted(Float64Array.from(arr).sort(), p);
  const today = () => new Date();
  const taxRate = g => { g = Math.min(Math.max(+g || 0, 0), 1); return TAX_EQUITY * (1 - g) + TAX_GOV * g; };

  // ------------------------------------------------------------ market data
  // opened by double-click (file://) the page can't read files next to it: use the published copy
  const SITE_DATA = "https://poc-suite.github.io/pac-simulator/data/market.json";
  let loading = null;
  const dataUrl = () => location.protocol === "file:" ? SITE_DATA : new URL("data/market.json", location.href).href;
  async function load(url = dataUrl()) {
    if (PACK) return PACK;
    if (loading) return loading;
    loading = loadNow(url);
    try { return await loading; } finally { loading = null; }
  }
  async function loadNow(url) {
    const r = await fetch(url, { cache: "no-cache" });
    if (!r.ok) throw new Error("Could not load the market data (" + r.status + ")");
    PACK = await r.json();
    BASE = { instruments: PACK.instruments, bonds: PACK.bonds, catalog: PACK.catalog };
    setCustom(CUSTOM);
    return PACK;
  }
  /* Products mapped in the browser (Products page): merged with the nightly data pack.
     The pack wins when both have the same ISIN. */
  let BASE = null, CUSTOM = { instruments: {}, bonds: {} };
  function setCustom(c) {
    CUSTOM = c || { instruments: {}, bonds: {} };
    if (!PACK) return;
    const ci = Object.fromEntries(Object.entries(CUSTOM.instruments || {}).filter(([k]) => !BASE.instruments[k]));
    PACK.instruments = { ...BASE.instruments, ...ci };
    PACK.bonds = { ...(CUSTOM.bonds || {}), ...BASE.bonds };
    PACK.catalog = BASE.catalog.concat(Object.entries(ci).map(([k, v]) => [k, v.symbol, v.name, v.kind]));
    PACK.byKey = {};
    for (const [k, v] of Object.entries(PACK.instruments)) {
      PACK.byKey[k.toUpperCase()] = k;
      PACK.byKey[v.symbol.toUpperCase()] = k;
      if (v.kind === "crypto") PACK.byKey[v.symbol.replace(/-EUR$/i, "").toUpperCase()] = k;
    }
  }
  const isBase = k => !!(BASE && (BASE.instruments[k] || BASE.bonds[k]));
  const pack = () => PACK;
  function instKey(a) {
    for (const c of [a.isin, a.symbol]) { if (c && PACK.byKey[String(c).toUpperCase()]) return PACK.byKey[String(c).toUpperCase()]; }
    return null;
  }
  const inst = a => { const k = instKey(a); return k ? PACK.instruments[k] : null; };

  const STANDIN_RULES = [
    [["nasdaq"], "nasdaq"], [["small cap", "smallcap", "small-cap"], "smallcap"],
    [["emerging", " em ", "em imi", "msci em"], "em"], [["switzerland", "swiss", "svizzera"], "swiss"],
    [["ftse mib", "italy", "italia"], "italy"], [["s&p 500", "s&p500", "sp 500", " usa", "msci usa"], "sp500"],
  ];
  function standinFor(name) {
    const n = ` ${(name || "").toLowerCase()} `;
    for (const [keys, k] of STANDIN_RULES) if (keys.some(x => n.includes(x))) return k;
    return "world";
  }

  /* Monthly returns of a priced asset: {start (month index), r: []}, plus info. */
  function returnsOf(a, extend) {
    const x = inst(a);
    if (x) {
      const own = !extend || (a.proxy && /^(no|none|nessuno)$/i.test(a.proxy));
      const start = mIdx(x.ext_start);
      if (own && x.own_start) { const o = mIdx(x.own_start) - start; return { start: start + o, r: x.r.slice(o), x, own: true }; }
      return { start, r: x.r, x, own: false };
    }
    if (a.kind === "crypto") return null;
    const k = standinFor(a.name), s = PACK.standins[k];
    return { start: mIdx(s.start), r: s.r, x: null, standin: s.label };
  }

  function extStats(series) {
    const r = series.r, n = r.length;
    if (n < 2) return {};
    let g = 1, peak = 1, dd = 0, c = 1;
    for (const v of r) { g *= 1 + v; c = g; peak = Math.max(peak, c); dd = Math.min(dd, c / peak - 1); }
    return { cagr_ext: Math.pow(g, 12 / n) - 1, vol_ext: std(r) * Math.sqrt(12), dd_ext: dd,
             ext_start: mStr(series.start) + "-01", ext_years: +(n / 12).toFixed(1) };
  }

  // ------------------------------------------------------------ automatic returns
  function ytm(price, coupon, years, freq) {
    if (years <= 0) return 0;
    const n = years * freq, c = coupon / freq;
    const pv = y => { const r = y / freq, k = Math.ceil(n - 1e-9), first = n - (k - 1); let s = 0;
      for (let i = 0; i < k; i++) s += c / Math.pow(1 + r, first + i); return s + 100 / Math.pow(1 + r, n); };
    let lo = -0.5, hi = 5, mid = 0;
    for (let i = 0; i < 200; i++) { mid = (lo + hi) / 2; if (pv(mid) > price) lo = mid; else hi = mid; }
    return mid;
  }
  function duration(y, coupon, years, freq) {
    const r = y / freq, n = Math.max(1, Math.round(years * freq)), c = coupon / freq;
    let num = 0, den = 0;
    for (let i = 1; i <= n; i++) { const t = i / freq, cf = c + (i === n ? 100 : 0), pv = cf / Math.pow(1 + r, t * freq); num += t * pv; den += pv; }
    return num / den / (1 + r);
  }
  function bondInfo(a) {
    const terms = PACK.bonds[(a.isin || "").toUpperCase()] || (a.coupon != null && a.maturity ? { coupon: +a.coupon, maturity: a.maturity, issuer: "" } : null);
    const price = a.unit_price, cur = String(a.nominal || "EUR").trim().split(/\s+/).pop().toUpperCase();
    if (!terms || !price) return null;
    const years = (new Date(terms.maturity) - today()) / (365.25 * 864e5);
    const info = { coupon: terms.coupon, maturity: terms.maturity, issuer: terms.issuer, price, currency: cur, years: +years.toFixed(1) };
    if (price < 40) return { ...info, method: "distressed", annual_return: 0, volatility: 0,
      note: `Distressed: priced at ${price}% of par (coupon ${terms.coupon}%, due ${terms.maturity.slice(0, 4)}). The market expects a default, so no coupons are assumed.` };
    const freq = cur === "USD" ? 2 : 1, y = ytm(price, terms.coupon, years, freq);
    const gy = (cur === "USD" ? PACK.globals.gov_usd : PACK.globals.gov_eur) ?? (cur === "USD" ? 0.045 : 0.027);
    const spread = Math.max(0, y - gy), er = y - 0.4 * spread, dur = duration(y, terms.coupon, years, freq);
    const vol = Math.hypot(dur * 0.009, cur !== "EUR" ? 0.08 : 0);
    return { ...info, method: "ytm", ytm: y, gov_yield: gy, spread, duration: dur, annual_return: er, volatility: vol,
      note: `Yield to maturity ${(y * 100).toFixed(2)}% (coupon ${terms.coupon}%, price ${price}%, due ${terms.maturity}) minus expected default losses (40% of the ${(spread * 100).toFixed(2)}-pt spread over government bonds) = ${(er * 100).toFixed(2)}%/yr. Volatility from duration ${dur.toFixed(1)} yrs${cur !== "EUR" ? ` plus ${cur}/EUR swings.` : "."}` };
  }
  /* Asset ready for the engine + info on the automatic return (or null). */
  function prepare(a) {
    const auto = a.annual_return == null || a.annual_return === "";
    if (!auto || !["bond", "cash", "private"].includes(a.kind)) return [a, null];
    const g = PACK.globals;
    if (a.kind === "cash") {
      const r = g.ecb_rate ?? 0.02;
      return [{ ...a, annual_return: r }, { method: "ecb", annual_return: r, date: g.ecb_date,
        note: `ECB deposit facility rate ${(r * 100).toFixed(2)}% (as of ${g.ecb_date}), the rate Trade Republic pays on cash. Kept constant over the horizon; interest taxed 26% monthly.` }];
    }
    if (a.kind === "private") return [{ ...a, kind: "etf", _private: true }, { method: "listed_pe",
      note: "No public daily price for private funds: simulated with listed private equity (iShares Listed Private Equity since 2009, Invesco Global Listed Private Equity before). Listed prices swing more than a private fund's NAV, so the range is on the wide side." }];
    const info = bondInfo(a);
    if (!info) return [{ ...a, annual_return: 0.03, volatility: 0.06 }, { method: "fallback", annual_return: 0.03,
      note: "Bond price or terms missing: 3% assumed. Add its price (% of par) in Holdings to get the yield to maturity." }];
    return [{ ...a, annual_return: info.annual_return, volatility: info.volatility }, info];
  }

  function seriesFor(a, extend) {   // handles the private-markets stand-in
    if (a._private) { const s = PACK.standins.private; return { start: mIdx(s.ext_start), r: s.r, x: s, standin: s.name }; }
    return returnsOf(a, extend);
  }

  // ------------------------------------------------------------ climate paths
  function climatePaths(sig, H) {
    const volF = new Float64Array(H), shift = new Float64Array(H);
    for (let m = 0; m < H; m++) {
      volF[m] = 1 + (sig.vol_ratio - 1) * Math.pow(0.5, m / 4);
      let s = 0; if (m < 12) s += sig.mom_tilt; if (m < 120) s += sig.val_tilt; if (m < 3) s += sig.sent_tilt;
      shift[m] = Math.log1p(s) / 12;
    }
    return { volF, shift };
  }

  // ------------------------------------------------------------ simulation
  function simulate(pf) {
    if (!(pf.settings || {}).climate) return sim(pf, false);
    // the run without climate is only a reference line: fewer scenarios are enough
    const res = sim(pf, true), base = sim({ ...pf, settings: { ...pf.settings, _maxSims: Math.min(+(pf.settings._maxSims || 1e9), 3000) } }, false);
    res.baseline = { summary: base.summary, p50: base.bands.p50 };
    return res;
  }

  // Expected return = history pulled toward the world stock market (~7%/yr). The pull is strong when the
  // history is short or very volatile (its average is unreliable) and weak for long, steady histories:
  // weight of the history = tau^2 / (tau^2 + vol^2 / years), tau = 5% (how far a long-run return can sit from the market).
  const PRIOR_LOG = Math.log1p(0.07), TAU = 0.05;
  function shrinkOf(r) {
    const lr = r.map(v => Math.log1p(v)), years = lr.length / 12;
    const hist = mean(lr) * 12, vol = std(lr) * Math.sqrt(12);
    const se2 = vol * vol / Math.max(years, 0.5), w = TAU * TAU / (TAU * TAU + se2);
    return { hist, target: PRIOR_LOG + w * (hist - PRIOR_LOG), w, years, vol };
  }
  function sim(pf, climateOn) {
    const st = pf.settings || {};
    const H = Math.max(1, parseInt(st.months || 36));
    const S = Math.min(+(st.sims || 10000), /Mobi|Android|iPhone/i.test(navigator.userAgent) ? 4000 : 10000, +(st._maxSims || 1e9));
    const block = +(st.block || 12), target = st.target ? +st.target : null;
    const extend = st.extend_history !== false;
    const rand = rng(st.seed || 42);
    let assets = (pf.assets || []).filter(a => a.enabled !== false);
    if (!assets.length) throw new Error("Add at least one holding");
    const auto = {}, origKind = {}, warnings = [], clim = {};
    assets = assets.map(a => { const [b, info] = prepare(a); origKind[a.id] = a.kind; if (info) auto[a.id] = info; return b; });

    // ---- price histories of the priced holdings
    const series = {}, stats = {};
    assets = assets.map(a => {
      if (!PRICED.has(a.kind)) return a;
      const s = seriesFor(a, extend);
      if (!s) { warnings.push(`${a.name}: not in the data pack and no stand-in: using a fixed ${((+a.annual_return || 0) * 100).toFixed(1)}% return.`); return { ...a, kind: "manual" }; }
      if (s.standin && !a._private) warnings.push(`${a.name}: not mapped yet, simulated with the ${s.standin}. Map it on the Products page to use its real history.`);
      series[a.id] = s;
      const base = s.x && s.x.stats ? { ...s.x.stats } : {};
      if (!s.own && s.x && s.x.proxies && s.x.proxies.length) Object.assign(base, extStats(s), { proxies: s.x.proxies });
      if (s.x && s.x.m) base.spark = s.x.m.p.slice(-120);
      stats[a.id] = base;
      if (s.r.length < 60) warnings.push(`${a.name}: only ${(s.r.length / 12).toFixed(1)} years of history, the forecast for it is unreliable.`);
      return a;
    });

    // ---- block bootstrap on the shared month grid (same months for all holdings)
    const ids = Object.keys(series);
    let idx = null, T = 0, gStart = 0, cover = null;
    if (ids.length) {
      gStart = Math.min(...ids.map(k => series[k].start));
      const gEnd = Math.max(...ids.map(k => series[k].start + series[k].r.length));
      T = gEnd - gStart;
      const b = Math.max(1, Math.min(block, T)), nb = Math.ceil(H / b);
      // how often each month of the grid gets drawn: blocks can't start in the last b-1 months,
      // so the edges are drawn less. Used to centre each holding exactly on its expected return.
      cover = new Float64Array(T);
      for (let g = 0; g < T; g++) cover[g] = Math.min(g, T - b) - Math.max(0, g - b + 1) + 1;
      idx = new Int32Array(H * S);                          // idx[t*S+s] = sampled month
      for (let s = 0; s < S; s++) for (let k = 0; k < nb; k++) {
        const st0 = Math.floor(rand() * (T - b + 1));
        for (let o = 0; o < b; o++) { const t = k * b + o; if (t < H) idx[t * S + s] = st0 + o; }
      }
    }

    const N = H + 1;
    const grossTot = new Float64Array(N * S), netTot = new Float64Array(N * S);
    const det = new Float64Array(N), invested = new Float64Array(N);
    const perAsset = [];
    const V = new Float64Array(N * S);
    const shrink = {};

    for (const a of assets) {
      const kind = a.kind;
      const v0 = +a.value || 0, c = +a.monthly || 0;
      const basis0 = a.cost_basis != null && a.cost_basis !== "" ? +a.cost_basis : v0;
      const hasTax = a.tax != null && a.tax !== "" && kind !== "cash";
      let rateTax = hasTax ? +a.tax : (origKind[a.id] === "crypto" ? TAX_CRYPTO : taxRate(a.gov_share));
      const override = a.annual_return == null || a.annual_return === "" ? null : +a.annual_return;
      let detM, monthlyTax = 0, sampler, step = null, detAt = null;

      if (PRICED.has(kind)) {
        const s = series[a.id], off = s.start - gStart, len = s.r.length;
        const lr = s.r.map(v => Math.log1p(v)), mu = mean(lr);
        // average monthly log return the bootstrap will actually draw (months outside its history = its own mean)
        let cw = 0, cs = 0;
        for (let g = 0; g < T; g++) { const m = g - off; cw += cover[g]; cs += cover[g] * (m >= 0 && m < len ? lr[m] : mu); }
        const muS = cw ? cs / cw : mu;
        let shiftOv = 0, shr = null;
        if (override != null && !a._private) shiftOv = Math.log1p(override) / 12 - muS;
        else { shr = shrinkOf(s.r); shiftOv = shr.target / 12 - muS; }
        let cp = null;
        if (climateOn && s.x && s.x.climate) { cp = climatePaths(s.x.climate, H); clim[a.id] = s.x.climate; }
        // growth factor of each month of its history, computed once (the hot loop is then a lookup)
        const lrS = new Float64Array(len), F = new Float64Array(len), ctr = muS + shiftOv;
        for (let m = 0; m < len; m++) { lrS[m] = lr[m] + shiftOv; F[m] = Math.exp(lrS[m]); }
        step = (t, o0, o1) => {
          if (!cp) {
            for (let s = 0; s < S; s++) {
              let m = idx[o0 + s] - off;
              if (m < 0 || m >= len) m = (rand() * len) | 0;   // month before/after its history: a random month of its own
              V[o1 + s] = V[o0 + s] * F[m] + c;
            }
          } else {
            const vf = cp.volF[t], sh = cp.shift[t];
            if (Math.abs(vf - 1) < 1e-4) {                     // volatility back to normal: only the shift is left
              const k = Math.exp(sh);
              for (let s = 0; s < S; s++) {
                let m = idx[o0 + s] - off;
                if (m < 0 || m >= len) m = (rand() * len) | 0;
                V[o1 + s] = V[o0 + s] * F[m] * k + c;
              }
              return;
            }
            for (let s = 0; s < S; s++) {
              let m = idx[o0 + s] - off;
              if (m < 0 || m >= len) m = (rand() * len) | 0;
              V[o1 + s] = V[o0 + s] * Math.exp(ctr + (lrS[m] - ctr) * vf + sh) + c;
            }
          }
        };
        const stt = stats[a.id] || {};
        const detAnnual = override != null && !a._private ? override : Math.expm1(shr.target);
        shrink[a.id] = shr ? { hist: Math.expm1(shr.hist), expected: Math.expm1(shr.target), weight: shr.w, years: shr.years, vol: shr.vol, prior: Math.expm1(PRIOR_LOG) } : null;
        detM = Math.pow(1 + detAnnual, 1 / 12) - 1;
      } else if (kind === "cash") {
        const ann = +(override || 0);
        const mt = a.tax != null && a.tax !== "" ? +a.tax : TAX_EQUITY;
        detM = ann / 12 * (1 - mt); monthlyTax = mt; rateTax = 0;
        sampler = () => detM;
      } else {
        const ann = +(override || 0), vol = +(a.volatility || 0);
        detM = Math.pow(1 + ann, 1 / 12) - 1;
        if (vol > 0) { const mu = Math.log1p(ann) / 12 - vol * vol / 24, sd = vol / Math.sqrt(12); sampler = () => Math.expm1(mu + sd * gauss(rand)); }
        else sampler = () => detM;
        // bonds that mature within the horizon: repaid at maturity, then the money sits in cash
        const bi = origKind[a.id] === "bond" ? auto[a.id] : null;
        if (bi && bi.maturity && bi.price) {
          const mm = Math.max(0, Math.round((new Date(bi.maturity) - today()) / (30.4375 * 864e5)));
          const distressed = bi.method === "distressed";
          // priced like a default: repaid in full with the chance the price implies, otherwise (almost) nothing
          const pRepay = distressed ? Math.min(1, bi.price / 100) : 1, par = 100 / bi.price;
          if (mm < H || distressed) {
            const cashM = (PACK.globals.ecb_rate ?? 0.02) / 12 * (1 - TAX_EQUITY), pre = sampler;
            step = (t, o0, o1) => {
              if (t < mm) {
                if (distressed) for (let s = 0; s < S; s++) V[o1 + s] = V[o0 + s] + c;
                else for (let s = 0; s < S; s++) V[o1 + s] = V[o0 + s] * (1 + pre(t, s)) + c;
              } else if (t === mm && distressed) {
                for (let s = 0; s < S; s++) V[o1 + s] = (rand() < pRepay ? V[o0 + s] * par : 0) + c;
              } else for (let s = 0; s < S; s++) V[o1 + s] = V[o0 + s] * (1 + cashM) + c;
            };
            detAt = t => (t < mm ? (distressed ? 0 : detM) : t === mm && distressed ? pRepay * par - 1 : cashM);
            bi.matures_in_months = mm;
            if (mm < H) bi.note += ` Matures in ${bi.maturity.slice(0, 7)}: ${distressed ? `repaid in full with a ${(pRepay * 100).toFixed(0)}% chance (what its price implies), otherwise nothing; ` : "repaid at par, then "}the money stays in cash at the ECB rate.`;
          }
        }
      }
      for (let s = 0; s < S; s++) V[s] = v0;
      for (let t = 0; t < H; t++) {
        const o0 = t * S, o1 = (t + 1) * S;
        if (step) step(t, o0, o1);
        else for (let s = 0; s < S; s++) V[o1 + s] = V[o0 + s] * (1 + sampler(t, s)) + c;
      }
      let d = v0;
      for (let t = 0; t <= H; t++) {
        const basis = basis0 + c * t;
        if (t > 0) d = d * (1 + (detAt ? detAt(t - 1) : detM)) + c;
        det[t] += d - Math.max(d - basis, 0) * rateTax;
        invested[t] += v0 + c * t;
        const o = t * S;
        for (let s = 0; s < S; s++) { const v = V[o + s]; grossTot[o + s] += v; netTot[o + s] += v - Math.max(v - basis, 0) * rateTax; }
      }
      const fin = V.subarray(H * S, N * S), basisH = basis0 + c * H;
      const net = Float64Array.from(fin, v => v - Math.max(v - basisH, 0) * rateTax).sort();
      const gross = Float64Array.from(fin).sort();
      perAsset.push({ id: a.id, name: a.name, kind: origKind[a.id] || kind, symbol: a.symbol || (series[a.id]?.x?.symbol) || null,
        auto: auto[a.id] || null, shrink: shrink[a.id] || null, annual_return: a.annual_return, tax_rate: kind === "cash" ? monthlyTax : rateTax,
        invested: v0 + c * H, gross_p50: pctSorted(gross, 50), net_p10: pctSorted(net, 10), net_p50: pctSorted(net, 50),
        net_p90: pctSorted(net, 90), tax_p50: pctSorted(gross, 50) - pctSorted(net, 50),
        stats: PRICED.has(kind) ? stats[a.id] || null : null });
    }

    // ---- inflation (today's money)
    let infl = 0, defl = null, inflNow = null, inflDate = null;
    if (st.inflation_auto !== false) {
      inflNow = PACK.globals.inflation ?? ECB_TARGET; inflDate = PACK.globals.inflation_date;
      defl = new Float64Array(N); defl[0] = 1;
      for (let t = 1; t <= H; t++) defl[t] = defl[t - 1] * Math.pow(1 + (t - 1 < 12 ? inflNow : ECB_TARGET), 1 / 12);
      infl = Math.pow(defl[H], 12 / H) - 1;
    } else if (+st.inflation) {
      infl = +st.inflation; defl = Float64Array.from({ length: N }, (_, t) => Math.pow(1 + infl, t / 12));
    }
    const lastNet = Float64Array.from(netTot.subarray(H * S)).sort();
    const nominalP50 = pctSorted(lastNet, 50);
    const nominal = { p10: pctSorted(lastNet, 10), p50: nominalP50, p90: pctSorted(lastNet, 90) };
    const pGain = new Array(N);
    for (let t = 0; t <= H; t++) { let k = 0; const o = t * S, inv = invested[t]; for (let s2 = 0; s2 < S; s2++) if (netTot[o + s2] > inv + 0.005) k++; pGain[t] = k / S; }
    if (defl) for (let t = 0; t <= H; t++) { const o = t * S; for (let s = 0; s < S; s++) { netTot[o + s] /= defl[t]; grossTot[o + s] /= defl[t]; } det[t] /= defl[t]; }

    const bands = {}; PCTS.forEach(p => { bands["p" + p] = new Array(N); });
    for (let t = 0; t <= H; t++) {
      const col = Float64Array.from(netTot.subarray(t * S, (t + 1) * S)).sort();
      PCTS.forEach(p => { bands["p" + p][t] = +pctSorted(col, p).toFixed(2); });
    }
    const finNet = Float64Array.from(netTot.subarray(H * S)).sort(), finGross = Float64Array.from(grossTot.subarray(H * S)).sort();
    const totInv = invested[H];
    let below = 0, reach = 0, sum = 0;
    for (const v of finNet) { if (v < totInv) below++; if (target && v >= target) reach++; sum += v; }
    const d0 = today(); const startIdx = d0.getFullYear() * 12 + d0.getMonth();
    const summary = {
      invested: totInv, start_value: netTot[0] ? Array.from(netTot.subarray(0, 1))[0] : 0,
      net: Object.fromEntries(PCTS.map(p => ["p" + p, pctSorted(finNet, p)])),
      gross_p50: pctSorted(finGross, 50), tax_p50: pctSorted(finGross, 50) - pctSorted(finNet, 50),
      mean_net: sum / S, det_net: det[H], prob_loss: below / S, prob_target: target ? reach / S : null, target,
      months: H, sims: S, inflation: infl, inflation_now: inflNow, inflation_date: inflDate, real_terms: !!defl,
      history_months: T,
    };
    summary.start_value = assets.reduce((t, a) => t + (+a.value || 0), 0);
    const v0 = assets.reduce((t, a) => t + (+a.value || 0), 0), cTot = assets.reduce((t, a) => t + (+a.monthly || 0), 0);
    const irrNom = irr(v0, cTot, H, nominalP50);
    summary.irr_nominal_p50 = irrNom;
    summary.net_nominal = nominal;
    const toReal = r => (r != null && defl ? (1 + r) / (1 + infl) - 1 : r);
    summary.ret = { p10: toReal(irr(v0, cTot, H, nominal.p10)), p50: toReal(irrNom), p90: toReal(irr(v0, cTot, H, nominal.p90)) };
    summary.irr_p50 = irrNom != null && defl ? (1 + irrNom) / (1 + infl) - 1 : irrNom;
    return {
      dates: Array.from({ length: N }, (_, i) => mStr(startIdx + i)), bands,
      invested: Array.from(invested, v => +v.toFixed(2)), deterministic: Array.from(det, v => +v.toFixed(2)), p_gain: pGain,
      summary, assets: perAsset, warnings,
      symbols: Object.fromEntries(perAsset.filter(x => PRICED.has(x.kind) && x.symbol).map(x => [x.id, x.symbol])),
      auto, climate: climateOn ? perAsset.filter(x => clim[x.id]).map(x => ({ id: x.id, name: x.name, symbol: x.symbol, ...clim[x.id] })) : null,
    };
  }

  function irr(v0, c, H, fin) {
    if (v0 <= 0 && c <= 0) return null;
    if (!(fin > 0)) return fin === 0 ? -1 : null;          // everything lost
    const fv = m => Math.abs(m) < 1e-12 ? v0 + c * H : v0 * Math.pow(1 + m, H) + c * (Math.pow(1 + m, H) - 1) / m;
    let lo = -0.5, hi = 0.5, mid = 0;
    for (let i = 0; i < 200; i++) { mid = (lo + hi) / 2; if (fv(mid) < fin) lo = mid; else hi = mid; }
    return Math.pow(1 + mid, 12) - 1;
  }

  // ------------------------------------------------------------ goal planner
  /* Smallest total monthly amount that reaches `target` by the end of the horizon with chance `prob`.
     Extra money is split like the current monthly plan (or like the holdings, if there is no plan yet). */
  function planGoal(pf, target, prob, opts = {}) {
    const st = { ...(pf.settings || {}), target, _maxSims: 1500 };
    let assets = (pf.assets || []).filter(a => a.enabled !== false);
    if (!assets.length) throw new Error("Add your holdings first (Portfolio page)");
    const already = assets.reduce((t, a) => t + (+a.value || 0), 0);
    const curM = assets.reduce((t, a) => t + (+a.monthly || 0), 0);
    let w, by = "plan";
    if (curM > 0) w = assets.map(a => (+a.monthly || 0) / curM);
    else {
      by = "holdings";
      const inv = assets.filter(a => a.kind !== "cash"), tv = inv.reduce((t, a) => t + (+a.value || 0), 0);
      w = assets.map(a => a.kind === "cash" ? 0 : tv > 0 ? (+a.value || 0) / tv : 1 / inv.length);
    }
    // "start from zero": the money already invested is left out
    if (opts.fromZero) assets = assets.map(a => ({ ...a, value: 0, cost_basis: null }));
    const extra = { already, from_zero: !!opts.fromZero };
    // "I can put X a month": what it gets you, and when you reach the goal
    if (opts.budget != null) {
      const M = Math.max(0, +opts.budget), H0 = Math.max(1, parseInt(st.months || 36)), Hl = Math.max(H0, 600);
      const r = sim({ settings: { ...st, months: Hl }, assets: assets.map((a, i) => ({ ...a, monthly: M * w[i] })) }, !!st.climate);
      const key = "p" + Math.round((1 - prob) * 100), band = r.bands[key] || r.bands.p25;
      let when = null; for (let t = 0; t < band.length; t++) if (band[t] >= target) { when = t; break; }
      return { mode: "budget", target, prob, monthly: M, months: H0, at_horizon: band[H0], invested_at_horizon: r.invested[H0],
        median_at_horizon: r.bands.p50[H0], reach_months: when, current_monthly: curM, split_by: by,
        real: st.inflation_auto !== false, split: assets.map((a, i) => ({ id: a.id, name: a.name, monthly: M * w[i] })), ...extra };
    }
    const runs = {};
    const chance = M => {
      const k = Math.round(M * 100) / 100;
      if (runs[k] == null) runs[k] = sim({ settings: st, assets: assets.map((a, i) => ({ ...a, monthly: k * w[i] })) }, !!st.climate);
      return runs[k].summary.prob_target;
    };
    const H = Math.max(1, parseInt(st.months || 36));
    const probNow = sim({ settings: st, assets }, !!st.climate).summary.prob_target;
    const base = { ...extra, mode: "need", target, prob, months: H, current_monthly: curM, prob_now: probNow, split_by: by,
      real: st.inflation_auto !== false };
    const split = M => assets.map((a, i) => ({ id: a.id, name: a.name, monthly: M * w[i] }));
    if (chance(0) >= prob) return { ...base, monthly: 0, split: split(0) };
    let lo = 0, hi = Math.max(50, curM || target / H);
    while (chance(hi) < prob) { lo = hi; hi *= 2; if (hi > 1e6) return { ...base, impossible: true, monthly: hi, split: [] }; }
    for (let i = 0; i < 14 && hi - lo > Math.max(1, hi * 0.005); i++) { const mid = (lo + hi) / 2; if (chance(mid) >= prob) hi = mid; else lo = mid; }
    return { ...base, monthly: hi, split: split(hi) };
  }

  // ------------------------------------------------------------ per-holding forecasts
  function sourceOf(a, r) {
    const x = r.assets[0] || {}, auto = x.auto;
    if (auto) return { listed_pe: "Listed private equity (no public price for private funds)", ytm: "Yield to maturity of the bond",
      distressed: "Bond priced like a default", ecb: "ECB deposit rate", fallback: "Prudent assumption (data missing)" }[auto.method] || "Automatic";
    if (!PRICED.has(x.kind)) return "Return set by you";
    if ((r.warnings || []).some(w => /stand-in/.test(w))) return "Index stand-in (not mapped yet)";
    const st = x.stats || {};
    if (st.proxies && st.proxies.length && st.ext_start) return `Real history since ${String(st.start || "").slice(0, 4)}, index since ${String(st.ext_start).slice(0, 4)}`;
    return `Real history since ${String(st.start || "").slice(0, 4)}`;
  }
  function holdingsForecast(pf) {
    const st = { ...(pf.settings || {}), _maxSims: 3000 };
    const H = Math.max(1, parseInt(st.months || 36));
    const rows = [];
    for (const a of (pf.assets || []).filter(x => x.enabled !== false)) {
      // nothing in it yet: still show its return and risk, worked out on a notional 1,000
      const empty = !(+a.value > 0) && !(+a.monthly > 0);
      let r;
      try { r = simulate({ settings: st, assets: [empty ? { ...a, value: 1000, cost_basis: null } : a] }); } catch (e) { continue; }
      const s = r.summary, x = r.assets[0] || {}, stt = x.stats || {};
      const vol = PRICED.has(x.kind) ? (stt.vol_ext ?? stt.vol ?? null) : (r.auto[a.id]?.volatility ?? (+a.volatility || 0));
      rows.push({ id: a.id, name: a.name, kind: a.kind, value: +a.value || 0, monthly: +a.monthly || 0, invested: s.invested,
        net: s.net, ret: s.ret, prob_loss: s.prob_loss, vol, max_dd: PRICED.has(x.kind) ? (stt.dd_ext ?? stt.max_drawdown ?? null) : null,
        source: sourceOf(a, r), note: x.auto?.note || null, real: s.real_terms, months: H, empty });
      if (empty) Object.assign(rows[rows.length - 1], { value: 0, invested: 0 });
    }
    return { months: H, real: rows.length ? rows[0].real : false, rows };
  }
  function holdingForecast(a, pf, monthly) {
    const base = { ...(pf.settings || {}), _maxSims: 5000 };
    const H = Math.max(1, parseInt(base.months || 36));
    const asset = { ...a, monthly: monthly != null ? monthly : a.monthly };
    const r = simulate({ settings: base, assets: [asset] });
    const long = H >= 120 ? r : simulate({ settings: { ...base, months: 120, climate: false }, assets: [asset] });
    const s = r.summary, x = r.assets[0] || {}, stt = x.stats || {};
    const clim = (r.climate || [])[0] || null;
    const p = long.p_gain;
    // past value of the position (real prices), to join the forecast fan
    let past = null;
    const ins = PRICED.has(a.kind) ? inst(a) : null;
    if (ins && ins.m && ins.m.p.length > 1 && (+a.value || 0) > 0) {
      const yrs = Math.min(Math.max(1, Math.round(H / 12)), 10), last = ins.m.p[ins.m.p.length - 1];
      const m0 = mIdx(ins.m.start), n = ins.m.p.length, k = Math.min(n, yrs * 12 + 1);
      past = { dates: [], values: [] };
      for (let i = n - k; i < n; i++) { past.dates.push(mStr(m0 + i)); past.values.push(+((+a.value) * ins.m.p[i] / last).toFixed(2)); }
    }
    return {
      months: H, dates: r.dates, bands: r.bands, invested: r.invested, summary: s, real: s.real_terms,
      p_gain: [1, 3, 5, 10].map(y => ({ years: y, p: p[Math.min(y * 12, p.length - 1)] })),
      past, source: sourceOf(asset, r), auto: x.auto, shrink: x.shrink, tax_rate: x.tax_rate, kind: x.kind,
      history: { cagr: stt.cagr_ext ?? stt.cagr_full ?? null, own: stt.cagr_full ?? null, ext: stt.cagr_ext != null, start: stt.start, ext_start: stt.ext_start,
        vol: stt.vol_ext ?? stt.vol ?? null },
      climate_tilt: clim ? clim.tilt_12m : null, monthly: +asset.monthly || 0,
    };
  }

  // ------------------------------------------------------------ past performance (real prices only)
  function weeklyOf(x) {
    const d0 = new Date(x.w.start + "T00:00:00");
    return x.w.p.map((p, i) => ({ d: new Date(d0.getTime() + i * 7 * 864e5), p }));
  }
  function pastValue(pf) {
    const assets = (pf.assets || []).filter(a => a.enabled !== false && (+a.value || 0) > 0);
    const series = [], notPriced = [];
    for (const a of assets) {
      const v = +a.value;
      if (!PRICED.has(a.kind)) {
        notPriced.push({ name: a.name, value: v, reason: { cash: "cash", bond: "bond: no price history", private: "private fund: no public price", manual: "fixed return: no price history" }[a.kind] || "no price history" });
        continue;
      }
      const x = inst(a);
      if (!x || !x.w || !x.w.p.length) { notPriced.push({ name: a.name, value: v, reason: "not in the data pack" }); continue; }
      series.push({ name: a.name, value: v, w: weeklyOf(x) });
    }
    const out = { periods: {}, not_priced: notPriced, not_priced_value: +notPriced.reduce((t, x) => t + x.value, 0).toFixed(2) };
    const now = today();
    for (const y of [1, 3, 5, 10]) {
      const start = new Date(now); start.setFullYear(now.getFullYear() - y);
      const inc = [], late = [];
      for (const x of series) (x.w[0].d <= new Date(start.getTime() + 7 * 864e5) ? inc : late).push(x);
      if (!inc.length) { out.periods[y] = { empty: true }; continue; }
      const dates = [];
      for (let d = new Date(start); d <= now; d = new Date(d.getTime() + 7 * 864e5)) dates.push(d);
      const total = new Array(dates.length).fill(0), rows = [];
      for (const x of inc) {
        const last = x.w[x.w.length - 1].p;
        let j = 0;
        const path = dates.map(d => { while (j + 1 < x.w.length && x.w[j + 1].d <= d) j++; return x.value * x.w[j].p / last; });
        path.forEach((v, i) => { total[i] += v; });
        rows.push({ name: x.name, value: +x.value.toFixed(2), then: +path[0].toFixed(2), ret: x.value / path[0] - 1 });
      }
      const nowV = inc.reduce((t, x) => t + x.value, 0), thenV = total[0];
      out.periods[y] = { dates: dates.map(d => d.toISOString().slice(0, 10)), values: total.map(v => +v.toFixed(2)),
        then: +thenV.toFixed(2), now: +nowV.toFixed(2), ret: nowV / thenV - 1, ann: Math.pow(nowV / thenV, 1 / y) - 1,
        included: rows.sort((p, q) => q.value - p.value),
        late: late.map(x => ({ name: x.name, value: x.value, since: x.w[0].d.toISOString().slice(0, 7) })) };
    }
    return out;
  }

  // ------------------------------------------------------------ risk analytics
  function metrics(r, rf, bench) {
    if (!r || r.r.length < 12) return null;
    const a = r.r, n = a.length, yrs = n / 12;
    let g = 1, peak = 1, dd = 0, cur = 0, longest = 0;
    for (const v of a) { g *= 1 + v; peak = Math.max(peak, g); const x = g / peak - 1; dd = Math.min(dd, x);
      cur = x < -1e-9 ? cur + 1 : 0; longest = Math.max(longest, cur); }
    const cagr = Math.pow(g, 1 / yrs) - 1, vol = std(a) * Math.sqrt(12), rfm = Math.pow(1 + rf, 1 / 12) - 1;
    const down = a.filter(v => v < rfm).map(v => v - rfm);
    const dvol = down.length ? Math.sqrt(down.reduce((s, x) => s + x * x, 0) / n) * Math.sqrt(12) : null;
    const lr = a.map(v => Math.log1p(Math.max(v, -0.99)));
    const roll12 = []; for (let i = 11; i < n; i++) { let s = 0; for (let k = i - 11; k <= i; k++) s += lr[k]; roll12.push(Math.expm1(s)); }
    const sorted = Float64Array.from(a).sort(), q05 = pctSorted(sorted, 5);
    const out = { start: mStr(r.start), years: +yrs.toFixed(1), cagr, vol, sharpe: vol ? (cagr - rf) / vol : null,
      sortino: dvol ? (cagr - rf) / dvol : null, max_dd: dd, max_underwater_m: longest, var95: q05,
      cvar95: mean(a.filter(v => v <= q05)), best_12m: roll12.length ? Math.max(...roll12) : null,
      worst_12m: roll12.length ? Math.min(...roll12) : null, pos_months: a.filter(v => v > 0).length / n, rolling: rolling(lr) };
    if (bench) {
      const xs = [], bs = [];
      for (let i = 0; i < n; i++) { const bi = r.start + i - bench.start; if (bi >= 0 && bi < bench.r.length) { xs.push(a[i]); bs.push(bench.r[bi]); } }
      if (xs.length >= 24) { const mx = mean(xs), mb = mean(bs); let cov = 0, vb = 0, vx = 0;
        for (let i = 0; i < xs.length; i++) { cov += (xs[i] - mx) * (bs[i] - mb); vb += (bs[i] - mb) ** 2; vx += (xs[i] - mx) ** 2; }
        out.beta = cov / vb; out.corr_world = cov / Math.sqrt(vb * vx); }
    }
    return out;
  }
  function rolling(lr) {
    return [1, 3, 5, 10, 15, 20].map(y => {
      const n = y * 12; if (lr.length < n + 12) return { years: y, n: 0 };
      const sums = []; let s = 0; for (let i = 0; i < lr.length; i++) { s += lr[i]; if (i >= n) s -= lr[i - n]; if (i >= n - 1) sums.push(s); }
      const ann = sums.map(x => Math.expm1(x / y)).sort((p, q) => p - q);
      return { years: y, n: sums.length, p_loss: sums.filter(x => x < 0).length / sums.length, median: pctSorted(ann, 50), worst: ann[0], best: ann[ann.length - 1] };
    });
  }
  function analyze(pf) {
    const st = pf.settings || {}, extend = st.extend_history !== false, H = parseInt(st.months || 36);
    const assets = (pf.assets || []).filter(a => a.enabled !== false).map(a => prepare(a)[0]);
    const cash = assets.find(a => a.kind === "cash");
    const rf = cash ? (+cash.annual_return || 0.02) : 0.02;
    const benchInst = PACK.instruments["IE00B4L5Y983"];
    const bench = benchInst ? { start: mIdx(extend ? benchInst.ext_start : benchInst.own_start), r: extend ? benchInst.r : benchInst.r.slice(mIdx(benchInst.own_start) - mIdx(benchInst.ext_start)) } : null;
    const rets = {}, rows = [];
    for (const a of assets) {
      if (!PRICED.has(a.kind)) continue;
      const s = seriesFor(a, extend); if (!s) continue;
      rets[a.id] = { start: s.start, r: s.r };
      const m = metrics(rets[a.id], rf, bench);
      if (m) rows.push({ id: a.id, name: a.name, symbol: a.symbol, ...m });
    }
    const money = Object.fromEntries(assets.map(a => [a.id, (+a.value || 0) + (+a.monthly || 0) * H]));
    const tot = Object.values(money).reduce((x, y) => x + y, 0) || 1;
    const w = Object.fromEntries(Object.entries(money).map(([k, v]) => [k, v / tot]));
    let port = null;
    const ids = Object.keys(rets);
    if (ids.length) {
      const s0 = Math.max(...ids.map(k => rets[k].start)), e0 = Math.min(...ids.map(k => rets[k].start + rets[k].r.length));
      if (e0 - s0 >= 24) {
        const pr = [];
        for (let t = s0; t < e0; t++) {
          let v = 0;
          for (const a of assets) {
            const r = rets[a.id];
            if (r) v += w[a.id] * r.r[t - r.start];
            else if (a.kind === "cash") v += w[a.id] * (+a.annual_return || 0) / 12 * (1 - (a.tax != null ? +a.tax : 0.26));
            else v += w[a.id] * (Math.pow(1 + (+a.annual_return || 0), 1 / 12) - 1);
          }
          pr.push(v);
        }
        port = metrics({ start: s0, r: pr }, rf, bench);
      }
    }
    let eq = 0, gov = 0, liq = 0, ter = 0, sri = 0;
    for (const a of assets) {
      const ww = w[a.id];
      if (a.kind === "cash") liq += ww; else { const g = +a.gov_share || 0; gov += ww * g; eq += ww * (1 - g); }
      ter += ww * (+a.ter || 0);
      sri += ww * (+a.sri || { cash: 1, bond: 3, crypto: 7, stock: 6, private: 6 }[a.kind] || 4);
    }
    let corr = null;
    if (ids.length >= 2) {
      const matrix = ids.map(i => ids.map(j => {
        const a = rets[i], b = rets[j], s0 = Math.max(a.start, b.start), e0 = Math.min(a.start + a.r.length, b.start + b.r.length);
        if (e0 - s0 < 24) return null;
        const xs = [], ys = []; for (let t = s0; t < e0; t++) { xs.push(a.r[t - a.start]); ys.push(b.r[t - b.start]); }
        const mx = mean(xs), my = mean(ys); let c = 0, vx = 0, vy = 0;
        for (let k = 0; k < xs.length; k++) { c += (xs[k] - mx) * (ys[k] - my); vx += (xs[k] - mx) ** 2; vy += (ys[k] - my) ** 2; }
        return +(c / Math.sqrt(vx * vy)).toFixed(2);
      }));
      corr = { ids, names: ids.map(i => assets.find(a => a.id === i).name), matrix };
    }
    return { rf, horizon_months: H, extended: extend, instruments: rows, portfolio: port,
      weights: assets.map(a => ({ id: a.id, name: a.name, kind: a.kind, weight: w[a.id], money: money[a.id] })),
      composition: { equity: eq, gov_bonds: gov, cash: liq, ter, sri }, correlation: corr };
  }

  // ------------------------------------------------------------ exposure (look-through)
  const STOCK_SECTOR = { "Technology": "Technology", "Financial Services": "Financials", "Healthcare": "Healthcare",
    "Consumer Cyclical": "Consumer Cyclical", "Consumer Defensive": "Consumer Defensive", "Industrials": "Industrials",
    "Communication Services": "Communication", "Energy": "Energy", "Basic Materials": "Materials", "Utilities": "Utilities", "Real Estate": "Real Estate" };
  const EUROPE = new Set(["Italy", "France", "Germany", "Netherlands", "Switzerland", "Spain", "United Kingdom", "Ireland", "Belgium",
    "Sweden", "Denmark", "Finland", "Norway", "Austria", "Portugal", "Luxembourg", "Latvia"]);
  const COUNTRY_REGION = { "United States": "North America", "Canada": "North America", "Japan": "Japan", "Australia": "Pacific",
    "New Zealand": "Pacific", "Hong Kong": "Pacific", "Singapore": "Pacific", "China": "Emerging markets", "India": "Emerging markets",
    "Taiwan": "Emerging markets", "Brazil": "Emerging markets", "South Korea": "Emerging markets" };
  const ETF_REGIONS = [
    [["all-world", "all world", "acwi", "all country"], { "North America": .64, "Europe": .13, "Japan": .05, "Pacific": .04, "Emerging markets": .11, "Other": .03 }],
    [["small cap"], { "North America": .62, "Europe": .17, "Japan": .11, "Pacific": .07, "Other": .03 }],
    [["world"], { "North America": .74, "Europe": .15, "Japan": .05, "Pacific": .04, "Other": .02 }],
    [["s&p", "nasdaq", "usa", " us ", "cape us", "north america", "russell"], { "North America": 1 }],
    [["emerging", " em ", "em imi", "china", "india"], { "Emerging markets": 1 }],
    [["japan"], { "Japan": 1 }], [["pacific", "pac ex"], { "Pacific": 1 }],
    [["europe", "stoxx", "euro", "ftse mib", "italy", "switzerland", "dax", "€"], { "Europe": 1 }],
  ];
  const regionOfCountry = c => EUROPE.has(c) ? "Europe" : (COUNTRY_REGION[c] || "Other");
  function etfRegions(name) { const n = ` ${(name || "").toLowerCase()} `; for (const [k, w] of ETF_REGIONS) if (k.some(x => n.includes(x))) return w; return { Other: 1 }; }
  function themes(a, p) {
    const n = (a.name || "").toLowerCase(), ind = (p.industry || "").toLowerCase(), t = [];
    if (n.includes("gold") || ind.includes("gold")) t.push("Gold");
    if (a.kind === "crypto") t.push("Crypto");
    if (ind.includes("aerospace") || ind.includes("defense") || n.includes("defence")) t.push("Defense");
    if (ind.includes("semiconductor") || n.includes("semiconductor")) t.push("Semiconductors");
    if (/\d\s*x\b/.test(n) && (n.includes("leverag") || n.includes("daily"))) t.push("Leveraged");
    if (n.includes("oil") || ind.includes("oil & gas") || n.includes("energy")) t.push("Oil & energy");
    if (n.includes("clean energy") || ind.includes("solar")) t.push("Clean energy");
    if (a.kind === "private") t.push("Private equity");
    return t;
  }
  function exposure(pf) {
    const assets = (pf.assets || []).filter(a => a.enabled !== false);
    const total = assets.reduce((t, a) => t + (+a.value || 0), 0) || 1;
    const C = {}, S = {}, R = {}, TH = {}, L = {}, rows = [];
    const add = (d, k, v) => { if (v) d[k] = (d[k] || 0) + v; };
    for (const a of assets) {
      const v = +a.value || 0, kind = a.kind, x = PRICED.has(kind) ? inst(a) : null, p = (x && x.profile) || {};
      const n = (a.name || "").toLowerCase();
      if (kind === "cash") add(C, "Cash", v);
      else if (kind === "bond") add(C, "Bonds", v);
      else if (kind === "crypto") add(C, "Crypto", v);
      else if (kind === "private") add(C, "Private markets", v);
      else if (kind === "stock") { add(C, "Stocks", v); add(S, STOCK_SECTOR[p.sector] || p.sector || "Other", v); add(R, regionOfCountry(p.country), v); add(L, a.name, v); }
      else if (kind === "etf") {
        if (n.includes("gold") && !(p.sectors && Object.keys(p.sectors).length)) add(C, "Commodities", v);
        else {
          let st = p.stock, bd = p.bond, ca = p.cash;
          if (st == null && bd == null) { const g = +a.gov_share || 0; st = 1 - g; bd = g; ca = 0; }
          const other = Math.max(0, 1 - (st || 0) - (bd || 0) - (ca || 0));
          add(C, "ETF equity", v * (st || 0)); add(C, "Bonds", v * (bd || 0)); add(C, "Cash", v * (ca || 0)); add(C, "Other", v * other);
          const eqv = v * (st || 0), secs = p.sectors || {}, ss = Object.values(secs).reduce((x, y) => x + y, 0);
          if (ss) for (const [k, w] of Object.entries(secs)) add(S, k, eqv * w / ss); else if (eqv) add(S, "Unclassified", eqv);
          for (const [k, w] of Object.entries(etfRegions(a.name))) add(R, k, eqv * w);
          for (const h of p.holdings || []) if (h.weight) add(L, h.name || h.symbol, v * h.weight);
        }
      } else add(C, a.asset_class || ((+a.gov_share || 0) >= 0.5 ? "Bonds" : "Other"), v);
      for (const t of themes(a, p)) add(TH, t, v);
      rows.push({ id: a.id, name: a.name, kind, value: v, weight: v / total, sector: p.sector, industry: p.industry, country: p.country });
    }
    const packIt = (d, den = total) => Object.entries(d).filter(([, x]) => x > 0.005).map(([name, x]) => ({ name, value: +x.toFixed(2), weight: x / den })).sort((p, q) => q.value - p.value);
    const eqT = Object.values(S).reduce((x, y) => x + y, 0) || 1, rT = Object.values(R).reduce((x, y) => x + y, 0) || 1;
    return { total, classes: packIt(C), sectors: packIt(S, eqT), regions: packIt(R, rT), themes: packIt(TH), lookthrough: packIt(L).slice(0, 15),
      positions: rows.sort((p, q) => q.value - p.value), equity_total: eqT };
  }

  // ------------------------------------------------------------ one holding
  function holding(a, pf) {
    const out = { asset: a };
    if (!PRICED.has(a.kind)) return out;
    const x = inst(a);
    if (!x) { out.error = "This product is not mapped yet, so there is no price chart. Map it on the Products page."; return out; }
    const extend = (pf.settings || {}).extend_history !== false;
    const s = returnsOf(a, extend), own = returnsOf({ ...a, proxy: "no" }, false);
    const m0 = mIdx(x.m.start), wStart = new Date(x.w.start + "T00:00:00");
    const dates = [], values = [];
    x.m.p.forEach((p, i) => { const ym = mStr(m0 + i); if (new Date(ym + "-28") < wStart) { dates.push(ym + "-28"); values.push(p); } });
    weeklyOf(x).forEach(e => { dates.push(e.d.toISOString().slice(0, 10)); values.push(e.p); });
    Object.assign(out, { symbol: x.symbol, profile: x.profile || {}, stats: { ...x.stats, last_price: x.last, last_date: x.last_date },
      proxies: extend ? x.proxies : [], prices: { dates, values }, metrics: metrics(s, 0.02, null), metrics_own: metrics(own, 0.02, null), climate: x.climate });
    return out;
  }

  // ------------------------------------------------------------ bring values up to the latest prices
  // Values were typed on a date: the profile's values_as_of (else the statement price_date).
  // ETFs, stocks and crypto move with their price since then (units × last price when units are known);
  // cash, bonds, private markets and fixed return keep their value.
  // opts.pac: also add the monthly payments due since then, on opts.day of each month (after the date, up to
  // the price date). Payments into ETFs/stocks/crypto buy at that day's price and then follow it.
  function payDates(from, to, day) {
    const out = []; let y = +from.slice(0, 4), m = +from.slice(5, 7);
    while (true) {
      const dim = new Date(y, m, 0).getDate(), d = `${y}-${String(m).padStart(2, "0")}-${String(Math.min(day, dim)).padStart(2, "0")}`;
      if (d > to) break;
      if (d > from) out.push(d);
      if (++m > 12) { m = 1; y++; }
    }
    return out;
  }
  function priceAt(x, date) {
    if (date >= x.last_date) return x.last;
    let p = null; const t = new Date(date + "T23:59:59");
    if (x.w && x.w.p.length) for (const e of weeklyOf(x)) { if (e.d <= t) p = e.p; else break; }
    return p;
  }
  function rollForward(pf, opts = {}) {
    const asOf = (pf.settings || {}).values_as_of || null, pac = !!opts.pac, day = Math.min(31, Math.max(1, +opts.day || 1));
    const rows = [], skipped = [];
    let latest = null;
    const on = (pf.assets || []).filter(a => a.enabled !== false);
    for (const a of on) { if (!PRICED.has(a.kind)) continue; const x = inst(a); if (x && x.last_date && (!latest || x.last_date > latest)) latest = x.last_date; }
    for (const a of on) {
      const v = +a.value || 0, mo = pac ? Math.max(0, +a.monthly || 0) : 0;
      const from = asOf || a.price_date;
      if (!PRICED.has(a.kind)) {
        if (!mo || !from || !latest) continue;
        const n = payDates(from, latest, day).length; if (!n) continue;
        rows.push({ id: a.id, name: a.name, kind: a.kind, from, to: latest, old: v, moved: v, pac_n: n, pac_in: mo * n,
          new: +(v + mo * n).toFixed(2), change: v ? mo * n / v : null, by: "none" });
        continue;
      }
      const x = inst(a);
      if (!x || !x.last_date) { if (v || mo) skipped.push({ id: a.id, name: a.name, reason: "no price data" }); continue; }
      if (!from || from >= x.last_date || (!v && !mo)) continue;
      // units are trusted only while units × statement price still matches the value (else the value was retyped)
      const byUnits = +a.units > 0 && +a.unit_price > 0 && Math.abs(a.units * a.unit_price - v) <= Math.max(1, v * 0.01);
      const p0 = byUnits && a.price_date === from ? +a.unit_price : priceAt(x, from);
      if (v && (!p0 || !(x.last > 0))) { skipped.push({ id: a.id, name: a.name, reason: "no price on " + from }); continue; }
      const moved = !v ? 0 : byUnits ? +a.units * x.last : v * x.last / p0;
      let pacVal = 0, pacUnits = 0, n = 0;
      for (const d of mo ? payDates(from, x.last_date, day) : []) {
        const p = priceAt(x, d); if (!p) continue;
        n++; pacUnits += mo / p; pacVal += mo * x.last / p;
      }
      if (!v && !n) continue;
      const nv = moved + pacVal;
      rows.push({ id: a.id, name: a.name, kind: a.kind, from, to: x.last_date, old: +v.toFixed(2), moved: +moved.toFixed(2),
        pac_n: n, pac_in: mo * n, new: +nv.toFixed(2), change: v ? nv / v - 1 : null, price: x.last,
        by: byUnits ? "units" : "price", units: byUnits ? +(+a.units + pacUnits).toFixed(6) : null });
    }
    // the bar only offers an update when prices moved on (payments alone don't make the values old)
    const stale = rows.some(r => r.by !== "none" && r.from < r.to);
    return { as_of: asOf, latest, rows, skipped, stale, pac, day };
  }

  // ------------------------------------------------------------ search / lookup
  function search(q, limit = 10) {
    q = (q || "").trim(); if (q.length < 2) return [];
    const words = q.toLowerCase().split(/\s+/);
    return PACK.catalog.filter(([isin, sym, name]) => { const h = `${isin} ${sym} ${name}`.toLowerCase(); return words.every(w => h.includes(w)); })
      .sort((a, b) => (b[0].toLowerCase().startsWith(q.toLowerCase())) - (a[0].toLowerCase().startsWith(q.toLowerCase())) || a[2].length - b[2].length)
      .slice(0, limit).map(([isin, symbol, name, kind]) => ({ isin: /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(isin) ? isin : null, symbol, name, kind, source: "catalog" }));
  }
  function resolve(q) {
    const k = PACK.byKey[(q || "").trim().toUpperCase()];
    if (k) { const x = PACK.instruments[k]; return { symbol: x.symbol, name: x.name, kind: x.kind, stats: x.stats, query: q }; }
    if (PACK.bonds[(q || "").trim().toUpperCase()]) { const b = PACK.bonds[q.trim().toUpperCase()]; return { symbol: null, name: `${b.issuer} ${b.coupon}% ${b.maturity.slice(0, 4)}`, kind: "bond", query: q }; }
    const e = new Error("Not mapped yet: it will be simulated with a similar index until you map it on the Products page.");
    e.notMapped = true; throw e;
  }

  return { load, dataUrl, setCustom, isBase, pack, planGoal, simulate, pastValue, analyze, exposure, holding, holdingsForecast, holdingForecast, rollForward, search, resolve, prepare, PRICED };
})();
