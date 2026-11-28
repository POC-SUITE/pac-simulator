"""Dati di mercato: risoluzione ISIN -> ticker Yahoo, download dello storico
prezzi (adjclose, quindi dividendi reinvestiti e TER gia' dentro il prezzo),
conversione in EUR e cache locale in SQLite.

Lo storico di ogni strumento viene riscaricato al massimo una volta al giorno:
se oggi e' gia' stato aggiornato si usa la cache, se la rete non va si usa
l'ultima copia salvata.
"""
import io
import json
import os
import re
import sqlite3
import time
from datetime import date, datetime, timezone
from pathlib import Path

import pandas as pd
import requests

APP_NAME = "SimulatorePAC"
DATA_DIR = Path(os.environ.get("LOCALAPPDATA", Path.home())) / APP_NAME
DATA_DIR.mkdir(parents=True, exist_ok=True)
DB_PATH = DATA_DIR / "market.db"
# month-end frequency: "ME" on pandas >= 2.2 (desktop), "M" on older pandas (Android build)
ME = "ME" if tuple(int(x) for x in pd.__version__.split(".")[:2]) >= (2, 2) else "M"

_HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
_SEARCH_URL = "https://query2.finance.yahoo.com/v1/finance/search"
_CHART_URL = "https://query2.finance.yahoo.com/v8/finance/chart/{}"
_ISIN_RE = re.compile(r"^[A-Z]{2}[A-Z0-9]{9}[0-9]$")
# Borse in EUR da provare quando Yahoo restituisce solo la quotazione in
# USD/GBP (es. IWDA.L): stesso ticker base, suffisso europeo.
_EUR_SUFFIXES = [".MI", ".DE", ".AS", ".PA"]


def _conn():
    c = sqlite3.connect(DB_PATH)
    c.execute(
        "CREATE TABLE IF NOT EXISTS instruments (key TEXT PRIMARY KEY, "
        "symbol TEXT, name TEXT, currency TEXT, resolved_at TEXT)"
    )
    c.execute(
        "CREATE TABLE IF NOT EXISTS prices (symbol TEXT, d TEXT, close REAL, "
        "PRIMARY KEY (symbol, d))"
    )
    c.execute(
        "CREATE TABLE IF NOT EXISTS fetches (symbol TEXT PRIMARY KEY, "
        "fetched_on TEXT, currency TEXT, name TEXT)"
    )
    c.execute("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)")
    try:  # colonna aggiunta dopo: tipo Yahoo (ETF, EQUITY, CRYPTOCURRENCY, ...)
        c.execute("ALTER TABLE instruments ADD COLUMN qtype TEXT")
    except sqlite3.OperationalError:
        pass
    return c


def kv_get(key, default=None):
    with _conn() as c:
        row = c.execute("SELECT v FROM kv WHERE k=?", (key,)).fetchone()
    return json.loads(row[0]) if row else default


def kv_set(key, value):
    with _conn() as c:
        c.execute("REPLACE INTO kv (k, v) VALUES (?, ?)", (key, json.dumps(value)))


def is_isin(text):
    return bool(_ISIN_RE.match((text or "").strip().upper()))


def clean(s):
    """Data-quality guard: Yahoo's dividend-adjusted prices are sometimes broken
    in old data (e.g. negative prices for Credito Emiliano before 2002). Keep only
    the history after the last impossible point (price <= 0 or a one-day move
    beyond -90% / +400%)."""
    if s is None or s.empty:
        return s
    bad = s.index[s <= 0]
    r = s.pct_change()
    bad = bad.union(r.index[(r < -0.9) | (r > 4)])
    if len(bad):
        s = s[s.index > bad.max()]
    return s


