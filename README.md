# PAC Simulator

**Open the app: https://poc-suite.github.io/pac-simulator/**

A web app to follow a portfolio and forecast a PAC (monthly savings plan) on real
market history, with Italian taxes. It runs entirely in your browser: your
portfolio is saved only on your device (and in the Excel files you download).

- **Dashboard** — what you have, what you put in and gained, where you could be in N
  years (Monte Carlo on real monthly returns since 1972), past performance of your
  ETFs and stocks, and **My PAC** to change your monthly plan.
- **Holdings** — your products: type an ISIN or a name, the app finds it.
  Excel template (one sheet), export with all the calculations, import.
- **Advanced** — forecast details, exposure (sectors, regions, companies inside ETFs),
  single holdings, market climate, risk analytics, profile comparison.

On a phone: open the link and choose *Add to Home screen*.

## How it works

The browser can't download prices from Yahoo Finance directly, so a script runs
**every night on GitHub Actions** and publishes `docs/data/market.json`, which the
page reads.

```
docs/                 the web app (GitHub Pages)
  index.html, style.css, app.js, charts.js   interface
  engine.js           forecast, taxes, automatic returns, analytics (in the browser)
  backend.js          profiles in browser storage, Excel, profile codes
  data/market.json    market data pack (rebuilt every night)
builder/              the nightly script (Python)
  build_data.py       builds data/market.json
  instruments.txt     extra ISINs to include (besides catalog_seed.json)
.github/workflows/update-data.yml   the nightly job
```

**Add a product to the data pack:** add its ISIN to `builder/instruments.txt`.
The next nightly run includes it (or start the job by hand: *Actions → Update
market data → Run workflow*).

*Simulation tool: past returns do not guarantee future results. Not financial advice.*
