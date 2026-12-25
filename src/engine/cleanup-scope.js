'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const cleanup = new AsyncLocalStorage();

// Capture a specific operation, not a shop's most recent token. Abort events
// may run in a different async context from the original browser launch.
function currentOwner() { return cleanup.getStore(); }
function unproven() { currentOwner()?.(false); }
function runOwned(retain, fn) { return cleanup.run(retain, fn, retain); }
module.exports = { currentOwner, unproven, runOwned };
