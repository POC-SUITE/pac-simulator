"""Portfolio exposure ("look-through"): asset classes, sectors, regions,
themes/commodities and the largest underlying companies, combining direct
stocks with what each ETF holds.

Data: Yahoo Finance quoteSummary (ETF sector weights and top 10 holdings,
stock sector / industry / country), cached locally for 30 days.
ETF regions are approximate (from the index name).
"""
import json
import re
import sqlite3
import time
from datetime import date

import requests

import data

SECTORS = {
    "technology": "Technology", "financial_services": "Financials", "healthcare": "Healthcare",
    "consumer_cyclical": "Consumer Cyclical", "consumer_defensive": "Consumer Defensive",
    "industrials": "Industrials", "communication_services": "Communication",
    "energy": "Energy", "basic_materials": "Materials", "utilities": "Utilities",
    "realestate": "Real Estate",
}
_STOCK_SECTOR = {"Technology": "Technology", "Financial Services": "Financials", "Healthcare": "Healthcare",
                 "Consumer Cyclical": "Consumer Cyclical", "Consumer Defensive": "Consumer Defensive",
                 "Industrials": "Industrials", "Communication Services": "Communication",
                 "Energy": "Energy", "Basic Materials": "Materials", "Utilities": "Utilities",
                 "Real Estate": "Real Estate"}
COUNTRY_REGION = {
    "United States": "North America", "Canada": "North America",
    "Japan": "Japan", "Australia": "Pacific", "New Zealand": "Pacific", "Hong Kong": "Pacific",
    "Singapore": "Pacific", "China": "Emerging markets", "India": "Emerging markets",
    "Taiwan": "Emerging markets", "Brazil": "Emerging markets", "South Korea": "Emerging markets",
}
_EUROPE = {"Italy", "France", "Germany", "Netherlands", "Switzerland", "Spain", "United Kingdom",
           "Ireland", "Belgium", "Sweden", "Denmark", "Finland", "Norway", "Austria", "Portugal",
           "Luxembourg", "Latvia"}
# approximate regional split of common ETF families (keyword in name -> weights)
ETF_REGIONS = [
    (["all-world", "all world", "acwi", "all country"], {"North America": 0.64, "Europe": 0.13, "Japan": 0.05,
                                                         "Pacific": 0.04, "Emerging markets": 0.11, "Other": 0.03}),
    (["small cap"], {"North America": 0.62, "Europe": 0.17, "Japan": 0.11, "Pacific": 0.07, "Other": 0.03}),
    (["world"], {"North America": 0.74, "Europe": 0.15, "Japan": 0.05, "Pacific": 0.04, "Other": 0.02}),
    (["s&p", "nasdaq", "usa", " us ", "cape us", "north america", "russell"], {"North America": 1.0}),
    (["emerging", " em ", "em imi", "china", "india"], {"Emerging markets": 1.0}),
    (["japan"], {"Japan": 1.0}),
    (["pacific", "pac ex"], {"Pacific": 1.0}),
    (["europe", "stoxx", "euro", "ftse mib", "italy", "switzerland", "dax", "€"], {"Europe": 1.0}),
]

_session = {"s": None, "crumb": None, "t": 0}


def _yahoo():
    if not _session["s"] or time.time() - _session["t"] > 3600:
        s = requests.Session()
        s.headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
        s.get("https://fc.yahoo.com", timeout=15)
        crumb = s.get("https://query2.finance.yahoo.com/v1/test/getcrumb", timeout=15).text
        _session.update(s=s, crumb=crumb, t=time.time())
    return _session["s"], _session["crumb"]


def _conn():
    c = sqlite3.connect(data.DB_PATH)
    c.execute("CREATE TABLE IF NOT EXISTS profiles_cache (symbol TEXT PRIMARY KEY, fetched_on TEXT, js TEXT)")
    return c


def profile(symbol):
    """Sector / holdings / country info for a Yahoo symbol (cached 30 days)."""
    with _conn() as c:
        row = c.execute("SELECT fetched_on, js FROM profiles_cache WHERE symbol=?", (symbol,)).fetchone()
    if row and (date.today() - date.fromisoformat(row[0])).days < 30:
        return json.loads(row[1])
    out = {}
    try:
        s, crumb = _yahoo()
        r = s.get(f"https://query2.finance.yahoo.com/v10/finance/quoteSummary/{symbol}",
                  params={"modules": "topHoldings,assetProfile,quoteType", "crumb": crumb}, timeout=20)
        res = ((r.json().get("quoteSummary") or {}).get("result") or [{}])[0]
        th, ap = res.get("topHoldings") or {}, res.get("assetProfile") or {}
        raw = lambda d: (d or {}).get("raw")
        out = {
            "type": (res.get("quoteType") or {}).get("quoteType"),
            "sectors": {SECTORS.get(k, k): v.get("raw", 0) for x in th.get("sectorWeightings", [])
                        for k, v in x.items()},
            "holdings": [{"symbol": h.get("symbol"), "name": h.get("holdingName"),
                          "weight": raw(h.get("holdingPercent"))} for h in th.get("holdings", [])],
            "stock": raw(th.get("stockPosition")), "bond": raw(th.get("bondPosition")),
            "cash": raw(th.get("cashPosition")), "other": raw(th.get("otherPosition")),
            "sector": ap.get("sector"), "industry": ap.get("industry"), "country": ap.get("country"),
            "summary": (ap.get("longBusinessSummary") or "")[:600],
            "website": ap.get("website"),
        }
    except Exception:
        if row:
            return json.loads(row[1])
        return {}
    with _conn() as c:
        c.execute("REPLACE INTO profiles_cache VALUES (?,?,?)", (symbol, date.today().isoformat(), json.dumps(out)))
    return out


