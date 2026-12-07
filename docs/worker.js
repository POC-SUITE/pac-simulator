"use strict";
/* Runs the heavy maths (engine.js) in the background, so the page stays responsive while it computes. */
importScripts("engine.js" + location.search);
onmessage = async e => {
  const { id, fn, args, url, custom } = e.data;
  try {
    if (custom) ENGINE.setCustom(custom);       // products mapped in the browser
    await ENGINE.load(url);
    postMessage({ id, ok: ENGINE[fn](...args) });
  } catch (err) {
    postMessage({ id, err: (err && err.message) || String(err) });
  }
};
