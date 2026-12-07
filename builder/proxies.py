"""Extended history: for young instruments, the months before they existed are
taken from a long-lived index or fund tracking the same market ("proxy"),
converted to EUR.

- ETFs: chosen from keywords in the name (rules below). Price-only indices get
  an estimated dividend yield minus the ETF's TER.
- Leveraged ETFs (e.g. "3x"): the proxy is rebuilt with the same daily
  leverage, so the history includes the volatility decay of leverage.
- Single stocks: the market (S&P 500 for US companies, MSCI World otherwise),
  with its swings scaled up to the stock's own volatility.
- Crypto: no proxy.
"""
import re

import numpy as np
import pandas as pd

import data

# (Yahoo symbol, dividend to add if price-only index, label)
_WORLD = [("^990100-USD-STRD", 0.023, "MSCI World index")]
_US = [("VFINX", 0.0, "Vanguard S&P 500 fund")]
RULES = [
    # gold first: a "Physical Swiss Gold" ETC must follow gold, not Swiss stocks
    (["gold"], [("GLD", 0.0, "SPDR Gold Shares ETF"), ("GC=F", 0.0, "gold futures")]),
    (["nasdaq"], [("QQQ", 0.0, "Invesco QQQ ETF"), ("^NDX", 0.008, "Nasdaq-100 index")]),
    (["small cap", "smallcap", "small-cap"], [("NAESX", 0.0, "Vanguard Small Cap fund (US)")]),
    (["emerging", " em ", "em imi", "msci em"], [("VEIEX", 0.0, "Vanguard Emerging Markets fund")]),
    (["switzerland", "swiss", "svizzera"], [("EWL", 0.0, "iShares MSCI Switzerland ETF")]),
    (["ftse mib", "italy", "italia"], [("EWI", 0.0, "iShares MSCI Italy ETF")]),
    (["s&p 500", "s&p500", "sp 500", "cape us", " usa", "us sector", "msci usa"], _US),
    (["msci world", "all-world", "all world", "all cap", "all-cap", "acwi", "ftse developed", "world"], _WORLD),
]
# for leveraged products the daily series must be total-return-ish and long
_LEV_BASE = {"nasdaq": [("^NDX", 0.008, "Nasdaq-100 index")], "s&p": [("^GSPC", 0.018, "S&P 500 index")]}


def leverage(name):
    n = (name or "").lower()
    m = re.search(r"(\d(?:\.\d)?)\s*x\b", n)
    if m and ("leverag" in n or "daily" in n or float(m.group(1)) >= 2):
        return float(m.group(1))
    return 1.0


def auto_chain(name):
    n = f" {(name or '').lower()} "
    for keys, chain in RULES:
        if any(k in n for k in keys):
            return chain
    return []


def chain_for(asset):
    """Proxy chain for an asset: 'auto', 'none' or a ticker typed by the user."""
    p = (asset.get("proxy") or "auto").strip()
    if p.lower() in ("none", "no", "nessuno"):
        return []
    if p.lower() != "auto":
        return [(p.upper(), 0.0, p.upper())]
    kind = asset.get("kind", "etf")
    if kind == "crypto":
        return []
    if kind == "stock":
        return _US if (asset.get("isin") or "").upper().startswith("US") else _WORLD
    if leverage(asset.get("name")) > 1:
        n = (asset.get("name") or "").lower()
        return next((c for k, c in _LEV_BASE.items() if k in n), [])
    return auto_chain(asset.get("name"))


def _to_eur_monthly(m, cur):
    r = m.pct_change().dropna()
    if cur not in ("EUR",):
        fx = data.usd_per_eur_monthly().reindex(m.index, method="ffill")
        r = ((1 + r) / (fx / fx.shift(1)).reindex(r.index) - 1).dropna()
    return r


def _proxy_monthly_eur(symbol, div_add, lev=1.0, fee=0.0):
    s, cur, _ = data.raw_history(symbol)
    if lev == 1.0:
        r = _to_eur_monthly(s.resample(data.ME).last().dropna(), cur)
        return r + div_add / 12 if div_add else r
    # leverage applied day by day, then compounded into months
    d = s.pct_change().dropna()
    d = lev * (d + div_add / 252) - fee / 252
    m = (1 + d).cumprod().resample(data.ME).last().dropna()
    return _to_eur_monthly(m, cur)


def _vol_scale(asset, proxy_symbol):
    """How much more a single stock swings than its market proxy (1x-3x)."""
    try:
        st, _ = data.eur_history(asset["symbol"])
        px, _, _ = data.raw_history(proxy_symbol)
        a = st.pct_change().dropna().iloc[-756:]
        b = px.pct_change().dropna()
        b = b[b.index >= a.index[0]]
        if len(a) < 40 or len(b) < 40:
            return 2.0
        return float(np.clip(a.std() / b.std(), 1.0, 3.0))
    except Exception:
        return 2.0


# a single stock with this much history of its own is not extended: borrowing decades of
# market-like growth would hide its own record (e.g. Stellantis/Peugeot, +1%/yr since 2000)
STOCK_OWN_MONTHS = 180


def extend(asset, returns, ter=0.0):
    """Returns (extended monthly returns, info) by prepending proxy history."""
    chain = chain_for(asset)
    if asset.get("kind") == "stock" and len(returns) >= STOCK_OWN_MONTHS:
        chain = []
    out = returns.copy()
    used = []
    lev = leverage(asset.get("name")) if asset.get("kind", "etf") == "etf" else 1.0
    for sym, div, label in chain:
        try:
            pr = _proxy_monthly_eur(sym, (div - ter) if div and lev == 1 else div, lev,
                                    fee=(ter or 0.0075) if lev > 1 else 0.0)
        except Exception:
            continue
        note = label
        if asset.get("kind") == "stock" and asset.get("symbol"):
            k = _vol_scale(asset, sym)
            mu = pr.mean()
            scaled = mu + (pr - mu) * k
            # neutral assumption: same long-run (geometric) growth as the market,
            # with the stock's own bigger swings
            lr = np.log1p(scaled.clip(lower=-0.95))
            pr = np.expm1(lr + (np.log1p(pr).mean() - lr.mean()))
            note = f"{label}, swings ×{k:.1f}"
        elif lev > 1:
            note = f"{label} at {lev:g}x daily leverage"
        before = pr[pr.index < out.index[0]] if len(out) else pr
        if len(before):
            out = pd.concat([before, out])
            used.append({"symbol": sym, "label": note,
                         "from": before.index[0].strftime("%Y-%m"),
                         "to": before.index[-1].strftime("%Y-%m")})
    out = out[~out.index.duplicated(keep="last")].sort_index()
    return out, used
