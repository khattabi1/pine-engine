// SPDX-License-Identifier: AGPL-3.0-only
// Pine engine sandbox worker. It runs inside a blob: Web Worker started by sandbox/frame.html,
// after the PineTS browser bundle (which defines self.PineTSLib). Source: https://github.com/khattabi1/pine-engine
//
// Protocol v1, from the frame:
//   { v: 1, type: 'run', id, script, bars, inputs?, keep? }   keep: a name to extend this run later (replay)
//   { v: 1, type: 'append', id, runId, bars }               new bars for a kept run; the reply holds values for them only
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

    // Every run reads its bars from this in-memory provider: the engine then knows the chart timeframe,
    // request.security gets higher timeframes built from the chart bars (UTC days, weeks from Monday, calendar
    // months), and a kept run can take new bars with only those computed (PineTS updateTail). A lower timeframe
    // than the chart has no data here: the script sees na.
    var MINUTE = 60000;
    function minutesOf(tf) {
        var s = String(tf).toUpperCase();
        if (/^\d+$/.test(s)) return Number(s);
        var m = /^(\d*)([SDWM])$/.exec(s);
        if (!m) return NaN;
        var n = m[1] ? Number(m[1]) : 1;
        return m[2] === 'S' ? n / 60 : m[2] === 'D' ? n * 1440 : m[2] === 'W' ? n * 10080 : n * 43200;
    }
    function periodStart(t, tf) {
        var s = String(tf).toUpperCase();
        var d = new Date(t);
        if (/^\d*M$/.test(s)) return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
        if (/^\d*W$/.test(s)) return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * 1440 * MINUTE;
        var ms = minutesOf(s) * MINUTE;
        return Math.floor(t / ms) * ms;
    }
    function periodEnd(start, tf) {
        var s = String(tf).toUpperCase();
        if (/^\d*M$/.test(s)) { var d = new Date(start); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); }
        return start + minutesOf(s) * MINUTE;
    }
    function aggregate(bars, tf) {
        var out = [];
        var cur = null;
        for (var i = 0; i < bars.length; i++) {
            var b = bars[i];
            var start = periodStart(b.openTime, tf);
            if (!cur || cur.openTime !== start) {
                cur = { openTime: start, closeTime: periodEnd(start, tf), open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0 };
                out.push(cur);
            } else {
                if (b.high > cur.high) cur.high = b.high;
                if (b.low < cur.low) cur.low = b.low;
                cur.close = b.close;
                cur.volume += b.volume || 0;
            }
        }
        return out;
    }

    function MemoryProvider(store, chartTf) { this.store = store; this.chartTf = chartTf; }
    MemoryProvider.prototype.configure = function () {};
    MemoryProvider.prototype.getSymbolInfo = async function (t) {
        return { ticker: t, tickerid: t, description: t, timezone: 'UTC', session: '24x7', type: 'cfd', currency: '', basecurrency: '', mintick: 0.01, pricescale: 100, minmove: 1 };
    };
    MemoryProvider.prototype.getMarketData = async function (t, tf, limit, sDate, eDate) {
        var src = this.store;
        if (tf != null && String(tf) !== String(this.chartTf)) {
            var want = minutesOf(tf), have = minutesOf(this.chartTf);
            if (!(want > have)) return [];
            src = aggregate(this.store, tf);
        }
        var out = [];
        for (var i = 0; i < src.length; i++) {
            var b = src[i];
            if ((sDate == null || b.openTime >= sDate) && (eDate == null || b.openTime <= eDate)) out.push(Object.assign({}, b));
        }
        return limit ? out.slice(-limit) : out;
    };

    function timeframeOf(bars) {
        var b = bars[0];
        var min = b && b.closeTime ? Math.round((b.closeTime - b.openTime) / 60000) : 1;
        if (min >= 1440 * 7) return 'W';
        if (min >= 1440) return 'D';
        return String(Math.max(1, min));
    }

    var KEEP_MAX = 8;
    var kept = new Map(); // keep name -> { pine, ctx, store }

    // plot values for bars from fromTime on. After an append PineTS runs the last bar again and adds a second
    // entry for it: the last entry for each time wins.
    function collect(ctx, fromTime) {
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
            var values;
            if (fromTime == null) {
                values = new Array(data.length);
                for (var j = 0; j < data.length; j++) values[j] = toValue(data[j].value);
            } else {
                var byTime = new Map();
                for (var k = data.length - 1; k >= 0 && data[k].time >= fromTime; k--) {
                    if (!byTime.has(data[k].time)) byTime.set(data[k].time, toValue(data[k].value));
                }
                values = Array.from(byTime.keys()).sort(function (a, b) { return a - b; }).map(function (t) { return byTime.get(t); });
            }
            plots[key] = values;
            meta.push({ title: p.title != null ? p.title : key, kind: (p.options && p.options.style) || 'line' });
        }
        return { plots: plots, drawings: drawings, meta: meta };
    }

    async function run(req) {
        var t0 = performance.now();
        var indicator = new lib.Indicator(req.script, req.inputs || undefined);
        var store = typeof req.keep === 'string' ? req.bars.slice() : req.bars;
        var tf = timeframeOf(store);
        var pine = new lib.PineTS(new MemoryProvider(store, tf), 'CHART', tf);
        var ctx = await pine.run(indicator);
        if (typeof req.keep === 'string') {
            kept.delete(req.keep);
            kept.set(req.keep, { pine: pine, ctx: ctx, store: store });
            if (kept.size > KEEP_MAX) kept.delete(kept.keys().next().value);
        }
        var got = collect(ctx);
        var plots = got.plots;
        var drawings = got.drawings;
        var meta = got.meta;
        return {
            v: 1, type: 'result', id: req.id,
            manifest: { inputs: indicator.getInputsMeta(), plots: meta, overlay: !!(ctx.indicator && ctx.indicator.overlay) },
            plots: plots, drawings: drawings, ms: performance.now() - t0,
        };
    }

    async function append(req) {
        var t0 = performance.now();
        var k = kept.get(req.runId);
        if (!k) throw new Error('Unknown run "' + req.runId + '": run the script again with keep.');
        var bars = req.bars || [];
        if (!bars.length) throw new Error('append needs at least one bar.');
        var last = k.store[k.store.length - 1];
        for (var i = 0; i < bars.length; i++) {
            if (last && bars[i].openTime === last.openTime) k.store[k.store.length - 1] = bars[i];
            else if (!last || bars[i].openTime > last.openTime) k.store.push(bars[i]);
            last = k.store[k.store.length - 1];
        }
        await k.pine.updateTail(k.ctx);
        var got = collect(k.ctx, bars[0].openTime);
        return { v: 1, type: 'result', id: req.id, from: bars[0].openTime, plots: got.plots, drawings: got.drawings, ms: performance.now() - t0 };
    }

    /*PROBE*/

    self.onmessage = async function (e) {
        var req = e.data;
        if (!req || req.v !== 1) return;
        if (req.type === 'probe' && typeof probe === 'function') {
            self.postMessage({ v: 1, type: 'probe', id: req.id, result: await probe() });
            return;
        }
        if (req.type === 'run' || req.type === 'append') {
            try {
                self.postMessage(req.type === 'run' ? await run(req) : await append(req));
            } catch (err) {
                var d = describeError(err);
                self.postMessage({ v: 1, type: 'error', id: req.id, kind: d.kind, message: d.message, line: d.line });
            }
        }
    };
})();
