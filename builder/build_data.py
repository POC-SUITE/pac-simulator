"""Builds docs/data/market.json: everything the web app needs about the markets.

Runs every night on GitHub Actions (and can be run by hand). The browser can't
download from Yahoo / FRED / OpenFIGI itself (no CORS), so this script does it
and publishes one file next to the web page.

Per instrument: name, type, last price, monthly returns in EUR (own history
and the long history extended with indices since 1972), weekly prices of the
last 10 years and monthly prices since listing (charts and "past" view),
return statistics, sectors / top holdings / country, market-climate signals.
Plus: bond terms, index stand-ins, private-equity proxy, ECB rate, inflation,
long-term government yields, and the search catalog.
"""
import json
import math
import os
import sys
import tempfile
import time
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
OUT = ROOT / "docs" / "data" / "market.json"
os.environ.setdefault("LOCALAPPDATA", os.environ.get("PAC_CACHE") or tempfile.mkdtemp(prefix="pac_cache_"))
sys.path.insert(0, str(HERE))

import pandas as pd  # noqa: E402

import autoreturns  # noqa: E402
import climate  # noqa: E402
import data  # noqa: E402
import engine  # noqa: E402
import exposure  # noqa: E402
import proxies  # noqa: E402

KIND = {"ETF": "etf", "MUTUALFUND": "etf", "EQUITY": "stock", "CRYPTOCURRENCY": "crypto"}
# index stand-ins for products that are not in the pack (chosen by name in the app)
STANDINS = {
    "world": ("MSCI World index (stand-in)", "msci world"),
    "sp500": ("S&P 500 (stand-in)", "s&p 500"),
    "nasdaq": ("Nasdaq-100 (stand-in)", "nasdaq 100"),
    "smallcap": ("World small caps (stand-in)", "small cap"),
    "em": ("Emerging markets (stand-in)", "emerging markets"),
    "swiss": ("Switzerland (stand-in)", "switzerland"),
    "italy": ("Italy (stand-in)", "italy ftse mib"),
}


def r5(x):
    return None if x is None or (isinstance(x, float) and not math.isfinite(x)) else round(float(x), 5)


def month(ts):
    return ts.strftime("%Y-%m")


def best_symbol(isin, current):
    """The listing with the longest price history (some listings on Yahoo are
    broken, e.g. one single price). Tries every exchange the ISIN trades on."""
    if not data.is_isin(isin):
        return current
    r = data.requests.get(data._SEARCH_URL, params={"q": isin, "quotesCount": 10, "newsCount": 0},
                          headers=data._HEADERS, timeout=20)
    cands = [x["symbol"] for x in r.json().get("quotes", []) if x.get("symbol")] + data._figi_candidates(isin)
    best, best_len = current, 0
    for sym in dict.fromkeys(cands):
        got = data._chart(sym)
        if got and len(got[0]) > best_len:
            best, best_len = sym, len(got[0])
    return best


def instrument(key, name_hint=None, kind_hint=None, symbol=None):
    """Everything about one product. Returns None if it has no price history."""
    if symbol is None:
        info = data.resolve(key)
        symbol, name, qtype = info["symbol"], info["name"], info.get("type")
    else:
        name, qtype = name_hint, None
    s, _, _ = data.raw_history(symbol)
    if len(s) < 250:   # less than ~1 year of prices: look for a better listing
        better = best_symbol(key, symbol)
        if better != symbol:
            print(f"  {key}: {symbol} has only {len(s)} prices, using {better}")
            symbol = better
    kind = kind_hint or KIND.get((qtype or "").upper(), "etf")
    name = name_hint or name
    stt, r_own = engine.history_stats(symbol)
    asset = {"kind": kind, "name": name, "isin": key, "symbol": symbol,
             "ter": 0.002 if kind == "etf" else 0.0}
    ext, used = proxies.extend(asset, r_own, asset["ter"])
    daily, _ = data.eur_history(symbol)
    daily = daily[daily > 0].dropna()
    weekly = daily[daily.index >= daily.index[-1] - pd.DateOffset(years=10)].resample("W-FRI").last().dropna()
    monthly = daily.resample(data.ME).last().dropna()
    try:
        clim = climate.signals(symbol, name, ext, daily)
        clim["sentiment"]["headlines"] = clim["sentiment"]["headlines"][:6]
    except Exception as e:  # pragma: no cover
        print("  climate failed", key, e)
        clim = None
    try:
        prof = exposure.profile(symbol)
    except Exception:
        prof = {}
    stt.pop("spark", None)
    return {
        "name": name, "kind": kind, "symbol": symbol,
        "last": r5(daily.iloc[-1]), "last_date": daily.index[-1].strftime("%Y-%m-%d"),
        "own_start": month(r_own.index[0]) if len(r_own) else None,
        "ext_start": month(ext.index[0]),
        "r": [r5(v) for v in ext.values],
        "proxies": used,
        "stats": {k: (r5(v) if isinstance(v, float) else v) for k, v in stt.items()},
        "w": {"start": weekly.index[0].strftime("%Y-%m-%d"), "p": [r5(v) for v in weekly.values]},
        "m": {"start": month(monthly.index[0]), "p": [r5(v) for v in monthly.values]},
        "profile": prof or {},
        "climate": clim,
    }


