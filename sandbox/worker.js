// SPDX-License-Identifier: AGPL-3.0-only
// Pine engine sandbox worker. It runs inside a blob: Web Worker started by sandbox/frame.html,
// after the PineTS browser bundle (which defines self.PineTSLib). Source: https://github.com/khattabi1/pine-engine
//
// Protocol v2, from the frame (bars are Float64Array columns, moved with a transfer list):
//   { v: 2, type: 'run', id, script, bars: Columns, inputs?, keep? }   keep: a name to extend this run later (replay)
//   { v: 2, type: 'append', id, runId, bars: Columns }                new bars for a kept run; values for them only
//   Columns = { time (open time, ms UTC), open, high, low, close, volume }
//   inputs: keyed by the manifest input id (in_0, in_1, ...)
// Replies (plot arrays moved back):
//   { v: 2, type: 'result', id, manifest, plots: { [key]: Float64Array }, colors: { [key]: (string|null)[] },
//     drawings: { lines, boxes, labels }, ms, from? }      NaN in a plot means na
//   manifest = { title, overlay, inputs, plots: [{ key, title, kind, color, linewidth?, linestyle?, shape?, char?, size?,
//     location?, text? }], fills: [{ key, plot1, plot2, title, color }] }
//   colors[key] is sent only when a plot's colour changes from bar to bar (always for background and barcolor)
//   drawings: x in bar open time (ms), whatever the script's xloc; deleted objects left out
//   { v: 2, type: 'error', id, kind: 'compile' | 'runtime' | 'limit', message, line? }
// ('limit' is the engine's own budget: loop iterations, work units, memory. The frame adds 'timeout'.)
/* global PineTSLib */
(function () {
    'use strict';
    var lib = self.PineTSLib;

    // NaN is na in the Float64Array plots
    function toValue(v) {
        if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
        if (typeof v === 'boolean') return v ? 1 : 0;
        return NaN;
    }

    var KINDS = {
        style_line: 'line', style_linebr: 'line', style_stepline: 'stepline', style_stepline_diamond: 'stepline',
        style_steplinebr: 'stepline', style_histogram: 'histogram', style_columns: 'columns', style_area: 'area',
        style_areabr: 'area', style_circles: 'circles', style_cross: 'cross', hline: 'hline', background: 'background',
        barcolor: 'barcolor', shape: 'shape', char: 'char',
    };
    function plotMeta(key, p) {
        var o = p.options || {};
        var m = { key: key, title: p.title != null ? String(p.title) : key, kind: KINDS[o.style] || 'line', color: o.color != null ? o.color : null };
        ['linewidth', 'linestyle', 'shape', 'char', 'location', 'text', 'size'].forEach(function (k) { if (o[k] != null) m[k] = o[k]; });
        return m;
    }

    // drawing objects with every x as a bar open time (ms)
    function drawingsOf(ctx, store) {
        var out = { lines: [], boxes: [], labels: [] };
        function timeAt(x, xloc) {
            if (xloc === 'bt' || xloc === 'bar_time') return x;
            var i = Math.round(x);
            if (i >= 0 && i < store.length) return store[i].openTime;
            if (i >= store.length && store.length) return store[store.length - 1].openTime + (i - store.length + 1) * stepOf(store);
            return store.length ? store[0].openTime + i * stepOf(store) : NaN;
        }
        function all(key) {
            var p = ctx.plots && ctx.plots[key];
            var data = (p && p.data) || [];
            var seen = new Map();
            for (var i = 0; i < data.length; i++) {
                var v = data[i].value;
                if (!Array.isArray(v)) continue;
                for (var j = 0; j < v.length; j++) if (v[j] && !v[j]._deleted) seen.set(v[j].id != null ? v[j].id : seen.size, v[j]);
            }
            return Array.from(seen.values());
        }
        all('__lines__').forEach(function (l) {
            out.lines.push({ x1: timeAt(l.x1, l.xloc), y1: l.y1, x2: timeAt(l.x2, l.xloc), y2: l.y2, color: l.color, style: l.style, width: l.width, extend: l.extend });
        });
        all('__boxes__').forEach(function (b) {
            out.boxes.push({ left: timeAt(b.left, b.xloc), top: b.top, right: timeAt(b.right, b.xloc), bottom: b.bottom, border_color: b.border_color,
                border_width: b.border_width, border_style: b.border_style, bgcolor: b.bgcolor, text: b.text, text_color: b.text_color, extend: b.extend,
                text_size: b.text_size, text_halign: b.text_halign, text_valign: b.text_valign, text_formatting: b.text_formatting });
        });
        all('__labels__').forEach(function (l) {
            var t = timeAt(l.x, l.xloc);
            var y = l.y;
            if (l.yloc === 'ab' || l.yloc === 'bb' || l.yloc === 'abovebar' || l.yloc === 'belowbar') {
                var bar = null;
                for (var k = store.length - 1; k >= 0; k--) if (store[k].openTime === t) { bar = store[k]; break; }
                if (bar) y = (l.yloc === 'ab' || l.yloc === 'abovebar') ? bar.high : bar.low;
            }
            out.labels.push({ x: t, y: y, text: l.text, style: l.style, color: l.color, textcolor: l.textcolor, size: l.size, yloc: l.yloc, tooltip: l.tooltip,
                textalign: l.textalign, text_formatting: l.text_formatting });
        });
        return out;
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

    // the bar step: the smallest gap between the first bars (weekends and holidays are longer)
    function stepOf(bars) {
        var best = Infinity;
        for (var i = 1; i < Math.min(bars.length, 64); i++) {
            var d = bars[i].openTime - bars[i - 1].openTime;
            if (d > 0 && d < best) best = d;
        }
        return best === Infinity ? 60000 : best;
    }
    function fromColumns(c, step) {
        var n = c && c.time ? c.time.length : 0;
        var out = new Array(n);
        for (var i = 0; i < n; i++) {
            out[i] = { openTime: c.time[i], closeTime: 0, open: c.open[i], high: c.high[i], low: c.low[i], close: c.close[i], volume: c.volume ? c.volume[i] : 0 };
        }
        var s = step || stepOf(out);
        for (var j = 0; j < n; j++) out[j].closeTime = out[j].openTime + s;
        return out;
    }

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
        var colors = {};
        var meta = [];
        var fills = [];
        var entries = Object.entries(ctx.plots || {});
        for (var i = 0; i < entries.length; i++) {
            var key = entries[i][0];
            var p = entries[i][1];
            if (/^__.*__$/.test(key)) continue;
            var o = p.options || {};
            var data = p.data || [];
            var rows;
            if (fromTime == null) rows = data;
            else {
                var byTime = new Map();
                for (var k = data.length - 1; k >= 0 && data[k].time >= fromTime; k--) if (!byTime.has(data[k].time)) byTime.set(data[k].time, data[k]);
                rows = Array.from(byTime.keys()).sort(function (a, b) { return a - b; }).map(function (t) { return byTime.get(t); });
            }
            var base = o.color != null ? o.color : null;
            var cols = new Array(rows.length);
            var varies = o.style === 'background' || o.style === 'barcolor';
            for (var r = 0; r < rows.length; r++) {
                var bc = rows[r].options && rows[r].options.color !== undefined ? rows[r].options.color : base;
                cols[r] = bc == null ? null : String(bc);
                if (cols[r] !== base) varies = true;
            }
            if (varies) colors[key] = cols;
            if (o.style === 'fill') {
                fills.push({ key: key, plot1: o.plot1, plot2: o.plot2, title: p.title != null ? String(p.title) : key, color: base });
                continue;
            }
            var values = new Float64Array(rows.length);
            for (var j = 0; j < rows.length; j++) values[j] = toValue(rows[j].value);
            plots[key] = values;
            meta.push(plotMeta(key, p));
        }
        return { plots: plots, colors: colors, meta: meta, fills: fills };
    }

    function buffers(plots) { return Object.values(plots).map(function (a) { return a.buffer; }); }

    async function run(req) {
        var t0 = performance.now();
        // inputs keyed by id: the engine resolves an override by input id first (in_0, ...)
        var indicator = new lib.Indicator(req.script, req.inputs || undefined);
        var store = fromColumns(req.bars);
        var tf = timeframeOf(store);
        var pine = new lib.PineTS(new MemoryProvider(store, tf), 'CHART', tf);
        var ctx = await pine.run(indicator);
        if (typeof req.keep === 'string') {
            kept.delete(req.keep);
            kept.set(req.keep, { pine: pine, ctx: ctx, store: store });
            if (kept.size > KEEP_MAX) kept.delete(kept.keys().next().value);
        }
        var got = collect(ctx);
        var title = ctx.indicator && (ctx.indicator.title || ctx.indicator.shorttitle);
        return {
            v: 2, type: 'result', id: req.id,
            manifest: { title: title != null ? String(title) : '', overlay: !!(ctx.indicator && ctx.indicator.overlay),
                inputs: indicator.getInputsMeta(), plots: got.meta, fills: got.fills },
            plots: got.plots, colors: got.colors, drawings: drawingsOf(ctx, store), ms: performance.now() - t0,
        };
    }

    async function append(req) {
        var t0 = performance.now();
        var k = kept.get(req.runId);
        if (!k) throw new Error('Unknown run "' + req.runId + '": run the script again with keep.');
        var bars = fromColumns(req.bars, stepOf(k.store));
        if (!bars.length) throw new Error('append needs at least one bar.');
        var last = k.store[k.store.length - 1];
        for (var i = 0; i < bars.length; i++) {
            if (last && bars[i].openTime === last.openTime) k.store[k.store.length - 1] = bars[i];
            else if (!last || bars[i].openTime > last.openTime) k.store.push(bars[i]);
            last = k.store[k.store.length - 1];
        }
        await k.pine.updateTail(k.ctx);
        var got = collect(k.ctx, bars[0].openTime);
        return { v: 2, type: 'result', id: req.id, from: bars[0].openTime, plots: got.plots, colors: got.colors, drawings: drawingsOf(k.ctx, k.store), ms: performance.now() - t0 };
    }

    /*PROBE*/

    self.onmessage = async function (e) {
        var req = e.data;
        if (!req || req.v !== 2) return;
        if (req.type === 'probe' && typeof probe === 'function') {
            self.postMessage({ v: 2, type: 'probe', id: req.id, result: await probe() });
            return;
        }
        if (req.type === 'run' || req.type === 'append') {
            try {
                var out = req.type === 'run' ? await run(req) : await append(req);
                self.postMessage(out, buffers(out.plots));
            } catch (err) {
                var d = describeError(err);
                self.postMessage({ v: 2, type: 'error', id: req.id, kind: d.kind, message: d.message, line: d.line });
            }
        }
    };
})();