def _chart(symbol):
    """Scarica lo storico giornaliero completo. Ritorna (serie, meta) o None."""
    r = requests.get(
        _CHART_URL.format(symbol),
        params={"period1": 0, "period2": int(time.time()), "interval": "1d",
                "events": "div,split"},
        headers=_HEADERS, timeout=25,
    )
    if r.status_code != 200:
        return None
    res = (r.json().get("chart") or {}).get("result")
    if not res:
        return None
    res = res[0]
    ts = res.get("timestamp") or []
    ind = res.get("indicators", {})
    closes = (ind.get("adjclose") or [{}])[0].get("adjclose") \
        or (ind.get("quote") or [{}])[0].get("close")
    if not ts or not closes:
        return None
    idx = pd.to_datetime(ts, unit="s", utc=True).tz_convert(None).normalize()
    s = pd.Series(closes, index=idx, dtype="float64").dropna()
    s = clean(s[~s.index.duplicated(keep="last")])
    meta = res.get("meta", {})
    return s, {"currency": meta.get("currency"), "type": meta.get("instrumentType"),
               "name": meta.get("longName") or meta.get("shortName") or symbol}


# Codici borsa OpenFIGI -> suffisso Yahoo, in ordine di preferenza (prima EUR).
_FIGI_EXCH = [("IM", ".MI"), ("GY", ".DE"), ("GR", ".DE"), ("NA", ".AS"),
              ("FP", ".PA"), ("LN", ".L"), ("SW", ".SW"), ("US", "")]


def _figi_candidates(isin):
    """Ticker Yahoo plausibili per un ISIN, ricavati da OpenFIGI (gratuito)."""
    try:
        r = requests.post("https://api.openfigi.com/v3/mapping",
                          json=[{"idType": "ID_ISIN", "idValue": isin}], timeout=20)
        rows = (r.json() or [{}])[0].get("data", []) if r.status_code == 200 else []
    except (requests.RequestException, ValueError):
        return []
    out = []
    for code, suf in _FIGI_EXCH:
        for d in rows:
            if d.get("exchCode") == code and d.get("ticker"):
                sym = d["ticker"].replace("/", "-") + suf
                if sym not in out:
                    out.append(sym)
    return out


def _fred_csv(series_id):
    for attempt in range(2):
        try:
            r = requests.get("https://fred.stlouisfed.org/graph/fredgraph.csv",
                             params={"id": series_id}, headers=_HEADERS, timeout=25)
            if r.status_code == 200 and "," in r.text[:200]:
                df = pd.read_csv(io.StringIO(r.text))
                s = pd.Series(pd.to_numeric(df.iloc[:, 1], errors="coerce").values,
                              index=pd.to_datetime(df.iloc[:, 0])).dropna()
                if len(s):
                    return s
        except (requests.RequestException, ValueError):
            pass
        time.sleep(3 * (attempt + 1))
    return None


def _ecb(key):
    """Series from the ECB data portal (CSV, no key)."""
    r = requests.get(f"https://data-api.ecb.europa.eu/service/data/{key}",
                     params={"format": "csvdata"}, headers=_HEADERS, timeout=60)
    df = pd.read_csv(io.StringIO(r.text))
    return pd.Series(pd.to_numeric(df["OBS_VALUE"], errors="coerce").values,
                     index=pd.to_datetime(df["TIME_PERIOD"])).dropna()


def _eurostat_hicp_index():
    r = requests.get("https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/prc_hicp_midx",
                     params={"geo": "EA", "coicop": "CP00", "unit": "I15"}, headers=_HEADERS, timeout=60)
    j = r.json()
    inv = {i: k for k, i in j["dimension"]["time"]["category"]["index"].items()}
    vals = {pd.Timestamp(inv[int(k)] + "-01"): v for k, v in j["value"].items()}
    return pd.Series(vals).sort_index()


def _yahoo_close(symbol):
    got = _chart(symbol)
    return got[0] if got else None


