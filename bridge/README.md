# Data bridge (Cloudflare Worker)

Browsers are not allowed to read Yahoo Finance or OpenFIGI directly (no CORS), so the
Products page asks this tiny worker to fetch them. It forwards only to those two sites,
only for requests coming from the app's pages, and stores nothing (Cloudflare caches
price histories for 6 hours). It never sees a portfolio: only the ISIN or ticker looked up.

Free plan: 100,000 requests a day; mapping one product takes about 5–10.

## Deploy (once, ~3 minutes, no tools needed)

1. dash.cloudflare.com → **Workers & Pages** → **Create** → **Create Worker** (start from "Hello World").
2. Name it `pac-bridge` → **Deploy**.
3. **Edit code** → replace everything with the content of `worker.js` → **Deploy**.
4. Copy its address (`https://pac-bridge.<your-subdomain>.workers.dev`) and paste it in the app:
   Products page → *Set up the data bridge* → **Save and test**.

To let the app use it for everyone by default, put the address in `DEFAULT_BRIDGE` at the top of `docs/mapper.js`.
