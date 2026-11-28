"use strict";
/* Tiny SVG chart helpers (no external libraries: the app works offline). */

const PALETTE = ["--c1", "--c2", "--c3", "--c4", "--c5", "--c6", "--c7", "--c8"];
const cssVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const colorAt = i => `var(${PALETTE[i % PALETTE.length]})`;

function niceTicks(lo, hi, count) {
  const span = hi - lo || 1;
  const raw = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map(k => k * mag).find(s => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

/**
 * Line/band chart.
 * opts: { labels: [...], series: [{values, color, width, dash, name}], bands: [{lo, hi, fill, opacity}],
 *         hlines: [{y, color, label}], yfmt, xfmt, tip: i => html, minY }
 */
function lineChart(el, opts) {
  const W = el.clientWidth || 800, H = el.clientHeight || 300;
  const m = { l: 64, r: 16, t: 12, b: 28 };
  const n = opts.labels.length;
  if (n < 2) { el.innerHTML = ""; return; }
  const all = [];
  (opts.series || []).forEach(s => all.push(...s.values.filter(v => v !== null)));
  (opts.bands || []).forEach(b => all.push(...b.lo, ...b.hi));
  (opts.hlines || []).forEach(h => all.push(h.y));
  let minY = Math.min(...all), maxY = Math.max(...all);
  if (opts.minY !== undefined) minY = Math.min(opts.minY, minY);
  const pad = (maxY - minY) * 0.06 || 1;
  maxY += pad; if (opts.minY === undefined) minY -= pad;
  const x = i => m.l + (i / (n - 1)) * (W - m.l - m.r);
  const y = v => m.t + (1 - (v - minY) / (maxY - minY)) * (H - m.t - m.b);
  const path = arr => {
    let d = "", pen = false;
    arr.forEach((v, i) => { if (v === null || v === undefined) { pen = false; return; }
      d += (pen ? "L" : "M") + x(i).toFixed(1) + "," + y(v).toFixed(1); pen = true; });
    return d;
  };
  const area = (lo, hi) => "M" + hi.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("L") +
    "L" + lo.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).reverse().join("L") + "Z";
  const ticks = niceTicks(minY, maxY, 5);
  const yfmt = opts.yfmt || (v => v);
  const xfmt = opts.xfmt || (s => s);
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((W - m.l - m.r) / 80))));
  let xt = "";
  for (let i = 0; i < n; i += every) xt += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${xfmt(opts.labels[i])}</text>`;

  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <g class="gridl">${ticks.map(t => `<line x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}"/>`).join("")}</g>
    <g class="axis">${ticks.map(t => `<text x="${m.l - 8}" y="${y(t) + 4}" text-anchor="end">${yfmt(t)}</text>`).join("")}${xt}</g>
    ${(opts.bands || []).map(b => `<path d="${area(b.lo, b.hi)}" fill="${b.fill}" stroke="none" opacity="${b.opacity ?? 1}"/>`).join("")}
    ${(opts.hlines || []).map(h => `<line x1="${m.l}" x2="${W - m.r}" y1="${y(h.y)}" y2="${y(h.y)}" stroke="${h.color}" stroke-width="1.4" stroke-dasharray="2 4"/>
      <text x="${W - m.r - 4}" y="${y(h.y) - 6}" text-anchor="end" fill="${h.color}" stroke="none" font-size="11">${h.label || ""}</text>`).join("")}
    ${(opts.series || []).map(s => `<path d="${path(s.values)}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2}"
      ${s.dash ? `stroke-dasharray="${s.dash}"` : ""} stroke-opacity="${s.opacity ?? 1}"/>`).join("")}
    ${opts.area ? `<path d="${path(opts.area.values)}L${x(n - 1)},${y(minY)}L${x(0)},${y(minY)}Z" fill="${opts.area.fill}" stroke="none"/>` : ""}
    <line class="cur" y1="${m.t}" y2="${H - m.b}" stroke="currentColor" stroke-opacity=".25" visibility="hidden"/>
    <circle class="dotc" r="4" fill="${(opts.series && opts.series[0] && opts.series[0].color) || "var(--accent)"}" stroke="var(--panel)" stroke-width="2" visibility="hidden"/>
    <rect x="${m.l}" y="${m.t}" width="${W - m.l - m.r}" height="${H - m.t - m.b}" fill="transparent" stroke="none" class="hov"/>
  </svg>`;
  if (!opts.tip) return;
  const tip = document.getElementById("tip");
  const svg = el.querySelector("svg"), cur = svg.querySelector(".cur"), dot = svg.querySelector(".dotc");
  const main = opts.series && opts.series[0] ? opts.series[0].values : null;
  svg.querySelector(".hov").addEventListener("mousemove", ev => {
    const r = el.getBoundingClientRect();
    const px = (ev.clientX - r.left) * (W / r.width);
    const i = Math.max(0, Math.min(n - 1, Math.round((px - m.l) / (W - m.l - m.r) * (n - 1))));
    cur.setAttribute("x1", x(i)); cur.setAttribute("x2", x(i)); cur.setAttribute("visibility", "visible");
    if (main && main[i] !== null) { dot.setAttribute("cx", x(i)); dot.setAttribute("cy", y(main[i])); dot.setAttribute("visibility", "visible"); }
    tip.hidden = false;
    tip.innerHTML = opts.tip(i);
    const tx = ev.clientX + 16 + 230 > window.innerWidth ? ev.clientX - 246 : ev.clientX + 16;
    tip.style.left = tx + "px"; tip.style.top = (ev.clientY - 18) + "px";
  });
  svg.querySelector(".hov").addEventListener("mouseleave", () => {
    tip.hidden = true; cur.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden");
  });
}

/** Donut + legend. items: [{name, value, weight}] */
function donut(el, items, centerLabel, centerValue, fmt) {
  const R = 70, r = 46, C = 85;
  let a0 = -Math.PI / 2;
  const tot = items.reduce((s, x) => s + x.value, 0) || 1;
  const arcs = items.map((it, i) => {
    const a1 = a0 + (it.value / tot) * Math.PI * 2;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const p = (ang, rad) => `${(C + rad * Math.cos(ang)).toFixed(2)},${(C + rad * Math.sin(ang)).toFixed(2)}`;
    const d = it.value / tot > 0.9999
      ? `M${C},${C - R}A${R},${R} 0 1 1 ${C - 0.01},${C - R}L${C - 0.01},${C - r}A${r},${r} 0 1 0 ${C},${C - r}Z`
      : `M${p(a0, R)}A${R},${R} 0 ${large} 1 ${p(a1, R)}L${p(a1, r)}A${r},${r} 0 ${large} 0 ${p(a0, r)}Z`;
    a0 = a1;
    return `<path d="${d}" fill="${colorAt(i)}" stroke="var(--panel)" stroke-width="2"><title>${it.name}</title></path>`;
  }).join("");
  el.innerHTML = `<svg viewBox="0 0 170 170">${arcs}
      <text x="85" y="80" text-anchor="middle" class="donut-center">${centerLabel || ""}</text>
      <text x="85" y="101" text-anchor="middle" class="donut-center-v">${centerValue || ""}</text></svg>
    <div class="donut-legend">${items.map((it, i) => `<div><i style="background:${colorAt(i)}"></i><span>${it.name}</span>
      <span class="v">${fmt ? fmt(it.value) : ""}</span><span class="p">${(it.value / tot * 100).toFixed(1)}%</span></div>`).join("")}</div>`;
}

/** Horizontal bars. items: [{name, weight, sub}] */
function bars(el, items, color) {
  const max = Math.max(...items.map(i => i.weight), 0.0001);
  el.innerHTML = items.length ? `<div class="bars">${items.map((it, i) => `<div class="bar-row">
      <span class="lbl" title="${it.name}">${it.name}</span>
      <span class="track"><span class="fill" style="width:${(it.weight / max * 100).toFixed(1)}%;background:${color || colorAt(i)}"></span></span>
      <span class="pct">${(it.weight * 100).toFixed(1)}%</span>
      ${it.sub ? `<span class="sub2">${it.sub}</span>` : ""}</div>`).join("")}</div>`
    : `<p class="muted">No data.</p>`;
}
