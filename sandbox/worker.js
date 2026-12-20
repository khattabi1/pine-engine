// SPDX-License-Identifier: AGPL-3.0-only
// Pine engine sandbox worker. It runs inside a blob: Web Worker started by sandbox/frame.html,
// after the PineTS browser bundle (which defines self.PineTSLib). Source: https://github.com/khattabi1/pine-engine
//
// Protocol v1, from the frame:
//   { v: 1, type: 'run', id, script, bars, inputs? }
// Replies:
//   { v: 1, type: 'result', id, manifest: { inputs, plots: [{ title, kind }], overlay }, plots: { [key]: (number|null)[] }, drawings: { [kind]: count }, ms }
//   { v: 1, type: 'error', id, kind: 'compile' | 'runtime' | 'limit', message, line? }
// ('limit' is the engine's own budget: loop iterations, work units, memory. The frame adds 'timeout'.)
/* global PineTSLib */
(function () {
    'use strict';
    var lib = self.PineTSLib;

    // the chart breaks lines on null, never on NaN or undefined
    function toValue(v) {
        if (typeof v === 'number') return Number.isFinite(v) ? v : null;
        if (typeof v === 'boolean') return v ? 1 : 0;
        return null;
    }

    function countDrawings(p) {
        var n = 0;
        var data = (p && p.data) || [];
        for (var i = 0; i < data.length; i++) if (Array.isArray(data[i].value)) n += data[i].value.length;
        return n;
    }

    function describeError(err) {
        var message = String((err && err.message) || err);
        var at = /at (\d+):(\d+)/.exec(message);
        var compile = /transpile|Unexpected token|SyntaxError|Parse/i.test(message) || (err && err.name === 'SyntaxError');
        var limit = (err && err.code === 'RESOURCE_LIMIT') || /budget exceeded/i.test(message);
        var out = { kind: limit ? 'limit' : compile ? 'compile' : 'runtime', message: message };
        if (at) out.line = Number(at[1]);
        return out;
    }

    async function run(req) {
        var t0 = performance.now();
        var indicator = new lib.Indicator(req.script, req.inputs || undefined);
        var ctx = await new lib.PineTS(req.bars).run(indicator);
        var plots = {};
        var drawings = {};
        var meta = [];
        var entries = Object.entries(ctx.plots || {});
        for (var i = 0; i < entries.length; i++) {
            var key = entries[i][0];
            var p = entries[i][1];
            if (/^__.*__$/.test(key)) {
                drawings[key.slice(2, -2)] = countDrawings(p);
                continue;
            }
            var data = p.data || [];
            var values = new Array(data.length);
            for (var j = 0; j < data.length; j++) values[j] = toValue(data[j].value);
            plots[key] = values;
            meta.push({ title: p.title != null ? p.title : key, kind: (p.options && p.options.style) || 'line' });
        }
        return {
            v: 1, type: 'result', id: req.id,
            manifest: { inputs: indicator.getInputsMeta(), plots: meta, overlay: !!(ctx.indicator && ctx.indicator.overlay) },
            plots: plots, drawings: drawings, ms: performance.now() - t0,
        };
    }

    /*PROBE*/

    self.onmessage = async function (e) {
        var req = e.data;
        if (!req || req.v !== 1) return;
        if (req.type === 'probe' && typeof probe === 'function') {
            self.postMessage({ v: 1, type: 'probe', id: req.id, result: await probe() });
            return;
        }
        if (req.type === 'run') {
            try {
                self.postMessage(await run(req));
            } catch (err) {
                var d = describeError(err);
                self.postMessage({ v: 1, type: 'error', id: req.id, kind: d.kind, message: d.message, line: d.line });
            }
        }
    };
})();
