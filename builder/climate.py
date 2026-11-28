"""Clima di mercato: segnali attuali che possono spostare i rendimenti dei
prossimi mesi/anni rispetto alla pura media storica.

Ogni segnale ha un effetto PICCOLO, LIMITATO e che SVANISCE nel tempo:
dopo qualche anno la simulazione torna alla media storica. Sono tutti
mostrati nell'interfaccia con il loro peso, nessuna scatola nera.

1. Volatilita' attuale vs storica (prossimi ~12 mesi): i mercati agitati
   restano agitati per un po' (volatility clustering). Allarga o stringe la
   dispersione degli scenari, non cambia la media.
2. Momentum 12 mesi (prossimi 12 mesi): i trend degli indici tendono a
   proseguire per qualche mese (time-series momentum). Max +-2 pt/anno.
3. Valutazione: distanza del prezzo dal suo trend di lungo periodo
   (prossimi 10 anni). Lontano sopra il trend -> rendimenti futuri piu'
   bassi (ritorno verso la media). Max +-2 pt/anno.
4. Sentiment delle notizie (prossimi 3 mesi): titoli recenti valutati con un
   dizionario finanziario. Max +-1 pt/anno, ignorato se ci sono poche notizie.
"""
import math
import re
import time
from datetime import date

import numpy as np
import pandas as pd
import requests

import data

_H = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}

# fonti notizie per mercato (ticker USA molto seguiti + parole chiave)
NEWS = [
    (["gold"], ["GLD"], ["gold price"]),
    (["nasdaq"], ["QQQ"], ["Nasdaq 100"]),
    (["small cap", "smallcap", "small-cap"], ["IWM"], []),
    (["emerging", " em ", "em imi", "msci em"], ["EEM"], ["emerging markets"]),
    (["switzerland", "swiss", "svizzera"], ["EWL"], []),
    (["ftse mib", "italy", "italia"], ["EWI"], []),
    (["s&p 500", "s&p500", "cape us", " usa", "us sector", "msci usa"], ["SPY"], ["S&P 500"]),
    (["msci world", "all-world", "all world", "acwi", "world"], ["URTH", "ACWI"], ["MSCI World"]),
]
_MARKET = (["SPY"], ["stock market"])

# dizionario finanziario minimo (stile Loughran-McDonald)
POS = set("""gain gains rally rallies rallied surge surges surged rise rises rising rose jump jumps jumped soar soars
soared record high highs bullish beat beats strong stronger strength growth upgrade upgraded boost boosts boosted
optimism optimistic recover recovery rebound rebounds rebounded advance advances advanced outperform outperforms
profit profits positive upbeat climbs climb climbed best momentum""".split())
NEG = set("""loss losses fall falls falling fell drop drops dropped plunge plunges plunged slump slumps slumped
decline declines declined selloff sell-off crash crashes crashed bearish weak weaker weakness fear fears worry
worries worried recession downgrade downgraded risk risks risky volatile volatility crisis slowdown cut cuts tumble
tumbles tumbled sink sinks sank negative warning warns pressure losing low lows worst bubble washout""".split())

_cache = {}


def _sources(name):
    n = f" {(name or '').lower()} "
    for keys, tickers, queries in NEWS:
        if any(k in n for k in keys):
            return tickers, queries
    return _MARKET


def _headlines(name):
    tickers, queries = _sources(name)
    out, cutoff = {}, time.time() - 30 * 86400
    for t in tickers:
        try:
            r = requests.get("https://feeds.finance.yahoo.com/rss/2.0/headline",
                             params={"s": t, "region": "US", "lang": "en-US"}, headers=_H, timeout=15)
            for title, pub in re.findall(r"<item>.*?<title>(.*?)</title>.*?<pubDate>(.*?)</pubDate>", r.text, re.S):
                ts = pd.Timestamp(pub).timestamp()
                if ts >= cutoff:
                    out[title] = ts
        except Exception:
            pass
    for q in queries:
        try:
            r = requests.get("https://query2.finance.yahoo.com/v1/finance/search",
                             params={"q": q, "quotesCount": 0, "newsCount": 10}, headers=_H, timeout=15)
            for x in r.json().get("news", []):
                if x.get("providerPublishTime", 0) >= cutoff:
                    out[x["title"]] = x["providerPublishTime"]
        except Exception:
            pass
    items = sorted(out.items(), key=lambda kv: -kv[1])
    return [{"title": _unescape(t), "date": time.strftime("%Y-%m-%d", time.gmtime(ts))} for t, ts in items]


