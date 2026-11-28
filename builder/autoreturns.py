"""Automatic expected returns for holdings without a daily price history.
The user does not type returns: the app works them out (a typed value still
overrides).

- Bonds: coupon and maturity from OpenFIGI (e.g. "ORCL 5.5 09/27/64"), yield to
  maturity from the price, minus an expected default loss (part of the credit
  spread). Volatility from duration (+ currency swings for non-EUR bonds).
  Bonds priced like a default (< 40% of par) are treated as distressed.
- Private markets: no public NAV, so the listed private equity market is used
  (iShares Listed Private Equity, with Invesco's fund before 2009).
- Cash: the ECB deposit facility rate (what Trade Republic pays), from FRED.
"""
import math
import re
from datetime import date, datetime

import numpy as np
import pandas as pd
import requests

import data

FX_VOL = 0.08          # yearly swings of EUR/USD-like currencies
YIELD_VOL = 0.009      # yearly swings of long-term yields (0.9 points)
LOSS_SHARE = 0.4       # share of the credit spread expected to be lost to defaults
PRIVATE_SYMBOL, PRIVATE_PROXY = "IPRV.L", "PSP"


def _cached(key, fn, days=7):
    hit = data.kv_get(key)
    if hit and (date.today() - date.fromisoformat(hit["on"])).days < days:
        return hit["v"]
    try:
        v = fn()
    except Exception:
        v = None
    if v is not None:
        data.kv_set(key, {"on": date.today().isoformat(), "v": v})
        return v
    return hit["v"] if hit else None


def bond_terms(isin):
    """{'coupon': 5.5, 'maturity': '2064-09-27', 'issuer': ..., 'ticker': ...} from OpenFIGI."""
    def fetch():
        r = requests.post("https://api.openfigi.com/v3/mapping",
                          json=[{"idType": "ID_ISIN", "idValue": isin}], timeout=20)
        d = ((r.json() or [{}])[0].get("data") or [{}])[0]
        m = re.search(r"\s(\d+(?:\.\d+)?)\s+(\d{2})/(\d{2})/(\d{2,4})", d.get("ticker") or "")
        if not m:
            return None
        y = int(m.group(4)); y = y + 2000 if y < 100 else y
        return {"coupon": float(m.group(1)), "maturity": f"{y:04d}-{m.group(2)}-{m.group(3)}",
                "issuer": (d.get("name") or "").title(), "ticker": d.get("ticker")}
    return _cached(f"bond:{isin}", fetch, days=90) if isin else None


def ecb_deposit_rate():
    def fetch():
        s, _, _ = data.raw_history("FRED:ECBDFR")
        return {"rate": float(s.iloc[-1]) / 100, "date": s.index[-1].strftime("%Y-%m-%d")}
    return _cached("ecb_dfr", fetch, days=1)


ECB_TARGET = 0.02


def inflation():
    """Latest 12-month euro-area inflation (HICP, Eurostat via FRED)."""
    def fetch():
        s, _, _ = data.raw_history("FRED:CP0000EZ19M086NEST")
        s = s.dropna()
        prev = s[s.index <= s.index[-1] - pd.DateOffset(months=12)]
        return {"rate": float(s.iloc[-1] / prev.iloc[-1] - 1), "date": s.index[-1].strftime("%Y-%m")}
    return _cached("hicp_yoy", fetch, days=1)


def inflation_path(H):
    """Monthly inflation for the next H months: today's rate for the first year,
    then the ECB 2% target (one month's figure is a poor guess for 20 years)."""
    i = inflation()
    now = i["rate"] if i else ECB_TARGET
    yearly = np.where(np.arange(H) < 12, now, ECB_TARGET)
    return (1 + yearly) ** (1 / 12) - 1, i


def gov_yield(currency):
    """Long-term government yield as the 'safe' reference for the credit spread."""
    sid = "DGS30" if currency == "USD" else "IRLTLT01DEM156N"
    def fetch():
        s, _, _ = data.raw_history("FRED:" + sid)
        return float(s.iloc[-1]) / 100
    return _cached("gov:" + sid, fetch, days=7)


