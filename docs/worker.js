"use strict";
/* Runs the heavy maths (engine.js) in the background, so the page stays responsive while it computes. */
importScripts("engine.js" + location.search);
onmessage = async e => {
  const { id, fn, args, url } = e.data;
  try {
    await ENGINE.load(url);
    postMessage({ id, ok: ENGINE[fn](...args) });
  } catch (err) {
    postMessage({ id, err: (err && err.message) || String(err) });
  }
};