def _unescape(s):
    return (s.replace("&amp;", "&").replace("&#39;", "'").replace("&quot;", '"')
             .replace("&lt;", "<").replace("&gt;", ">"))


def _score(title):
    words = re.findall(r"[a-z\-]+", title.lower())
    p = sum(w in POS for w in words)
    n = sum(w in NEG for w in words)
    return 0 if p == n else (1 if p > n else -1)


def sentiment(name):
    heads = _headlines(name)
    for h in heads:
        h["score"] = _score(h["title"])
    scored = [h["score"] for h in heads if h["score"] != 0]
    s = float(np.mean(scored)) if scored else 0.0
    return {"score": s, "n": len(heads), "n_scored": len(scored), "headlines": heads[:8]}


def _clip(v, lo, hi):
    return max(lo, min(hi, v))


def signals(symbol, name, ext_returns, daily_eur):
    """Calcola i segnali per uno strumento. ext_returns: rendimenti mensili
    (storico esteso), daily_eur: prezzi giornalieri in EUR dell'ETF."""
    key = (symbol, name, date.today().isoformat(), len(ext_returns))
    if key in _cache:
        return _cache[key]
    r = ext_returns.dropna()
    lr = np.log1p(r.to_numpy())

    # 1. volatilita' (ultimo mese di sedute vs storica)
    d = daily_eur.pct_change().dropna()
    vol_now = float(d.iloc[-21:].std() * math.sqrt(252)) if len(d) > 30 else None
    vol_long = float(r.std() * math.sqrt(12))
    vol_ratio = _clip(vol_now / vol_long, 0.6, 2.0) if vol_now and vol_long else 1.0

    # 2. momentum 12 mesi rispetto alla media storica dei 12 mesi
    mom12 = float(np.expm1(lr[-12:].sum())) if len(lr) >= 24 else None
    avg12 = float(np.expm1(lr.mean() * 12))
    mom_tilt = _clip(0.15 * (mom12 - avg12), -0.02, 0.02) if mom12 is not None else 0.0

    # 3. valutazione: distanza dal trend log-lineare di lungo periodo
    cum = np.concatenate([[0.0], np.cumsum(lr)])
    t = np.arange(len(cum))
    slope, icpt = np.polyfit(t, cum, 1)
    dev = float(np.expm1(cum[-1] - (slope * t[-1] + icpt)))  # es. +0.25 = 25% sopra trend
    # meta' della distanza si riassorbe in 10 anni
    val_tilt = _clip(-0.5 * math.log1p(dev) / 10, -0.02, 0.02) if len(lr) >= 120 else 0.0

    # 4. notizie
    sent = sentiment(name)
    sent_tilt = _clip(0.01 * sent["score"], -0.01, 0.01) if sent["n_scored"] >= 5 else 0.0

    out = {
        "vol_now": vol_now, "vol_long": vol_long, "vol_ratio": vol_ratio,
        "mom12": mom12, "avg12": avg12, "mom_tilt": mom_tilt,
        "trend_dev": dev, "val_tilt": val_tilt, "trend_years": round(len(lr) / 12, 1),
        "sentiment": sent, "sent_tilt": sent_tilt,
        "tilt_12m": mom_tilt + val_tilt + sent_tilt * 3 / 12,
    }
    _cache[key] = out
    return out


def paths(sig, H):
    """Per ogni mese futuro: fattore volatilita' e spostamento del rendimento
    mensile (in log). Tutto svanisce col tempo."""
    m = np.arange(H)
    # volatilita': torna alla normalita' con emivita 4 mesi
    vol_f = 1 + (sig["vol_ratio"] - 1) * 0.5 ** (m / 4)
    shift = np.zeros(H)
    shift += np.where(m < 12, sig["mom_tilt"], 0.0)
    shift += np.where(m < 120, sig["val_tilt"], 0.0)
    shift += np.where(m < 3, sig["sent_tilt"], 0.0)
    return vol_f, np.log1p(shift) / 12
