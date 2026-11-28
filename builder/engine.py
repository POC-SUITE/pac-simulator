"""Motore di simulazione del PAC.

Metodo: bootstrap a blocchi dei rendimenti mensili storici (Monte Carlo).
Ogni scenario futuro e' costruito pescando a caso blocchi di 12 mesi reali del
passato, lo stesso blocco per tutti gli ETF, cosi' si conservano le
correlazioni (quando il Nasdaq crolla, crolla anche il World) e la tendenza dei
mesi a somigliarsi tra loro. Per i mesi in cui un ETF non esisteva ancora si
pesca un suo mese reale a caso.

Il TER NON viene sottratto per gli ETF: e' gia' dentro il prezzo storico.

Tasse (regime amministrato, Italia):
- ETF / strumenti manuali: alla vendita, sulla plusvalenza del singolo
  strumento, aliquota 26% ridotta a 12,5% per la quota in titoli di Stato.
  Le minusvalenze di un ETF non compensano le plusvalenze di un altro.
- Liquidita' (es. conto Trade Republic): interessi pagati e tassati al 26%
  ogni mese, quindi si capitalizzano gia' al netto.
"""
import math

import numpy as np
import pandas as pd

import data
import autoreturns
import climate
import proxies

TAX_EQUITY = 0.26
TAX_GOV = 0.125
TAX_CRYPTO = 0.33  # plusvalenze cripto dal 2026
# strumenti con prezzo di mercato (simulati con lo storico)
PRICED = {"etf", "stock", "crypto"}
PCTS = [5, 10, 25, 50, 75, 90, 95]


def tax_rate(gov_share):
    g = min(max(float(gov_share or 0), 0.0), 1.0)
    return TAX_EQUITY * (1 - g) + TAX_GOV * g


def _cagr(s, years):
    if s is None or len(s) < 2:
        return None
    end = s.index[-1]
    start = end - pd.DateOffset(years=years)
    if s.index[0] > start + pd.Timedelta(days=10):
        return None
    v0 = s[s.index <= start]
    v0 = v0.iloc[-1] if len(v0) else s.iloc[0]
    return float((s.iloc[-1] / v0) ** (1 / years) - 1)


def history_stats(symbol):
    r, s, fresh = data.monthly_returns(symbol)
    yrs = (s.index[-1] - s.index[0]).days / 365.25
    full = float((s.iloc[-1] / s.iloc[0]) ** (1 / yrs) - 1) if yrs > 0.5 else None
    dd = float((s / s.cummax() - 1).min())
    return {
        "symbol": symbol,
        "start": s.index[0].strftime("%Y-%m-%d"),
        "last_date": s.index[-1].strftime("%Y-%m-%d"),
        "last_price": float(s.iloc[-1]),
        "years": round(yrs, 1),
        "months": int(len(r)),
        "cagr_full": full,
        "cagr_1y": _cagr(s, 1),
        "cagr_3y": _cagr(s, 3),
        "cagr_5y": _cagr(s, 5),
        "cagr_10y": _cagr(s, 10),
        "vol": float(r.std() * math.sqrt(12)) if len(r) > 2 else None,
        "max_drawdown": dd,
        "fresh": fresh,
        # serie ridotta per il grafico storico (fine mese)
        "spark": [round(float(v), 4) for v in s.resample(data.ME).last().dropna().values],
    }, r


def simulate(portfolio):
    """Simulazione; se il clima di mercato e' attivo calcola anche lo scenario
    di sola media storica (stessi scenari casuali) per mostrare la differenza."""
    if not portfolio.get("settings", {}).get("climate"):
        return _simulate(portfolio, False)
    res = _simulate(portfolio, True)
    base = _simulate(portfolio, False)
    res["baseline"] = {"summary": base["summary"], "p50": base["bands"]["p50"]}
    return res