_STATIC = Path(__file__).resolve().parent / "static"
# FRED is not always reachable from cloud servers (e.g. GitHub Actions): official alternatives
_FALLBACK = {
    "DEXUSEU": lambda: _ecb("EXR/D.USD.EUR.SP00.A"),                       # USD per EUR, daily
    "ECBDFR": lambda: _ecb("FM/D.U2.EUR.4F.KR.DFR.LEV"),                   # ECB deposit rate, %
    "IRLTLT01DEM156N": lambda: _ecb("IRS/M.DE.L.L40.CI.0000.EUR.N.Z"),     # German long-term yield, %
    "DGS30": lambda: _yahoo_close("^TYX"),                                 # US 30-year yield, %
    "CP0000EZ19M086NEST": _eurostat_hicp_index,                            # euro-area price index
    "EXGEUS": lambda: pd.read_csv(_STATIC / "EXGEUS.csv", index_col=0, parse_dates=True).iloc[:, 0],  # D-Mark (fixed)
}


def _fred(series_id):
    """Series from the Federal Reserve (FRED); official fallbacks if FRED doesn't answer."""
    s = _fred_csv(series_id)
    if s is None and series_id in _FALLBACK:
        try:
            s = _FALLBACK[series_id]()
            print(f"  FRED {series_id} unavailable: used the fallback source")
        except Exception as e:
            print(f"  FRED {series_id} and its fallback failed: {e}")
            s = None
    return (s.dropna(), {"currency": None, "name": series_id}) if s is not None and len(s) else None


def usd_per_eur_monthly():
    """Dollari per 1 euro a fine mese dal 1971: dal 1999 il cambio EUR/USD
    ufficiale, prima il marco tedesco convertito al cambio fisso 1,95583."""
    eur, _, _ = raw_history("FRED:DEXUSEU")
    dem, _, _ = raw_history("FRED:EXGEUS")  # marchi per 1 dollaro (media mensile)
    pre = (1.95583 / dem).resample(ME).last()
    post = eur.resample(ME).last()
    return pd.concat([pre[pre.index < post.index[0]], post]).dropna()


def _norm(name):
    return re.sub(r"[^a-z0-9]", "", (name or "").lower())[:22]


def resolve(query):
    """ISIN o ticker -> {symbol, name, currency}. Preferisce quotazioni in EUR."""
    q = (query or "").strip().upper()
    if not q:
        raise ValueError("Empty ISIN")
    with _conn() as c:
        row = c.execute("SELECT symbol, name, currency, qtype FROM instruments WHERE key=?",
                        (q,)).fetchone()
    if row:
        return {"symbol": row[0], "name": row[1], "currency": row[2], "type": row[3], "query": q}

    if is_isin(q):
        r = requests.get(_SEARCH_URL, params={"q": q, "quotesCount": 10, "newsCount": 0},
                         headers=_HEADERS, timeout=20)
        quotes = [x for x in r.json().get("quotes", []) if x.get("symbol")]
        # borse EUR piu' liquide prima (una quotazione poco scambiata, es. .LU,
        # ha prezzi "fermi" che falsano la volatilita')
        def _rank(x):
            sym = x["symbol"]
            return next((i for i, s in enumerate(_EUR_SUFFIXES) if sym.endswith(s)),
                        len(_EUR_SUFFIXES))
        quotes.sort(key=_rank)
        known = {x["symbol"] for x in quotes}
        quotes += [{"symbol": s} for s in _figi_candidates(q) if s not in known]
        if not quotes:
            raise ValueError(f"No instrument found for {q}")
    else:
        quotes = [{"symbol": q, "longname": q}]

    best = None
    if is_isin(q) and q.startswith("US"):
        # azioni USA: la quotazione principale (es. AMZN) ha lo storico piu' lungo
        for cand in [x for x in quotes if "." not in x["symbol"] and "-" not in x["symbol"]][:2]:
            got = _chart(cand["symbol"])
            if got:
                best = {"symbol": cand["symbol"], "name": got[1]["name"],
                        "currency": got[1]["currency"], "type": got[1]["type"]}
                quotes = []
                break
    for cand in quotes:
        got = _chart(cand["symbol"])
        if not got:
            continue
        _, meta = got
        info = {"symbol": cand["symbol"], "name": meta["name"], "currency": meta["currency"],
                "type": meta["type"]}
        if meta["currency"] == "EUR":
            best = info
            break
        best = best or info
        if "longname" not in cand:  # candidato OpenFIGI: borsa gia' specifica
            continue
        # Stesso ticker su una borsa in EUR, solo se il nome coincide (evita
        # di prendere uno strumento diverso con lo stesso ticker base).
        base = cand["symbol"].split(".")[0]
        for suf in _EUR_SUFFIXES:
            alt = _chart(base + suf)
            if alt and alt[1]["currency"] == "EUR" and _norm(alt[1]["name"]) == _norm(meta["name"]):
                best = {"symbol": base + suf, "name": alt[1]["name"], "currency": "EUR",
                        "type": alt[1]["type"]}
                break
        if best and best["currency"] == "EUR":
            break
    if not best:
        raise ValueError(f"No price history available for {q}")

    with _conn() as c:
        c.execute("REPLACE INTO instruments (key, symbol, name, currency, resolved_at, qtype) "
                  "VALUES (?,?,?,?,?,?)",
                  (q, best["symbol"], best["name"], best["currency"],
                   datetime.now(timezone.utc).isoformat(), best.get("type")))
    best["query"] = q
    return best