def _ytm(price, coupon, years, freq):
    """Yield to maturity (annual) of a bond at a clean price in % of par."""
    if years <= 0:
        return 0.0
    n = years * freq
    c = coupon / freq

    def pv(y):
        r = y / freq
        k = math.ceil(n - 1e-9)
        first = n - (k - 1)  # time to first coupon, in periods
        return sum(c / (1 + r) ** (first + i) for i in range(k)) + 100 / (1 + r) ** n

    lo, hi = -0.5, 5.0
    for _ in range(200):
        mid = (lo + hi) / 2
        if pv(mid) > price:
            lo = mid
        else:
            hi = mid
    return mid


def _duration(ytm, coupon, years, freq):
    r = ytm / freq
    n = max(1, round(years * freq))
    c = coupon / freq
    cfs = [(i / freq, c + (100 if i == n else 0)) for i in range(1, n + 1)]
    pv = [cf / (1 + r) ** (t * freq) for t, cf in cfs]
    return sum(t * p for (t, _), p in zip(cfs, pv)) / sum(pv) / (1 + r)


def bond(a):
    terms = bond_terms(a.get("isin"))
    price = a.get("unit_price")
    cur = (a.get("nominal") or "EUR").split()[-1].upper()
    if not terms or not price:
        return None
    years = (datetime.fromisoformat(terms["maturity"]).date() - date.today()).days / 365.25
    info = {"coupon": terms["coupon"], "maturity": terms["maturity"], "issuer": terms["issuer"],
            "price": price, "currency": cur, "years": round(years, 1)}
    if price < 40:  # priced like a default: no coupons assumed, value ~ recovery
        info.update(method="distressed", annual_return=0.0, volatility=0.45,
                    note=f"Distressed: priced at {price}% of par (coupon {terms['coupon']}%, due {terms['maturity'][:4]}). "
                         "The market expects a default, so no coupons are assumed.")
        return info
    freq = 2 if cur == "USD" else 1
    y = _ytm(price, terms["coupon"], years, freq)
    gy = gov_yield(cur) or (0.045 if cur == "USD" else 0.027)
    spread = max(0.0, y - gy)
    exp_ret = y - LOSS_SHARE * spread
    dur = _duration(y, terms["coupon"], years, freq)
    vol = math.hypot(dur * YIELD_VOL, FX_VOL if cur != "EUR" else 0.0)
    info.update(method="ytm", ytm=y, gov_yield=gy, spread=spread, duration=dur,
                annual_return=exp_ret, volatility=vol,
                note=f"Yield to maturity {y * 100:.2f}% (coupon {terms['coupon']}%, price {price}%, due {terms['maturity']}) "
                     f"minus expected default losses ({LOSS_SHARE:.0%} of the {spread * 100:.2f}-pt spread over "
                     f"government bonds) = {exp_ret * 100:.2f}%/yr. Volatility from duration {dur:.1f} yrs"
                     + (f" plus {cur}/EUR swings." if cur != "EUR" else "."))
    return info


def prepare(a):
    """Return (asset ready for the engine, info about the automatic return or None)."""
    kind = a.get("kind")
    auto = a.get("annual_return") in (None, "")
    if not auto or kind not in ("bond", "cash", "private"):
        return a, None
    if kind == "cash":
        e = ecb_deposit_rate()
        if not e:
            return {**a, "annual_return": 0.02}, {"method": "fallback", "annual_return": 0.02,
                                                  "note": "ECB rate unavailable offline: 2% assumed."}
        return {**a, "annual_return": e["rate"]}, {
            "method": "ecb", "annual_return": e["rate"], "date": e["date"],
            "note": f"ECB deposit facility rate {e['rate'] * 100:.2f}% (as of {e['date']}), the rate Trade Republic pays on cash. "
                    "Kept constant over the horizon; interest taxed 26% monthly."}
    if kind == "private":
        return {**a, "kind": "etf", "symbol": PRIVATE_SYMBOL, "isin": PRIVATE_SYMBOL, "proxy": PRIVATE_PROXY,
                "tax": a.get("tax")}, {
            "method": "listed_pe", "symbol": PRIVATE_SYMBOL,
            "note": "No public daily price for private funds: simulated with listed private equity "
                    "(iShares Listed Private Equity since 2009, Invesco Global Listed Private Equity before). "
                    "Listed prices swing more than a private fund's NAV, so the range is on the wide side."}
    info = bond(a)
    if not info:
        return {**a, "annual_return": 0.03, "volatility": 0.06}, {
            "method": "fallback", "annual_return": 0.03, "note": "Bond terms not found: 3% assumed."}
    return {**a, "annual_return": info["annual_return"], "volatility": info["volatility"]}, info