def _simulate(portfolio, climate_on):
    clim = {}
    st = portfolio.get("settings", {})
    H = int(st.get("months", 36))
    S = int(st.get("sims", 10000))
    block = int(st.get("block", 12))
    target = st.get("target")
    infl = float(st.get("inflation") or 0)
    rng = np.random.default_rng(st.get("seed", 42))
    extend_on = st.get("extend_history", True)
    assets = [a for a in portfolio.get("assets", []) if a.get("enabled", True)]
    # rendimenti automatici (obbligazioni, private markets, liquidita') se non scritti dall'utente
    auto, orig_kind, prepared = {}, {}, []
    for a in assets:
        b, info = autoreturns.prepare(a)
        orig_kind[a.get("id")] = a.get("kind")
        if info:
            auto[a.get("id")] = info
        prepared.append(b)
    assets = prepared
    if H < 1 or not assets:
        raise ValueError("Add at least one holding and a horizon of at least 1 month")

    # --- storico degli ETF -------------------------------------------------
    stats, rets, warnings = {}, {}, []
    for i, a in enumerate(assets):
        if a.get("kind") not in PRICED:
            continue
        try:
            sym = a.get("symbol")
            if not sym:
                info = data.resolve(a["isin"])
                sym = a["symbol"] = info["symbol"]
            if sym in stats:
                continue
            stt, r = history_stats(sym)
        except Exception as e:  # nessun prezzo: lo tratto come rendimento fisso
            warnings.append(f"{a.get('name') or a.get('isin')}: no price data ({e}). "
                            f"Using a fixed {float(a.get('annual_return') or 0) * 100:.1f}% return instead.")
            assets[i] = {**a, "kind": "manual", "symbol": None}
            continue
        if extend_on:
            r, used = proxies.extend(a, r, float(a.get("ter") or 0))
            if used:
                growth = float(np.prod(1 + r.to_numpy()))
                yrs = len(r) / 12
                curve = np.cumprod(1 + r.to_numpy())
                stt.update({
                    "proxies": used,
                    "ext_start": r.index[0].strftime("%Y-%m-%d"),
                    "ext_years": round(yrs, 1),
                    "cagr_ext": growth ** (1 / yrs) - 1,
                    "vol_ext": float(r.std() * math.sqrt(12)),
                    "dd_ext": float((curve / np.maximum.accumulate(curve) - 1).min()),
                })
        stats[sym], rets[sym] = stt, r
        if len(r) < 60:
            warnings.append(f"{a.get('name') or sym}: only {stt['years']} years of history, "
                            "the forecast for it is unreliable.")

    syms = list(rets)
    if syms:
        R = pd.concat([rets[s].rename(s) for s in syms], axis=1).sort_index()
        R = R.to_numpy(dtype="float64")
        T = R.shape[0]
        b = max(1, min(block, T))
        nb = math.ceil(H / b)
        starts = rng.integers(0, T - b + 1, size=(S, nb))
        idx = (starts[:, :, None] + np.arange(b)).reshape(S, -1)[:, :H]
        sampled = {}
        for j, sym in enumerate(syms):
            col = R[idx, j]  # (S, H): stessi mesi pescati per tutti gli ETF
            valid = R[~np.isnan(R[:, j]), j]
            miss = np.isnan(col)
            if miss.any():
                col[miss] = valid[rng.integers(0, len(valid), miss.sum())]
            sampled[sym] = col
    else:
        sampled = {}

    # --- evoluzione di ogni asset ------------------------------------------
    gross_tot = np.zeros((S, H + 1))
    net_tot = np.zeros((S, H + 1))
    det_net = np.zeros(H + 1)  # scenario "media storica" deterministico
    invested = np.zeros(H + 1)
    per_asset = []

    for a in assets:
        kind = a.get("kind")
        v0 = float(a.get("value") or 0)
        basis0 = float(a.get("cost_basis") if a.get("cost_basis") not in (None, "") else v0)
        c = float(a.get("monthly") or 0)
        # aliquota: quella scritta sull'asset (es. cripto 33%) oppure 26%/12,5% pesata
        has_tax = a.get("tax") not in (None, "") and kind != "cash"
        rate_tax = float(a["tax"]) if has_tax else (
            TAX_CRYPTO if kind == "crypto" else tax_rate(a.get("gov_share")))
        override = a.get("annual_return")
        override = None if override in (None, "") else float(override)

        if kind in PRICED:
            r = sampled[a["symbol"]]
            if override is not None:
                # sposta la distribuzione storica sul rendimento medio scelto
                lr = np.log1p(r)
                hist_mean = np.nanmean(np.log1p(rets[a["symbol"]].to_numpy()))
                r = np.expm1(lr + math.log1p(override) / 12 - hist_mean)
            if climate_on:
                # clima di mercato: volatilita' attuale + piccoli spostamenti che svaniscono
                sig = clim.get(a["symbol"])
                if sig is None:
                    daily, _ = data.eur_history(a["symbol"])
                    sig = clim[a["symbol"]] = climate.signals(
                        a["symbol"], a.get("name"), rets[a["symbol"]], daily)
                vol_f, shift = climate.paths(sig, H)
                lr = np.log1p(r)
                mu = np.nanmean(lr)
                r = np.expm1(mu + (lr - mu) * vol_f + shift)
            stt = stats[a["symbol"]]
            det_annual = override if override is not None else (
                stt.get("cagr_ext") if stt.get("cagr_ext") is not None else (stt["cagr_full"] or 0))
            det_m = (1 + det_annual) ** (1 / 12) - 1
            monthly_tax = 0.0
        elif kind == "cash":
            ann = float(override or 0)
            mt = float(a.get("tax", TAX_EQUITY) if a.get("tax") not in (None, "") else TAX_EQUITY)
            det_m = ann / 12 * (1 - mt)  # interesse mensile gia' netto
            r = np.full((S, H), det_m)
            monthly_tax = mt
            rate_tax = 0.0
        else:  # manuale: rendimento fisso, volatilita' opzionale
            ann = float(override or 0)
            vol = float(a.get("volatility") or 0)
            det_m = (1 + ann) ** (1 / 12) - 1
            if vol > 0:
                mu = math.log1p(ann) / 12 - (vol ** 2) / 24
                r = np.expm1(rng.normal(mu, vol / math.sqrt(12), size=(S, H)))
            else:
                r = np.full((S, H), det_m)
            monthly_tax = 0.0

        V = np.empty((S, H + 1))
        V[:, 0] = v0
        for t in range(H):
            V[:, t + 1] = V[:, t] * (1 + r[:, t]) + c
        basis = basis0 + c * np.arange(H + 1)
        net = V - np.maximum(V - basis, 0) * rate_tax

        d = np.empty(H + 1)
        d[0] = v0
        for t in range(H):
            d[t + 1] = d[t] * (1 + det_m) + c
        d_net = d - np.maximum(d - basis, 0) * rate_tax

        gross_tot += V
        net_tot += net
        det_net += d_net
        invested += v0 + c * np.arange(H + 1)

        fin = V[:, -1]
        per_asset.append({
            "id": a.get("id"),
            "name": a.get("name"),
            "kind": orig_kind.get(a.get("id"), kind),
            "auto": auto.get(a.get("id")),
            "annual_return": a.get("annual_return"),
            "symbol": a.get("symbol"),
            "tax_rate": rate_tax if kind != "cash" else monthly_tax,
            "invested": float(v0 + c * H),
            "gross_p50": float(np.median(fin)),
            "net_p10": float(np.percentile(net[:, -1], 10)),
            "net_p50": float(np.median(net[:, -1])),
            "net_p90": float(np.percentile(net[:, -1], 90)),
            "tax_p50": float(np.median(fin - net[:, -1])),
            "stats": stats.get(a.get("symbol")) if kind in PRICED else None,
        })

    # valori reali (in euro di oggi): inflazione automatica (area euro) o scritta a mano
    infl_info = None
    if st.get("inflation_auto", True):
        monthly_infl, infl_info = autoreturns.inflation_path(H)
        defl = np.concatenate([[1.0], np.cumprod(1 + monthly_infl)])
        infl = float(defl[-1] ** (12 / H) - 1)
    elif infl:
        defl = (1 + infl) ** (np.arange(H + 1) / 12)
    else:
        defl = None
    nominal_p50 = float(np.median(net_tot[:, -1]))
    if defl is not None:
        net_tot, gross_tot, det_net = net_tot / defl, gross_tot / defl, det_net / defl

    bands = {f"p{p}": np.percentile(net_tot, p, axis=0).round(2).tolist() for p in PCTS}
    fin_net, fin_gross = net_tot[:, -1], gross_tot[:, -1]
    tot_inv = float(invested[-1])
    start = pd.Timestamp.today().normalize() + pd.offsets.MonthEnd(0)
    dates = [(start + pd.offsets.MonthEnd(i)).strftime("%Y-%m") for i in range(H + 1)]

    summary = {
        "invested": tot_inv,
        "start_value": float(net_tot[0, 0]),
        "net": {f"p{p}": float(np.percentile(fin_net, p)) for p in PCTS},
        "gross_p50": float(np.median(fin_gross)),
        "tax_p50": float(np.median(fin_gross - fin_net)),
        "mean_net": float(fin_net.mean()),
        "det_net": float(det_net[-1]),
        "prob_loss": float((fin_net < tot_inv).mean()),
        "prob_target": float((fin_net >= float(target)).mean()) if target else None,
        "target": float(target) if target else None,
        "months": H,
        "sims": S,
        "inflation": infl,
        "inflation_now": infl_info["rate"] if infl_info else None,
        "inflation_date": infl_info["date"] if infl_info else None,
        "real_terms": defl is not None,
        "history_months": int(len(R)) if syms else 0,
    }
    # rendimento annuo netto mediano (money-weighted approssimato via IRR)
    # in termini reali: rendimento nominale meno l'inflazione media (Fisher)
    irr_nom = _irr(portfolio, assets, H, nominal_p50)
    summary["irr_nominal_p50"] = irr_nom
    summary["irr_p50"] = (1 + irr_nom) / (1 + infl) - 1 if (irr_nom is not None and defl is not None) else irr_nom

    return {
        "dates": dates,
        "bands": bands,
        "invested": invested.round(2).tolist(),
        "deterministic": det_net.round(2).tolist(),
        "summary": summary,
        "assets": per_asset,
        "warnings": warnings,
        "symbols": {a.get("id"): a.get("symbol") for a in assets
                    if a.get("kind") in PRICED and a.get("id") not in auto},
        "auto": auto,
        "climate": [{"id": a.get("id"), "name": a.get("name"), "symbol": a.get("symbol"),
                     **clim[a["symbol"]]} for a in assets
                    if a.get("kind") in PRICED and a.get("symbol") in clim] if climate_on else None,
    }


def _irr(portfolio, assets, H, final_value):
    """Rendimento annuo equivalente: tasso che porta capitale + rate al valore finale."""
    v0 = sum(float(a.get("value") or 0) for a in assets)
    c = sum(float(a.get("monthly") or 0) for a in assets)
    if final_value <= 0 or (v0 <= 0 and c <= 0):
        return None

    def fv(m):
        if abs(m) < 1e-12:
            return v0 + c * H
        g = (1 + m) ** H
        return v0 * g + c * (g - 1) / m

    lo, hi = -0.5, 0.5
    for _ in range(200):
        mid = (lo + hi) / 2
        if fv(mid) < final_value:
            lo = mid
        else:
            hi = mid
    return float((1 + mid) ** 12 - 1)
