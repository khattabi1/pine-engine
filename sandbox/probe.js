// SPDX-License-Identifier: AGPL-3.0-only
// TEST ONLY. Inlined into the worker by `node scripts/build-sandbox.mjs --probe` (dist/sandbox/frame.probe.html).
// It tries to reach the network from inside the worker; the isolation test checks every try is blocked.
async function probe() {
    var out = {};
    try {
        await fetch('http://127.0.0.1:5199/worker-fetch');
        out.fetch = 'allowed';
    } catch (e) {
        out.fetch = 'blocked ' + e.name;
    }
    try {
        importScripts('http://127.0.0.1:5199/worker-import.js');
        out.importScripts = 'allowed';
    } catch (e) {
        out.importScripts = 'blocked ' + e.name;
    }
    try {
        var ws = new WebSocket('ws://127.0.0.1:5199/worker-ws');
        out.webSocket = await new Promise(function (resolve) {
            ws.onopen = function () { resolve('allowed'); };
            ws.onerror = function () { resolve('blocked error event'); };
            setTimeout(function () { resolve('blocked never opened'); }, 1500);
        });
    } catch (e) {
        out.webSocket = 'blocked ' + e.name;
    }
    return out;
}