def _region_of_country(country):
    if country in _EUROPE:
        return "Europe"
    return COUNTRY_REGION.get(country, "Other")


def _etf_regions(name):
    n = f" {(name or '').lower()} "
    for keys, w in ETF_REGIONS:
        if any(k in n for k in keys):
            return w
    return {"Other": 1.0}


def _add(d, k, v):
    if v:
        d[k] = d.get(k, 0.0) + v


def _themes(a, p):
    """Themes / commodities an asset adds (gold, crypto, defense, ...)."""
    n = (a.get("name") or "").lower()
    ind = (p.get("industry") or "").lower()
    t = []
    if "gold" in n or "gold" in ind:
        t.append("Gold")
    if a.get("kind") == "crypto":
        t.append("Crypto")
    if "aerospace" in ind or "defense" in ind or "defence" in n:
        t.append("Defense")
    if "semiconductor" in ind or "semiconductor" in n:
        t.append("Semiconductors")
    if re.search(r"\d\s*x\b", n) and ("leverag" in n or "daily" in n):
        t.append("Leveraged")
    if "oil" in n or "oil & gas" in ind or "energy" in n:
        t.append("Oil & energy")
    if "clean energy" in n or "solar" in ind:
        t.append("Clean energy")
    if a.get("kind") == "private" or a.get("asset_class") == "Private markets":
        t.append("Private equity")
    return t


def analyze(portfolio):
    assets = [a for a in portfolio.get("assets", []) if a.get("enabled", True)]
    total = sum(float(a.get("value") or 0) for a in assets) or 1.0
    classes, sectors, regions, themes, look = {}, {}, {}, {}, {}
    rows = []
    for a in assets:
        v = float(a.get("value") or 0)
        kind = a.get("kind")
        p = {}
        if kind in ("etf", "stock", "crypto"):
            sym = a.get("symbol")
            if not sym and a.get("isin"):
                try:
                    sym = data.resolve(a["isin"])["symbol"]
                except Exception:
                    sym = None
            p = profile(sym) if sym else {}
        n = (a.get("name") or "").lower()

        if kind == "cash":
            _add(classes, "Cash", v)
        elif kind == "bond":
            _add(classes, "Bonds", v)
        elif kind == "crypto":
            _add(classes, "Crypto", v)
        elif kind == "private":
            _add(classes, "Private markets", v)
        elif kind == "stock":
            _add(classes, "Stocks", v)
            sec = _STOCK_SECTOR.get(p.get("sector"), p.get("sector") or "Other")
            _add(sectors, sec, v)
            _add(regions, _region_of_country(p.get("country")), v)
            key = a.get("name") or sym
            _add(look, key, v)
        elif kind == "etf":
            if "gold" in n and not p.get("sectors"):
                _add(classes, "Commodities", v)
            else:
                st, bd, ca = p.get("stock"), p.get("bond"), p.get("cash")
                if st is None and bd is None:
                    gov = float(a.get("gov_share") or 0)
                    st, bd, ca = 1 - gov, gov, 0
                other = max(0.0, 1 - (st or 0) - (bd or 0) - (ca or 0))
                _add(classes, "ETF equity", v * (st or 0))
                _add(classes, "Bonds", v * (bd or 0))
                _add(classes, "Cash", v * (ca or 0))
                _add(classes, "Other", v * other)
                eq = v * (st or 0)
                secs = p.get("sectors") or {}
                ssum = sum(secs.values())
                if ssum:
                    for k2, w in secs.items():
                        _add(sectors, k2, eq * w / ssum)
                elif eq:
                    _add(sectors, "Unclassified", eq)
                for k2, w in _etf_regions(a.get("name")).items():
                    _add(regions, k2, eq * w)
                for h in p.get("holdings") or []:
                    if h.get("weight"):
                        _add(look, h.get("name") or h.get("symbol"), v * h["weight"])
        else:  # fixed return / private markets / other
            cls = a.get("asset_class") or ("Bonds" if float(a.get("gov_share") or 0) >= 0.5 else "Other")
            _add(classes, cls, v)
        for t in _themes(a, p):
            _add(themes, t, v)
        rows.append({"id": a.get("id"), "name": a.get("name"), "kind": kind, "value": v,
                     "weight": v / total, "sector": p.get("sector"), "industry": p.get("industry"),
                     "country": p.get("country")})

    def pack(d, denom=total):
        return sorted([{"name": k, "value": round(x, 2), "weight": x / denom} for k, x in d.items() if x > 0.005],
                      key=lambda z: -z["value"])

    eq_total = sum(sectors.values()) or 1.0
    reg_total = sum(regions.values()) or 1.0
    return {
        "total": total,
        "classes": pack(classes),
        "sectors": pack(sectors, eq_total),
        "regions": pack(regions, reg_total),
        "themes": pack(themes),
        "lookthrough": pack(look)[:15],
        "positions": sorted(rows, key=lambda r: -r["value"]),
        "equity_total": eq_total,
    }