def standin(chain_name):
    """Index series used for products missing from the pack (no own history)."""
    chain = proxies.auto_chain(chain_name)
    out = None
    for sym, div, label in chain:
        pr = proxies._proxy_monthly_eur(sym, div - 0.002 if div else 0.0)
        out = pr if out is None else pd.concat([pr[pr.index < out.index[0]], out])
    return out


def main():
    t0 = time.time()
    seed = json.loads((HERE / "catalog_seed.json").read_text(encoding="utf-8"))
    extra = [l.strip() for l in (HERE / "instruments.txt").read_text(encoding="utf-8").splitlines()
             if l.strip() and not l.strip().startswith("#")]
    pack = {"built": date.today().isoformat(), "instruments": {}, "bonds": {}, "standins": {}, "catalog": []}

    for x in seed:
        try:
            pack["instruments"][x["isin"]] = instrument(x["isin"], x["name"], KIND.get(x["type"], "etf"), x["symbol"])
            print("ok  ", x["isin"], x["symbol"])
        except Exception as e:
            print("FAIL", x["isin"], e)
    for key in extra:
        if key in pack["instruments"]:
            continue
        try:
            pack["instruments"][key] = instrument(key)
            print("ok  ", key, pack["instruments"][key]["symbol"])
        except Exception:
            terms = autoreturns.bond_terms(key) if data.is_isin(key) else None
            if terms:
                pack["bonds"][key] = terms
                print("bond", key, terms.get("ticker"))
            else:
                print("FAIL", key)

    for k, (label, hint) in STANDINS.items():
        s = standin(hint)
        pack["standins"][k] = {"label": label, "start": month(s.index[0]), "r": [r5(v) for v in s.values]}
    # private markets: listed private equity, extended with Invesco's fund
    pe = instrument("IPRV.L", "Listed private equity (stand-in for private funds)", "etf", "IPRV.L")
    pe_r, _, _ = data.monthly_returns("IPRV.L")
    ext, _ = proxies.extend({"kind": "etf", "name": "private equity", "proxy": "PSP"}, pe_r, 0.0)
    pe["r"], pe["ext_start"] = [r5(v) for v in ext.values], month(ext.index[0])
    pack["standins"]["private"] = pe

    # index histories in EUR (monthly, price only) and the USD/EUR rate since 1971: the app uses them
    # to extend the history of products it maps by itself, in the browser
    syms = {sym for _, chain in proxies.RULES for sym, _, _ in chain}
    syms |= {sym for sym, _, _ in proxies._WORLD + proxies._US}
    syms |= {sym for chain in proxies._LEV_BASE.values() for sym, _, _ in chain}
    pack["proxies"] = {}
    for sym in sorted(syms):
        try:
            r = proxies._proxy_monthly_eur(sym, 0.0)
            pack["proxies"][sym] = {"start": month(r.index[0]), "r": [r5(v) for v in r.values]}
        except Exception as ex:
            print("  proxy failed", sym, ex)
    try:
        fx = data.usd_per_eur_monthly()
        pack["fx_usd"] = {"start": month(fx.index[0]), "v": [r5(v) for v in fx.values]}
    except Exception as ex:
        print("  fx failed", ex)

    def safe(fn, *a):
        try:
            return fn(*a)
        except Exception as ex:
            print("  global failed:", fn.__name__, ex)
            return None
    e, i = safe(autoreturns.ecb_deposit_rate), safe(autoreturns.inflation)
    g = {"ecb_rate": e and e["rate"], "ecb_date": e and e["date"],
         "inflation": i and i["rate"], "inflation_date": i and i["date"],
         "gov_usd": safe(autoreturns.gov_yield, "USD"), "gov_eur": safe(autoreturns.gov_yield, "EUR")}
    # never go backwards: keep the published value if today's source is missing or older
    try:
        prev = json.loads(OUT.read_text(encoding="utf-8")).get("globals", {})
    except Exception:
        prev = {}
    for k in ("ecb_rate", "gov_usd", "gov_eur"):
        if g[k] is None:
            g[k] = prev.get(k)
    if g["ecb_rate"] == prev.get("ecb_rate") and not g["ecb_date"]:
        g["ecb_date"] = prev.get("ecb_date")
    if prev.get("inflation") is not None and (g["inflation"] is None or (g["inflation_date"] or "") < (prev.get("inflation_date") or "")):
        g["inflation"], g["inflation_date"] = prev["inflation"], prev.get("inflation_date")
    pack["globals"] = g
    pack["catalog"] = [[k, v["symbol"], v["name"], v["kind"]] for k, v in pack["instruments"].items()]
    expected = len(seed) + len([k for k in extra if k not in pack["bonds"]])
    if len(pack["instruments"]) < 0.7 * expected:
        # Yahoo probably blocked us: keep yesterday's file rather than publish a broken one
        sys.exit(f"Only {len(pack['instruments'])} of {expected} instruments downloaded: not publishing")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(pack, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {OUT} · {OUT.stat().st_size / 1e6:.2f} MB · {len(pack['instruments'])} instruments · "
          f"{len(pack['bonds'])} bonds · {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