def _cached(symbol):
    with _conn() as c:
        rows = c.execute("SELECT d, close FROM prices WHERE symbol=? ORDER BY d",
                         (symbol,)).fetchall()
    if not rows:
        return None
    s = pd.Series([r[1] for r in rows], index=pd.to_datetime([r[0] for r in rows]))
    return s if symbol.startswith("FRED:") else clean(s)  # FRED rates can be legitimately <= 0


def raw_history(symbol):
    """Storico giornaliero nella valuta di quotazione, aggiornato 1 volta/giorno."""
    today = date.today().isoformat()
    with _conn() as c:
        f = c.execute("SELECT fetched_on, currency FROM fetches WHERE symbol=?",
                      (symbol,)).fetchone()
    if f and f[0] == today:
        s = _cached(symbol)
        if s is not None:
            return s, f[1], False
    try:
        got = _fred(symbol[5:]) if symbol.startswith("FRED:") else _chart(symbol)
    except (requests.RequestException, ValueError):
        got = None
    if got:
        s, meta = got
        with _conn() as c:
            c.execute("DELETE FROM prices WHERE symbol=?", (symbol,))
            c.executemany("INSERT INTO prices VALUES (?,?,?)",
                          [(symbol, d.strftime("%Y-%m-%d"), float(v)) for d, v in s.items()])
            c.execute("REPLACE INTO fetches VALUES (?,?,?,?)",
                      (symbol, today, meta["currency"], meta["name"]))
        return s, meta["currency"], True
    s = _cached(symbol)
    if s is None:
        raise ValueError(f"Cannot download {symbol} and no cached copy")
    return s, (f[1] if f else None), False


def eur_history(symbol):
    """Storico giornaliero in EUR (converte con il cambio storico se serve)."""
    s, cur, fresh = raw_history(symbol)
    if cur in (None, "EUR"):
        return s, fresh
    factor = 1.0
    if cur in ("GBp", "GBX"):
        cur, factor = "GBP", 0.01
    fx, _, _ = raw_history(f"EUR{cur}=X")  # unita' di valuta per 1 EUR
    fx = fx.reindex(s.index.union(fx.index)).ffill().reindex(s.index)
    out = (s * factor / fx).dropna()
    return out, fresh


def monthly_returns(symbol):
    """Rendimenti mensili in EUR sui soli mesi completi."""
    s, fresh = eur_history(symbol)
    m = s.resample(ME).last()
    today = pd.Timestamp(date.today())
    if len(m) and m.index[-1] > today:
        m = m.iloc[:-1]  # mese in corso non ancora chiuso
    r = m.pct_change().dropna()
    return r, s, fresh
