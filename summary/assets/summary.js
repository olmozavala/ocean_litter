/*
 * PULSE AI project summary: declarative Plotly charts, theme switch, TOC.
 *
 * A chart is a <div class="viz" data-chart="TYPE" data-source="STEM"> whose
 * data live in <script type="application/json" id="data-STEM"> (inlined by
 * build_summary.py from summary/data/STEM.json). Optional attributes:
 *   data-key      dot path inside the JSON (e.g. "results.pred_vs_obs")
 *   data-title    bold title above the chart
 *   data-caption  one or two sentences below the chart
 *   data-options  JSON object with chart-specific options
 * Chart types and their data schemas are documented in
 * references/chart-schemas.md of the pulse-ai-project-summary skill.
 */
(function () {
  "use strict";

  var script = document.currentScript;
  var THEME_KEY = (script && script.getAttribute("data-theme-key")) || "pulse-summary-theme";
  var root = document.documentElement;
  var renderers = [];
  var dataCache = {};

  // ------------------------------------------------------------------ utils
  function css(name) {
    return getComputedStyle(root).getPropertyValue(name).trim();
  }

  function colors() {
    return {
      text: css("--text-primary"),
      text2: css("--text-secondary"),
      muted: css("--text-muted"),
      grid: css("--grid-color"),
      border: css("--border-color"),
      surface: css("--surface-color"),
      land: css("--land-color"),
      series: [css("--series-1"), css("--series-2"), css("--series-3")],
      divNeg: css("--div-neg"),
      divMid: css("--div-mid"),
      divPos: css("--div-pos"),
      seqLo: css("--seq-lo"),
      seqHi: css("--seq-hi"),
    };
  }

  // Chart text follows the page's text-size slider (root font size relative to 16px).
  function fontScale() {
    return parseFloat(getComputedStyle(root).fontSize) / 16 || 1;
  }

  function fs(px) {
    return Math.round(px * fontScale() * 10) / 10;
  }

  function fmt(v) {
    if (v === null || v === undefined || (typeof v === "number" && !isFinite(v))) return "–";
    if (typeof v !== "number") return String(v);
    var a = Math.abs(v);
    if (a !== 0 && (a >= 1e5 || a < 1e-3)) return v.toExponential(2);
    if (Number.isInteger(v)) return v.toLocaleString("en-US");
    return Number(v.toPrecision(4)).toString();
  }

  function getData(source, key) {
    if (!(source in dataCache)) {
      var node = document.getElementById("data-" + source);
      if (!node) throw new Error("No inline data with id data-" + source);
      dataCache[source] = JSON.parse(node.textContent);
    }
    var out = dataCache[source];
    if (key) {
      key.split(".").forEach(function (k) {
        if (out === undefined || out === null || !(k in out)) throw new Error("Missing key " + key + " in " + source);
        out = out[k];
      });
    }
    return out;
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function finite(arr) {
    return arr.filter(function (v) { return typeof v === "number" && isFinite(v); });
  }

  function quantile(arr, q) {
    var s = finite(arr).slice().sort(function (a, b) { return a - b; });
    if (!s.length) return NaN;
    var pos = (s.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
    return s[lo] + (s[hi] - s[lo]) * (pos - lo);
  }

  function baseLayout(c, extra) {
    var axis = {
      gridcolor: c.grid, linecolor: c.border, zeroline: false, ticks: "outside",
      tickcolor: c.border, tickfont: { color: c.text2, size: fs(11) },
      title: { font: { color: c.text2, size: fs(12) } }, automargin: true,
    };
    var layout = {
      font: { family: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif", color: c.text, size: fs(12) },
      paper_bgcolor: "rgba(0,0,0,0)",
      plot_bgcolor: "rgba(0,0,0,0)",
      margin: { l: 56, r: 16, t: 34, b: 44 },
      xaxis: JSON.parse(JSON.stringify(axis)),
      yaxis: JSON.parse(JSON.stringify(axis)),
      hoverlabel: { bgcolor: c.surface, bordercolor: c.border, font: { color: c.text, size: fs(12) } },
      legend: { orientation: "h", x: 0, y: 1.02, yanchor: "bottom", font: { color: c.text2, size: fs(12) } },
      showlegend: false,
    };
    return deepMerge(layout, extra || {});
  }

  function deepMerge(a, b) {
    Object.keys(b).forEach(function (k) {
      if (b[k] && typeof b[k] === "object" && !Array.isArray(b[k]) && a[k] && typeof a[k] === "object") {
        deepMerge(a[k], b[k]);
      } else {
        a[k] = b[k];
      }
    });
    return a;
  }

  // Charts follow the window width through one debounced handler (end of file), not
  // Plotly's per-chart responsive listeners, so a burst of resize events (embedded
  // browsers, dragged panes) redraws each chart once instead of on every event.
  var PLOT_CONFIG = {
    responsive: false,
    displaylogo: false,
    scrollZoom: false,
    modeBarButtonsToRemove: ["lasso2d", "select2d", "toggleSpikelines"],
  };

  // Theme switches update charts in place; a text-size change redraws them from
  // scratch so Plotly measures the resized containers in a single pass.
  var freshDraw = false;

  function draw(div, traces, layout, config) {
    return freshDraw ? Plotly.newPlot(div, traces, layout, config) : Plotly.react(div, traces, layout, config);
  }

  function panel(container, cls) {
    var div = el("div", "viz-panel" + (cls ? " " + cls : ""));
    container.appendChild(div);
    return div;
  }

  // Renderers run after every panel exists, so CSS grids have their final
  // column widths when Plotly measures the containers.
  // Each renderer remembers the .viz box it draws into. A chart inside a hidden
  // section tab has no width to measure, so it is marked stale and drawn when its
  // tab is shown (renderStale).
  var currentBox = null;
  function register(fn) {
    renderers.push({ fn: fn, box: currentBox, stale: true });
  }
  function isShown(box) {
    return !box || box.offsetParent !== null;
  }
  // Maps keep their aspect ratio, so their panel height follows the panel width. fit()
  // sets that height; it runs before each draw and again on width changes (resize handler).
  var fitters = [];
  function keepAspect(div, fit) {
    fitters.push({ div: div, fit: fit });
    return fit;
  }

  function runRenderer(r) {
    r.stale = false;
    try { return r.fn(); } catch (err) { if (window.console) console.error(err); return null; }
  }
  function renderAll() {
    return Promise.all(renderers.map(function (r) {
      if (!isShown(r.box)) { r.stale = true; return null; }
      return runRenderer(r);
    }));
  }
  // Draw the charts that became visible. They are drawn from scratch: the container
  // may have changed size, theme or text scale while it was hidden.
  function renderStale() {
    var todo = renderers.filter(function (r) { return r.stale && isShown(r.box); });
    if (!todo.length || !window.Plotly) return Promise.resolve();
    var was = freshDraw;
    freshDraw = true;
    var done = function () { freshDraw = was; };
    return Promise.all(todo.map(runRenderer)).then(done, done);
  }

  function axisTitle(text) {
    return { title: { text: text || "" } };
  }

  function htmlTable(columns, rows, numeric) {
    // Columns whose cells are all numbers (or null) are right-aligned, header included.
    numeric = numeric || columns.map(function (_, i) {
      return rows.length > 0 && rows.every(function (r) { return r[i] === null || typeof r[i] === "number"; });
    });
    var wrap = el("div", "table-wrap");
    var table = el("table");
    var thead = el("thead"), tr = el("tr");
    columns.forEach(function (col, i) {
      var th = el("th", numeric && numeric[i] ? "num" : "", col);
      tr.appendChild(th);
    });
    thead.appendChild(tr);
    table.appendChild(thead);
    var tbody = el("tbody");
    rows.forEach(function (row) {
      var r = el("tr");
      row.forEach(function (cell, i) {
        var isNum = typeof cell === "number";
        var td = el("td", isNum || (numeric && numeric[i]) ? "num" : "");
        if (typeof cell === "string" && /<[a-z][\s\S]*>/i.test(cell)) td.innerHTML = cell;
        else td.textContent = isNum ? fmt(cell) : cell;
        r.appendChild(td);
      });
      tbody.appendChild(r);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  function dataTableDetails(columns, rows) {
    var d = el("details");
    d.appendChild(el("summary", "", "Show data table"));
    d.appendChild(htmlTable(columns, rows));
    return d;
  }

  // ----------------------------------------------------------------- charts
  var CHARTS = {};

  /* Training and validation curves, one small multiple per metric.
     data: {epochs: [...], series: {loss: [...], val_loss: [...], ...},
            best_epoch?: n, monitor?: "val_loss"}
     options: {metrics?: ["loss", "mae"], labels?: {loss: "Loss"}, log?: ["loss"]} */
  CHARTS["training-curves"] = function (box, data, opts) {
    var series = data.series || {};
    var metrics = opts.metrics || Object.keys(series).filter(function (k) {
      return k.indexOf("val_") !== 0;
    });
    var labels = opts.labels || {};
    var logAxes = opts.log || [];
    var legend = el("div", "viz-legend");
    [["Training", "--series-1", ""], ["Validation", "--series-2", "dot"]].forEach(function (item) {
      var s = el("span");
      var sw = el("i", item[2]);
      sw.style.borderTopColor = "var(" + item[1] + ")";
      s.appendChild(sw);
      s.appendChild(document.createTextNode(item[0]));
      legend.appendChild(s);
    });
    box.appendChild(legend);
    var grid = el("div", "viz-multiples");
    box.appendChild(grid);
    metrics.forEach(function (m) {
      var div = panel(grid);
      register(function () {
        var c = colors();
        var traces = [];
        var pairs = [[m, "Training", c.series[0], "solid"], ["val_" + m, "Validation", c.series[1], "dot"]];
        pairs.forEach(function (p) {
          if (!series[p[0]]) return;
          traces.push({
            x: data.epochs, y: series[p[0]], name: p[1], type: "scatter", mode: "lines+markers",
            line: { color: p[2], width: 2, dash: p[3] },
            marker: { size: data.epochs.length > 40 ? 4 : 7, color: p[2], line: { color: c.surface, width: 1 } },
            hovertemplate: p[1] + ": %{y:.4g}<extra></extra>",
          });
        });
        var shapes = [], annotations = [];
        if (data.best_epoch) {
          shapes.push({
            type: "line", xref: "x", yref: "paper", x0: data.best_epoch, x1: data.best_epoch, y0: 0, y1: 1,
            line: { color: c.muted, width: 1, dash: "dash" },
          });
          annotations.push({
            x: data.best_epoch, y: 1, xref: "x", yref: "paper", yanchor: "bottom", showarrow: false,
            text: "best", font: { size: fs(10), color: c.muted },
          });
        }
        var layout = baseLayout(c, {
          title: { text: labels[m] || m, font: { size: fs(13), color: c.text }, x: 0.02, y: 0.97 },
          xaxis: axisTitle("Epoch"),
          yaxis: { type: logAxes.indexOf(m) >= 0 ? "log" : "linear" },
          hovermode: "x unified",
          margin: { t: 40 },
          shapes: shapes,
          annotations: annotations,
        });
        return draw(div, traces, layout, PLOT_CONFIG);
      });
    });
    var keys = Object.keys(series);
    var rows = data.epochs.map(function (e, i) {
      return [e].concat(keys.map(function (k) { return series[k][i]; }));
    });
    box.appendChild(dataTableDetails(["epoch"].concat(keys), rows));
  };

  /* Scatter of predicted against observed values, optional 1:1 line.
     data: {groups: [{name, x: [...], y: [...], text?: [...]}], xlabel, ylabel,
            identity?: true} — at most three groups. */
  CHARTS["scatter"] = function (box, data, opts) {
    // With an identity line both axes share one scale, so the panel is square.
    var div = panel(box, data.identity !== false ? "square" : opts.height || "tall");
    register(function () {
      var c = colors();
      var all = [];
      var traces = data.groups.slice(0, 3).map(function (g, i) {
        all = all.concat(finite(g.x), finite(g.y));
        return {
          x: g.x, y: g.y, text: g.text, name: g.name, type: "scattergl", mode: "markers",
          marker: { size: 8, color: c.series[i], opacity: 0.7, line: { color: c.surface, width: 1 } },
          hovertemplate: "<b>" + g.name + "</b><br>" + (data.xlabel || "x") + ": %{x:.4g}<br>" +
            (data.ylabel || "y") + ": %{y:.4g}" + (g.text ? "<br>%{text}" : "") + "<extra></extra>",
        };
      });
      var shapes = [];
      var lo = Math.min.apply(null, all), hi = Math.max.apply(null, all);
      var pad = (hi - lo) * 0.04 || 1;
      if (data.identity !== false && all.length) {
        shapes.push({
          type: "line", x0: lo - pad, y0: lo - pad, x1: hi + pad, y1: hi + pad,
          line: { color: c.muted, width: 1.5, dash: "dash" },
        });
      }
      var layout = baseLayout(c, {
        xaxis: axisTitle(data.xlabel),
        yaxis: axisTitle(data.ylabel),
        hovermode: "closest",
        showlegend: traces.length > 1,
        shapes: shapes,
      });
      if (data.identity !== false && all.length) {
        layout.xaxis.range = [lo - pad, hi + pad];
        layout.yaxis.range = [lo - pad, hi + pad];
        layout.yaxis.scaleanchor = "x";
        layout.yaxis.scaleratio = 1;
        // "range" keeps the square plot area when zooming; the axes stay 1:1.
        layout.xaxis.constrain = "range";
        layout.yaxis.constrain = "range";
      }
      return draw(div, traces, layout, PLOT_CONFIG);
    });
  };

  /* Small multiples of single-series line plots (e.g. learned partial
     dependences). data: {panels: [{title, x, y, xlabel, ylabel, rug?: [...],
     hline?: number, band?: {lo: [...], hi: [...]}}]} */
  CHARTS["lines"] = function (box, data, opts) {
    var grid = el("div", "viz-multiples");
    box.appendChild(grid);
    function panelValues(p) {
      return finite(p.y.concat(p.band ? p.band.lo.concat(p.band.hi) : []));
    }
    var sharedYs = null;
    if (opts.sharedY) {
      sharedYs = [];
      data.panels.forEach(function (p) { sharedYs = sharedYs.concat(panelValues(p)); });
    }
    data.panels.forEach(function (p) {
      var div = panel(grid, opts.height || "short");
      register(function () {
        var c = colors();
        var ys = sharedYs || panelValues(p);
        var ymin = Math.min.apply(null, ys), ymax = Math.max.apply(null, ys);
        var span = ymax - ymin || Math.abs(ymax) || 1;
        var traces = [];
        if (p.band) {
          traces.push({ x: p.x, y: p.band.hi, type: "scatter", mode: "lines", line: { width: 0 }, hoverinfo: "skip" });
          traces.push({
            x: p.x, y: p.band.lo, type: "scatter", mode: "lines", line: { width: 0 }, fill: "tonexty",
            fillcolor: c.series[0] + "33", hoverinfo: "skip",
          });
        }
        traces.push({
          x: p.x, y: p.y, type: "scatter", mode: "lines", line: { color: c.series[0], width: 2 },
          hovertemplate: (p.xlabel || "x") + ": %{x:.4g}<br>" + (p.ylabel || "y") + ": %{y:.4g}<extra></extra>",
        });
        if (p.rug && p.rug.length) {
          traces.push({
            x: p.rug, y: p.rug.map(function () { return ymin - 0.08 * span; }), type: "scatter", mode: "markers",
            marker: { symbol: "line-ns-open", size: 9, color: c.muted, opacity: 0.45, line: { width: 1 } },
            hoverinfo: "skip",
          });
        }
        var shapes = [];
        if (typeof p.hline === "number") {
          shapes.push({
            type: "line", xref: "paper", x0: 0, x1: 1, y0: p.hline, y1: p.hline,
            line: { color: c.muted, width: 1, dash: "dash" },
          });
        }
        // Text x values (e.g. month names) need a category axis; a linear axis drops them.
        var xType = p.xlog ? "log" : (p.x.some(function (v) { return typeof v === "string"; }) ? "category" : "linear");
        var layout = baseLayout(c, {
          title: { text: p.title || "", font: { size: fs(13), color: c.text }, x: 0.02, y: 0.98, yanchor: "top" },
          xaxis: deepMerge(axisTitle(p.xlabel), { type: xType }),
          yaxis: deepMerge(axisTitle(p.ylabel), { range: [ymin - 0.14 * span, ymax + 0.06 * span] }),
          hovermode: "x",
          margin: { t: 48 },
          shapes: shapes,
        });
        return draw(div, traces, layout, PLOT_CONFIG);
      });
    });
  };

  /* Several series on one set of axes: a result against the reference that makes it
     interpretable (observed vs expected order, this code vs a published value,
     forecast vs truth, before vs after).
     data: {series: [{name, x?: [...], y: [...], dash?: "dot"|"dash", mode?: "lines"|"lines+markers"|"markers",
                      axis?: "y2"}],
            x?: [...] (shared when a series omits its own), xlabel, ylabel, y2label,
            xlog?: true, ylog?: true, hline?: 0, vline?: 0}
     Options: height ("short" | "tall", default "tall"). At most six series. */
  CHARTS["series"] = function (box, data, opts) {
    var div = panel(box, opts.height || "tall");
    register(function () {
      var c = colors();
      var list = (data.series || []).slice(0, 6);
      var hasRight = list.some(function (sr) { return sr.axis === "y2"; });
      var traces = list.map(function (sr, i) {
        var xs = sr.x || data.x || [];
        return {
          x: xs, y: sr.y, name: sr.name, type: "scatter",
          mode: sr.mode || (xs.length > 60 ? "lines" : "lines+markers"),
          yaxis: sr.axis === "y2" ? "y2" : "y",
          line: { color: c.series[i % c.series.length], width: 2, dash: sr.dash || "solid" },
          marker: { size: xs.length > 40 ? 4 : 7, color: c.series[i % c.series.length],
                    line: { color: c.surface, width: 1 } },
          hovertemplate: "<b>" + (sr.name || "") + "</b><br>" + (data.xlabel || "x") +
            ": %{x:.4g}<br>" + (data.ylabel || "y") + ": %{y:.4g}<extra></extra>",
        };
      });
      var shapes = [];
      if (typeof data.hline === "number") {
        shapes.push({ type: "line", xref: "paper", x0: 0, x1: 1, y0: data.hline, y1: data.hline,
                      line: { color: c.muted, width: 1, dash: "dash" } });
      }
      if (typeof data.vline === "number") {
        shapes.push({ type: "line", yref: "paper", y0: 0, y1: 1, x0: data.vline, x1: data.vline,
                      line: { color: c.muted, width: 1, dash: "dash" } });
      }
      var layout = baseLayout(c, {
        xaxis: deepMerge(axisTitle(data.xlabel), { type: data.xlog ? "log" : undefined }),
        yaxis: deepMerge(axisTitle(data.ylabel), { type: data.ylog ? "log" : undefined }),
        hovermode: "x unified",
        margin: { t: 28 },
        shapes: shapes,
        showlegend: true,
      });
      if (hasRight) {
        layout.yaxis2 = deepMerge(axisTitle(data.y2label), { overlaying: "y", side: "right", showgrid: false });
      }
      return draw(div, traces, layout, PLOT_CONFIG);
    });
    var cols = ["x"].concat(list_names(data));
    box.appendChild(dataTableDetails(cols, series_rows(data)));
  };

  function list_names(data) {
    return (data.series || []).slice(0, 6).map(function (sr, i) { return sr.name || ("series " + (i + 1)); });
  }
  function series_rows(data) {
    var list = (data.series || []).slice(0, 6);
    var xs = data.x || (list[0] || {}).x || [];
    return xs.map(function (xv, i) {
      return [xv].concat(list.map(function (sr) { return (sr.y || [])[i]; }));
    });
  }

  /* Overlaid histograms sharing one set of bins.
     data: {series: [{name, values: [...]}], xlabel, nbins?: 40, histnorm?: "probability density"} */
  CHARTS["histogram"] = function (box, data, opts) {
    var div = panel(box, opts.height);
    register(function () {
      var c = colors();
      var all = [];
      data.series.forEach(function (s) { all = all.concat(finite(s.values)); });
      var lo = opts.clip ? quantile(all, 0.005) : Math.min.apply(null, all);
      var hi = opts.clip ? quantile(all, 0.995) : Math.max.apply(null, all);
      var size = (hi - lo) / (data.nbins || 40) || 1;
      var traces = data.series.slice(0, 3).map(function (s, i) {
        return {
          x: s.values, name: s.name, type: "histogram", opacity: data.series.length > 1 ? 0.6 : 0.9,
          xbins: { start: lo, end: hi + size, size: size }, histnorm: data.histnorm || "",
          marker: { color: c.series[i], line: { color: c.surface, width: 1 } },
          hovertemplate: "<b>" + s.name + "</b><br>%{x}<br>%{y:.3g}<extra></extra>",
        };
      });
      var layout = baseLayout(c, {
        barmode: "overlay", bargap: 0.04,
        xaxis: axisTitle(data.xlabel),
        yaxis: axisTitle(data.ylabel || (data.histnorm ? data.histnorm : "count")),
        showlegend: traces.length > 1,
      });
      return draw(div, traces, layout, PLOT_CONFIG);
    });
  };

  function colorscale(c, scale) {
    if (scale === "diverging") return [[0, c.divNeg], [0.5, c.divMid], [1, c.divPos]];
    return [[0, c.seqLo], [1, c.seqHi]];
  }

  function symmetricRange(values, given) {
    if (given) return given;
    var m = Math.max(Math.abs(quantile(values, 0.02)), Math.abs(quantile(values, 0.98))) || 1;
    return [-m, m];
  }

  /* Point map(s) on a lon/lat projection.
     data: {lon, lat, value, label, units, scale: "diverging"|"sequential",
            range?: [lo, hi], text?: [...]} or {maps: [ ...same objects... ]} */
  CHARTS["map"] = function (box, data, opts) {
    var maps = data.maps || [data];
    var grid = el("div");
    box.appendChild(grid);
    var shared = null;
    if (opts.sharedRange !== false && maps.length > 1 && maps[0].scale === "diverging") {
      var allv = [];
      maps.forEach(function (m) { allv = allv.concat(m.value); });
      shared = symmetricRange(allv, maps[0].range);
    }
    maps.forEach(function (m) {
      var div = panel(grid);
      var lons = finite(m.lon), lats = finite(m.lat);
      var pad = 2;
      // Equirectangular maps keep their aspect; size the panel to fit it.
      var lonSpan = Math.max.apply(null, lons) - Math.min.apply(null, lons) + 2 * pad;
      var latSpan = Math.max.apply(null, lats) - Math.min.apply(null, lats) + 2 * pad;
      var fit = keepAspect(div, function () {
        var width = Math.max(div.clientWidth - 90, 200);
        div.style.height = Math.round(Math.min(620, Math.max(240, width * latSpan / lonSpan + 50))) + "px";
      });
      register(function () {
        var c = colors();
        var range = shared || (m.scale === "diverging" ? symmetricRange(m.value, m.range)
          : (m.range || [quantile(m.value, 0.02), quantile(m.value, 0.98)]));
        fit();
        var trace = {
          type: "scattergeo", lon: m.lon, lat: m.lat, text: m.text, mode: "markers",
          marker: {
            size: 7, color: m.value, colorscale: colorscale(c, m.scale), cmin: range[0], cmax: range[1],
            line: { color: c.surface, width: 0.5 },
            colorbar: {
              title: { text: m.units || "", font: { color: c.text2, size: fs(11) } }, thickness: 12, len: 0.8,
              tickfont: { color: c.text2, size: fs(10) }, outlinewidth: 0,
            },
          },
          hovertemplate: (m.label || "value") + ": %{marker.color:.4g}<br>%{lon:.2f}°E, %{lat:.2f}°N" +
            (m.text ? "<br>%{text}" : "") + "<extra></extra>",
        };
        var layout = baseLayout(c, {
          title: { text: m.title || "", font: { size: fs(13), color: c.text }, x: 0.02, y: 0.97 },
          margin: { l: 8, r: 8, t: 36, b: 8 },
          geo: {
            projection: { type: "equirectangular" }, bgcolor: "rgba(0,0,0,0)",
            showland: true, landcolor: c.land, showocean: true, oceancolor: c.surface,
            showcoastlines: true, coastlinecolor: c.muted, coastlinewidth: 0.6,
            showcountries: false, showframe: true, framecolor: c.border, resolution: 50,
            lonaxis: { range: [Math.min.apply(null, lons) - pad, Math.max.apply(null, lons) + pad], showgrid: true, gridcolor: c.grid, dtick: 10 },
            lataxis: { range: [Math.min.apply(null, lats) - pad, Math.max.apply(null, lats) + pad], showgrid: true, gridcolor: c.grid, dtick: 5 },
          },
        });
        return draw(div, [trace], layout, PLOT_CONFIG);
      });
    });
  };

  /* Example drift trajectories over the daily MODIS cover.
     data: {seed_day, dates: [...], fit_eps, grid: {lon0, lat0, dlon, dlat, nx, ny},
            fc_encoding: {log_lo, log_hi}, land: base64 bytes, frames: [base64 bytes per day],
            trajectories: [{lon, lat, fc, fit: {t0, t1, a, n}, sst, sss, level_pred?, c_daily?, c_daily_mean?}]}
     Frame bytes: 0 cloud or missing, 1 zero cover, 2-255 log10 cover from log_lo to log_hi. */
  function hexRgb(h) {
    h = h.replace("#", "");
    if (h.length === 3) h = h.replace(/(.)/g, "$1$1");
    var n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function landColor() {
    return root.classList.contains("theme-pulse-dark") ? "#4b473d" : "#d8cfb9";
  }

  function divergingColor(c, v, m) {
    var t = Math.max(-1, Math.min(1, v / m));
    var a = hexRgb(c.divMid), b = hexRgb(t < 0 ? c.divNeg : c.divPos), k = Math.abs(t);
    return "rgb(" + a.map(function (x, i) { return Math.round(x + (b[i] - x) * k); }).join(",") + ")";
  }

  function decodeBytes(b64) {
    var s = atob(b64), out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  CHARTS["trajectories"] = function (box, data, opts) {
    var g = data.grid, enc = data.fc_encoding, T = data.trajectories, nDays = data.dates.length;
    var ZERO = enc.log_lo - 0.5;
    var xs = [], ys = [];
    for (var i = 0; i < g.nx; i++) xs.push(+(g.lon0 + i * g.dlon).toFixed(4));
    for (var j = 0; j < g.ny; j++) ys.push(+(g.lat0 + j * g.dlat).toFixed(4));
    var landBytes = decodeBytes(data.land);
    var landZ = [];
    for (j = 0; j < g.ny; j++) {
      var row = [];
      for (i = 0; i < g.nx; i++) row.push(landBytes[j * g.nx + i] ? 1 : null);
      landZ.push(row);
    }
    var frameCache = {};
    function frameZ(d) {
      if (frameCache[d]) return frameCache[d];
      var b = decodeBytes(data.frames[d]), z = [], span = enc.log_hi - enc.log_lo;
      for (var jj = 0; jj < g.ny; jj++) {
        var r = [];
        for (var ii = 0; ii < g.nx; ii++) {
          var v = b[jj * g.nx + ii];
          r.push(v === 0 ? null : v === 1 ? ZERO : enc.log_lo + (v - 2) / 253 * span);
        }
        z.push(r);
      }
      return (frameCache[d] = z);
    }
    // Cell status per day: 0 cloud or no data (ocean only), 1 clear sky with no Sargassum detected.
    var statusCache = {};
    function statusZ(d) {
      if (statusCache[d]) return statusCache[d];
      var b = decodeBytes(data.frames[d]), z = [];
      for (var jj = 0; jj < g.ny; jj++) {
        var r = [];
        for (var ii = 0; ii < g.nx; ii++) {
          var v = b[jj * g.nx + ii];
          r.push(v === 1 ? 1 : v === 0 && !landBytes[jj * g.nx + ii] ? 0 : null);
        }
        z.push(r);
      }
      return (statusCache[d] = z);
    }
    var state = { day: 0, sel: 0, timer: null };
    // Start on the trajectory with the most fitted days.
    T.forEach(function (t, k) { if (t.fit.n > T[state.sel].fit.n) state.sel = k; });

    var ctl = el("div", "traj-ctl");
    var play = el("button", "btn", "▶ Play");
    play.type = "button";
    var prevDay = el("button", "btn", "‹"), nextDay = el("button", "btn", "›");
    prevDay.type = nextDay.type = "button";
    prevDay.title = "Previous day"; prevDay.setAttribute("aria-label", "Previous day");
    nextDay.title = "Next day"; nextDay.setAttribute("aria-label", "Next day");
    var slider = el("input");
    slider.type = "range"; slider.min = "0"; slider.max = String(nDays - 1); slider.step = "1"; slider.value = "0";
    slider.setAttribute("aria-label", "Day after seeding");
    var dayLabel = el("span", "traj-day");
    ctl.appendChild(play); ctl.appendChild(prevDay); ctl.appendChild(nextDay); ctl.appendChild(slider); ctl.appendChild(dayLabel);
    box.appendChild(ctl);
    var mapDiv = panel(box, "traj-map");
    var detail = el("div", "traj-detail");
    box.appendChild(detail);
    var seriesDiv = panel(detail);
    var info = el("div", "traj-info");
    detail.appendChild(info);

    var N_FIXED = 4, I_CASE = N_FIXED + T.length, I_SEED = I_CASE + 1, I_NOW = I_CASE + 2, I_SEL = I_CASE + 3;

    function showDay() {
      dayLabel.textContent = "Day " + state.day + " · " + data.dates[state.day];
    }

    function nowXY() {
      return {
        x: T.map(function (t) { return t.lon[state.day]; }),
        y: T.map(function (t) { return t.lat[state.day]; }),
      };
    }

    // Current particle positions; the selected particle is green so it stands out on its dark path.
    function nowMarker(c) {
      return {
        size: T.map(function (_, k) { return k === state.sel ? 12 : 6; }),
        color: T.map(function (_, k) { return k === state.sel ? "#22c55e" : c.text; }),
        line: { color: T.map(function (_, k) { return k === state.sel ? c.text : c.surface; }), width: 1 },
      };
    }

    function mapTraces(c) {
      var traces = [
        { type: "heatmap", x: xs, y: ys, z: landZ, zmin: 0, zmax: 1, showscale: false, hoverinfo: "skip",
          colorscale: [[0, landColor()], [1, landColor()]] },
        // Cell status under the detections: grey = cloud or no data, pale blue = clear sky, no Sargassum.
        { type: "heatmap", x: xs, y: ys, z: statusZ(state.day), zmin: 0, zmax: 1, showscale: false, hoverongaps: false,
          colorscale: [[0, "rgba(140,140,140,0.45)"], [0.5, "rgba(140,140,140,0.45)"],
                       [0.5, "rgba(80,150,215,0.22)"], [1, "rgba(80,150,215,0.22)"]],
          customdata: statusZ(state.day).map(function (r) { return r.map(function (v) { return v === 0 ? "cloud / no data" : "clear, no Sargassum"; }); }),
          hovertemplate: "%{x:.2f}°E, %{y:.2f}°N<br>%{customdata}<extra>MODIS</extra>" },
        // Detections on top (cloud-free zero cover is drawn by the status layer above).
        { type: "heatmap", x: xs, y: ys, z: frameZ(state.day), zmin: ZERO, zmax: enc.log_hi, hoverongaps: false,
          opacity: 0.6,
          colorscale: [[0, "rgba(0,0,0,0)"], [0.124, "rgba(0,0,0,0)"], [0.125, "#f2d675"], [0.55, "#d0861c"], [1, "#6e3708"]],
          colorbar: { title: { text: "MODIS FC", side: "right", font: { color: c.text2, size: fs(11) } },
                      tickvals: [-5, -4, -3, -2], ticktext: ["10⁻⁵", "10⁻⁴", "10⁻³", "10⁻²"],
                      tickfont: { color: c.text2, size: fs(10) }, thickness: 10, len: 0.75, x: 1.01, outlinewidth: 0 },
          hovertemplate: "%{x:.2f}°E, %{y:.2f}°N<br>log10 FC %{z:.2f}<extra>MODIS</extra>" },
        { type: "scatter", mode: "lines", x: (data.borders || {}).lon || [], y: (data.borders || {}).lat || [],
          hoverinfo: "skip", line: { color: c.text2, width: 0.8 } },
      ];
      T.forEach(function (t, k) {
        traces.push({
          type: "scatter", mode: "lines", x: t.lon, y: t.lat, line: { color: c.series[0], width: 1.6 }, opacity: 0.75,
          customdata: t.lon.map(function (_, d) { return d; }),
          hovertemplate: "Trajectory " + (k + 1) + ", day %{customdata}<extra>click to select</extra>",
        });
      });
      // A thin dark casing under the paths keeps them visible over the cover map.
      var cx = [], cy = [];
      T.forEach(function (t) { cx = cx.concat(t.lon, [null]); cy = cy.concat(t.lat, [null]); });
      traces.push({ type: "scatter", mode: "lines", x: cx, y: cy, hoverinfo: "skip",
                    line: { color: c.text, width: 3.2 }, opacity: 0.35 });
      traces.push({
        type: "scatter", mode: "markers", x: T.map(function (t) { return t.lon[0]; }), y: T.map(function (t) { return t.lat[0]; }),
        marker: { size: 8, color: c.surface, line: { color: c.text, width: 1.5 } },
        hovertemplate: "Seed %{pointNumber}<br>%{x:.2f}°E, %{y:.2f}°N<extra>seed, day 0</extra>",
      });
      var s = T[state.sel];
      traces.push({ type: "scatter", mode: "lines+markers", x: s.lon, y: s.lat, hoverinfo: "skip",
                    line: { color: c.text, width: 4 }, marker: { size: 4, color: c.text } });
      var now = nowXY();
      traces.push({ type: "scatter", mode: "markers", x: now.x, y: now.y, hoverinfo: "skip",
                    marker: nowMarker(c) });
      // Order: casing under the coloured paths.
      var cas = traces.splice(N_FIXED + T.length, 1)[0];
      traces.splice(N_FIXED, 0, cas);
      return traces;
    }
    // After the reorder: [land, status, FC, borders, casing, paths..., seeds, selected, now].
    I_CASE = N_FIXED; I_SEED = N_FIXED + 1 + T.length; I_SEL = I_SEED + 1; I_NOW = I_SEED + 2;

    var fitMap = keepAspect(mapDiv, function () {
      var lonSpan = xs[xs.length - 1] - xs[0], latSpan = ys[ys.length - 1] - ys[0];
      var width = Math.max(mapDiv.clientWidth - 110, 240);
      mapDiv.style.height = Math.round(Math.min(720, Math.max(260, width * latSpan / lonSpan + 120))) + "px";
    });

    function drawMap() {
      var c = colors();
      fitMap();
      var layout = baseLayout(c, {
        margin: { l: 48, r: 8, t: 10, b: 96 },
        plot_bgcolor: c.surface,
        hovermode: "closest",
        xaxis: { range: [xs[0], xs[xs.length - 1]], ticksuffix: "°", constrain: "domain", showgrid: false },
        yaxis: { range: [ys[0], ys[ys.length - 1]], ticksuffix: "°", scaleanchor: "x", scaleratio: 1, constrain: "domain", showgrid: false },
      });
      return draw(mapDiv, mapTraces(c), layout, PLOT_CONFIG).then(function () {
        if (mapDiv.removeAllListeners) mapDiv.removeAllListeners("plotly_click");
        mapDiv.on("plotly_click", function (ev) {
          var p = ev.points && ev.points[0];
          if (!p) return;
          var k = null;
          if (p.curveNumber > I_CASE && p.curveNumber < I_SEED) k = p.curveNumber - I_CASE - 1;
          else if (p.curveNumber === I_SEED) k = p.pointNumber;
          if (k !== null) select(k);
        });
      });
    }

    function drawSeries() {
      var c = colors(), t = T[state.sel];
      var days = t.fc.map(function (_, d) { return d; });
      // Only days where MODIS detected Sargassum (FC > 0) are drawn, as ln(FC).
      var ln = t.fc.map(function (v) { return v !== null && v > 0 ? Math.log(v) : null; });
      var observed = days.map(function (d) { return d > 0 ? ln[d] : null; });
      var nZero = days.filter(function (d) { return d > 0 && t.fc[d] === 0; }).length;
      var traces = [
        { type: "scatter", mode: "markers", x: [0], y: [ln[0]], name: "seed day (not fitted)",
          marker: { size: 9, symbol: "circle-open", color: c.muted, line: { width: 2 } },
          hovertemplate: "day 0: FC %{customdata:.2e}<extra>not fitted</extra>", customdata: [t.fc[0]] },
        { type: "scatter", mode: "markers", x: days, y: observed, name: "observed: MODIS FC > 0",
          marker: { size: 8, color: c.series[0] }, customdata: t.fc,
          hovertemplate: "day %{x}: observed FC %{customdata:.2e} (ln %{y:.2f})<extra></extra>" },
      ];
      // Clear days with no detection (FC = 0): drawn at the censoring level ln 1e-5, below every
      // detection the product reports; cloudy days are absent.
      var zeroY = days.map(function (d) { return d > 0 && t.fc[d] === 0 ? Math.log(1e-5) : null; });
      traces.push({ type: "scatter", mode: "markers", x: days, y: zeroY, name: "clear, no Sargassum (FC = 0)",
        marker: { size: 7, symbol: "triangle-down", color: "rgba(80,150,215,0.55)" },
        hovertemplate: "day %{x}: clear sky, FC = 0 (below detection)<extra></extra>" });
      // Daily-rate model, free run: from the initial value (day 0 if detected, else the first
      // detection) add the model's daily rates day after day, never corrected by later observations.
      if (t.free_run && t.free_from !== null && t.free_from !== undefined) {
        var pc = c.series[1] || c.text, f0 = t.free_from;
        traces.push({ type: "scatter", mode: "lines+markers", x: days, y: t.free_run, connectgaps: false,
          name: "free run from day " + f0 + " (" + ((data.daily_model && data.daily_model.label) || "daily-rate model") + ")",
          line: { color: pc, width: 2 }, marker: { size: 4, color: pc },
          customdata: t.c_daily.concat([null]),
          hovertemplate: "day %{x}: predicted ln FC %{y:.2f}<br>daily C %{customdata:.3f} day⁻¹<extra>free run</extra>" });
        traces.push({ type: "scatter", mode: "markers", x: [f0], y: [Math.log(t.fc[f0])], showlegend: false,
          marker: { size: 13, symbol: "circle-open", color: pc, line: { width: 2.5 } },
          hovertemplate: "day %{x}: initial value of the free run<extra></extra>" });
      }
      var layout = baseLayout(c, {
        margin: { l: 56, r: 12, t: 28, b: 44 },
        showlegend: true,
        legend: { orientation: "h", x: 0, y: 1.02, yanchor: "bottom", font: { color: c.text2, size: fs(11) } },
        xaxis: { title: { text: "days after seeding" }, range: [-0.8, nDays - 0.2], dtick: 5 },
        yaxis: { title: { text: "ln(FC)" } },
        shapes: [{ type: "line", x0: state.day, x1: state.day, yref: "paper", y0: 0, y1: 1,
                   line: { color: c.muted, width: 1, dash: "dot" } }],
        annotations: nZero ? [{
          xref: "paper", yref: "paper", x: 1, y: 0.02, xanchor: "right", yanchor: "bottom", showarrow: false,
          text: nZero + " clear day" + (nZero > 1 ? "s" : "") + " with FC = 0 (▼ at ln 10⁻⁵); cloudy days not drawn",
          font: { size: fs(10), color: c.muted }, bgcolor: c.surface,
        }] : [],
      });
      return draw(seriesDiv, traces, layout, PLOT_CONFIG);
    }

    function showInfo() {
      var t = T[state.sel];
      info.innerHTML = "";
      var h = el("p", "traj-title", "Trajectory " + (state.sel + 1) + " of " + T.length);
      info.appendChild(h);
      var nav = el("div", "traj-nav");
      var prev = el("button", "btn", "◀ Previous"), next = el("button", "btn", "Next ▶");
      prev.type = next.type = "button";
      prev.onclick = function () { select((state.sel + T.length - 1) % T.length); };
      next.onclick = function () { select((state.sel + 1) % T.length); };
      nav.appendChild(prev); nav.appendChild(next);
      info.appendChild(nav);
      var rows = [
        ["Seeded", data.seed_day + " at " + Math.abs(t.lon[0]).toFixed(2) + "°" + (t.lon[0] < 0 ? "W" : "E") +
          ", " + t.lat[0].toFixed(2) + "°N"],
      ];
      var clear = t.fc.filter(function (v, d) { return d > 0 && v !== null; });
      var nDet = clear.filter(function (v) { return v > 0; }).length;
      rows.push(["Clear-sky days (1–" + (nDays - 1) + ")", clear.length + " (" + nDet + " with Sargassum, " +
                 (clear.length - nDet) + " without)"]);
      if (t.c_daily_mean !== null && t.c_daily_mean !== undefined) {
        rows.push(["Daily-rate model, mean C", t.c_daily_mean.toFixed(3) + " day⁻¹"]);
      }
      rows.push(["Mean SST, SSS", t.sst.toFixed(1) + " °C, " + t.sss.toFixed(1)]);
      var tbl = el("table", "traj-table");
      rows.forEach(function (r) {
        var tr = el("tr");
        tr.appendChild(el("th", null, r[0]));
        tr.appendChild(el("td", null, r[1]));
        tbl.appendChild(tr);
      });
      info.appendChild(tbl);
    }

    function setDay(d) {
      state.day = d;
      slider.value = String(d);
      showDay();
      var now = nowXY();
      if (mapDiv.data) {
        var st = statusZ(d);
        Plotly.restyle(mapDiv, { z: [st], customdata: [st.map(function (r) { return r.map(function (v) { return v === 0 ? "cloud / no data" : "clear, no Sargassum"; }); })] }, [1]);
        Plotly.restyle(mapDiv, { z: [frameZ(d)] }, [2]);
        Plotly.restyle(mapDiv, { x: [now.x], y: [now.y] }, [I_NOW]);
      }
      if (seriesDiv.layout) Plotly.relayout(seriesDiv, { "shapes[0].x0": d, "shapes[0].x1": d });
    }

    function select(k) {
      state.sel = k;
      var s = T[k];
      if (mapDiv.data) {
        Plotly.restyle(mapDiv, { x: [s.lon], y: [s.lat] }, [I_SEL]);
        Plotly.restyle(mapDiv, { marker: [nowMarker(colors())] }, [I_NOW]);
      }
      drawSeries();
      showInfo();
    }

    slider.addEventListener("input", function () { setDay(parseInt(slider.value, 10) || 0); });
    prevDay.addEventListener("click", function () { if (state.day > 0) setDay(state.day - 1); });
    nextDay.addEventListener("click", function () { if (state.day < nDays - 1) setDay(state.day + 1); });
    play.addEventListener("click", function () {
      if (state.timer) {
        clearInterval(state.timer); state.timer = null; play.textContent = "▶ Play";
        return;
      }
      play.textContent = "❚❚ Pause";
      if (state.day >= nDays - 1) setDay(0);
      state.timer = setInterval(function () {
        if (state.day >= nDays - 1) { play.click(); return; }
        setDay(state.day + 1);
      }, 450);
    });
    showDay();
    showInfo();
    register(function () { return Promise.all([drawMap(), drawSeries()]); });
  };

  /* Byte-encoded gridded map with land and country outlines (e.g. MODIS detection frequency).
     data: {title, grid: {lon0, lat0, dlon, dlat, nx, ny}, encoding: {log_lo, log_hi},
            values: base64 bytes (0 blank, 1 zero, 2-255 log10 value), land: base64 bytes,
            borders: {lon, lat}}. opts: {zmin, zmax (log10), units, percent} */
  CHARTS["gridmap"] = function (box, data, opts) {
    var div = panel(box);
    var g = data.grid, enc = data.encoding, span = enc.log_hi - enc.log_lo;
    var xs = [], ys = [], i, j;
    for (i = 0; i < g.nx; i++) xs.push(+(g.lon0 + i * g.dlon).toFixed(4));
    for (j = 0; j < g.ny; j++) ys.push(+(g.lat0 + j * g.dlat).toFixed(4));
    var vb = decodeBytes(data.values), lb = decodeBytes(data.land);
    var zmin = opts.zmin !== undefined ? opts.zmin : enc.log_lo, zmax = opts.zmax !== undefined ? opts.zmax : enc.log_hi;
    var z = [], landZ = [], raw = [];
    for (j = 0; j < g.ny; j++) {
      var zr = [], lr = [], rr = [];
      for (i = 0; i < g.nx; i++) {
        var v = vb[j * g.nx + i], lv = v >= 2 ? enc.log_lo + (v - 2) / 253 * span : null;
        zr.push(lv);
        rr.push(v === 1 ? 0 : lv === null ? null : Math.pow(10, lv) * (opts.percent ? 100 : 1));
        lr.push(lb[j * g.nx + i] ? 1 : null);
      }
      z.push(zr); landZ.push(lr); raw.push(rr);
    }
    var ticks = [];
    for (var t = Math.ceil(zmin); t <= Math.floor(zmax); t++) ticks.push(t);
    var tickText = ticks.map(function (t) {
      var x = Math.pow(10, t) * (opts.percent ? 100 : 1);
      return (x < 1 ? x.toFixed(-Math.floor(Math.log10(x))) : x.toFixed(0)) + (opts.percent ? "%" : "");
    });
    var fit = keepAspect(div, function () {
      var lonSpan = xs[xs.length - 1] - xs[0], latSpan = ys[ys.length - 1] - ys[0];
      var width = Math.max(div.clientWidth - 110, 240);
      div.style.height = Math.round(Math.min(720, Math.max(240, width * latSpan / lonSpan + 70))) + "px";
    });
    register(function () {
      var c = colors();
      fit();
      var traces = [
        { type: "heatmap", x: xs, y: ys, z: landZ, zmin: 0, zmax: 1, showscale: false, hoverinfo: "skip",
          colorscale: [[0, landColor()], [1, landColor()]] },
        { type: "heatmap", x: xs, y: ys, z: z, zmin: zmin, zmax: zmax, hoverongaps: false, customdata: raw,
          colorscale: [[0, c.surface], [0.3, "#f5d77e"], [0.65, "#c97a14"], [1, "#5c2a04"]],
          colorbar: { title: { text: opts.units || "", side: "right", font: { color: c.text2, size: fs(11) } },
                      tickvals: ticks, ticktext: tickText, tickfont: { color: c.text2, size: fs(10) },
                      thickness: 10, len: 0.85, outlinewidth: 0 },
          hovertemplate: "%{x:.2f}°E, %{y:.2f}°N<br>%{customdata:.2f}" + (opts.percent ? "%" : "") + "<extra></extra>" },
        { type: "scatter", mode: "lines", x: (data.borders || {}).lon || [], y: (data.borders || {}).lat || [],
          hoverinfo: "skip", line: { color: c.text2, width: 0.8 } },
      ];
      var layout = baseLayout(c, {
        title: { text: data.title || "", font: { size: fs(13), color: c.text }, x: 0.02, y: 0.98 },
        margin: { l: 48, r: 8, t: 34, b: 30 },
        plot_bgcolor: c.surface,
        hovermode: "closest",
        xaxis: { range: [xs[0], xs[xs.length - 1]], ticksuffix: "°", constrain: "domain", showgrid: false },
        yaxis: { range: [ys[0], ys[ys.length - 1]], ticksuffix: "°", scaleanchor: "x", scaleratio: 1, constrain: "domain", showgrid: false },
      });
      return draw(div, traces, layout, PLOT_CONFIG);
    });
  };

  /* Gridded field(s). data: {x, y, z: [[...]], title, units, scale, range?}
     or {maps: [...]} for side-by-side panels (e.g. target vs prediction). */
  CHARTS["heatmap"] = function (box, data, opts) {
    var maps = data.maps || [data];
    var grid = el("div", maps.length > 1 ? "viz-multiples" : "");
    box.appendChild(grid);
    maps.forEach(function (m) {
      var div = panel(grid, "tall");
      register(function () {
        var c = colors();
        var flat = [].concat.apply([], m.z);
        var range = m.scale === "diverging" ? symmetricRange(flat, m.range)
          : (m.range || [quantile(flat, 0.02), quantile(flat, 0.98)]);
        var trace = {
          type: "heatmap", x: m.x, y: m.y, z: m.z, colorscale: colorscale(c, m.scale),
          zmin: range[0], zmax: range[1], hoverongaps: false,
          colorbar: { title: { text: m.units || "", font: { color: c.text2, size: fs(11) } }, thickness: 12, tickfont: { color: c.text2, size: fs(10) }, outlinewidth: 0 },
          hovertemplate: "x: %{x}<br>y: %{y}<br>%{z:.4g}<extra></extra>",
        };
        var layout = baseLayout(c, {
          title: { text: m.title || "", font: { size: fs(13), color: c.text }, x: 0.02, y: 0.97 },
          xaxis: axisTitle(m.xlabel), yaxis: deepMerge(axisTitle(m.ylabel), { scaleanchor: opts.equalAspect ? "x" : undefined }),
          margin: { t: 36 },
        });
        return draw(div, [trace], layout, PLOT_CONFIG);
      });
    });
  };

  /* HTML table. data: {columns: [...], rows: [[...]], numeric?: [bool, ...]} */
  CHARTS["table"] = function (box, data) {
    box.appendChild(htmlTable(data.columns, data.rows, data.numeric));
  };

  /* Stat tiles. data: {items: [{label, value, note?}]} */
  CHARTS["stats"] = function (box, data) {
    var wrap = el("div", "stats");
    data.items.forEach(function (it) {
      var s = el("div", "stat");
      s.appendChild(el("div", "label", it.label));
      s.appendChild(el("div", "value", typeof it.value === "number" ? fmt(it.value) : it.value));
      if (it.note) s.appendChild(el("div", "note", it.note));
      wrap.appendChild(s);
    });
    box.appendChild(wrap);
  };

  /* Image grid for model outputs saved as PNG. data: {items: [{src, caption}]} */
  CHARTS["images"] = function (box, data) {
    var wrap = el("div", "figure-grid");
    data.items.forEach(function (it) {
      var f = el("figure");
      var img = el("img");
      img.src = it.src;
      img.alt = it.caption || "";
      img.loading = "lazy";
      f.appendChild(img);
      if (it.caption) f.appendChild(el("figcaption", "", it.caption));
      wrap.appendChild(f);
    });
    box.appendChild(wrap);
  };

  // ------------------------------------------------------------------ setup
  function initViz(box) {
    var type = box.getAttribute("data-chart");
    var title = box.getAttribute("data-title");
    var caption = box.getAttribute("data-caption");
    if (title) box.appendChild(el("div", "viz-title", title));
    var body = el("div");
    box.appendChild(body);
    try {
      if (!CHARTS[type]) throw new Error("Unknown chart type " + type);
      var opts = JSON.parse(box.getAttribute("data-options") || "{}");
      var data = getData(box.getAttribute("data-source"), box.getAttribute("data-key"));
      currentBox = box;
      CHARTS[type](body, data, opts);
    } catch (err) {
      body.appendChild(el("p", "viz-error", "Chart failed: " + err.message));
      if (window.console) console.error(err);
    }
    currentBox = null;
    if (caption) box.appendChild(el("p", "viz-caption", caption));
  }

  function setTheme(t) {
    root.classList.remove("theme-pulse-light", "theme-pulse-dark");
    root.classList.add("theme-pulse-" + t);
    root.setAttribute("data-theme", t);
    var b = document.getElementById("themeBtn");
    if (b) b.textContent = t === "dark" ? "Light theme" : "Dark theme";
  }

  function currentTheme() {
    return root.classList.contains("theme-pulse-dark") ? "dark" : "light";
  }

  setTheme(currentTheme());
  if (window.PULSE_FOLLOW_HOST) {
    // Follow the viewer's theme changes (data-theme on the root, or the OS setting).
    new MutationObserver(function () {
      var a = root.getAttribute("data-theme");
      if ((a === "dark" || a === "light") && a !== currentTheme()) { setTheme(a); renderAll(); }
    }).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    if (window.matchMedia) {
      var mq = window.matchMedia("(prefers-color-scheme: dark)");
      var onScheme = function () {
        var stored = null;
        try { stored = localStorage.getItem(THEME_KEY); } catch (e) {}
        if (!stored && !window.PULSE_HOST_THEME) { setTheme(mq.matches ? "dark" : "light"); renderAll(); }
      };
      if (mq.addEventListener) mq.addEventListener("change", onScheme); else if (mq.addListener) mq.addListener(onScheme);
    }
  }
  var btn = document.getElementById("themeBtn");
  if (btn) {
    btn.addEventListener("click", function () {
      var t = currentTheme() === "dark" ? "light" : "dark";
      setTheme(t);
      try { localStorage.setItem(THEME_KEY, t); } catch (e) {}
      renderAll();
    });
  }

  /* Section tabs. Each <section id> directly under <main> is a panel and its TOC
     link is the tab: one section is shown at a time instead of one long document.
     The address carries the open tab (#results), so links, reload and back/forward
     work, and a link to an element inside a section opens that section first.
     <main data-layout="scroll"> (config "layout": "scroll") keeps the long page;
     printing always shows every section. */
  var mainEl = document.querySelector("main");
  var tocLinks = {};
  Array.prototype.forEach.call(document.querySelectorAll("nav.toc a"), function (a) {
    tocLinks[a.getAttribute("href").slice(1)] = a;
  });
  var tabSections = mainEl ? Array.prototype.filter.call(mainEl.children, function (n) {
    return n.tagName === "SECTION" && n.id && tocLinks[n.id];
  }) : [];
  var TABBED = !!mainEl && mainEl.getAttribute("data-layout") !== "scroll" && tabSections.length > 1;
  var activeTab = null;

  function sectionOf(node) {
    while (node && node !== mainEl) {
      if (node.parentNode === mainEl && tabSections.indexOf(node) >= 0) return node;
      node = node.parentNode;
    }
    return null;
  }
  function targetOfHash() {
    var id = decodeURIComponent((location.hash || "").slice(1));
    return id ? document.getElementById(id) : null;
  }
  function showTab(sec, opts) {
    opts = opts || {};
    if (!sec) return;
    var changed = sec !== activeTab;
    activeTab = sec;
    tabSections.forEach(function (s) {
      var on = s === sec, a = tocLinks[s.id];
      s.classList.toggle("active", on);
      a.classList.toggle("active", on);
      a.setAttribute("aria-selected", on ? "true" : "false");
      a.tabIndex = on ? 0 : -1;
    });
    if (changed) {
      var link = tocLinks[sec.id];
      if (link.scrollIntoView) link.scrollIntoView({ block: "nearest", inline: "nearest" });
      fitters.forEach(function (f) { if (f.div.offsetParent !== null) f.fit(); });
      renderStale();
    }
    if (opts.push) {
      try { history.pushState(null, "", "#" + sec.id); } catch (e) {}
    }
    if (opts.scroll) {
      // Start the new section at its top when the reader was further down the page.
      var nav = document.querySelector("nav.toc");
      var top = mainEl.getBoundingClientRect().top + window.pageYOffset - (nav ? nav.offsetHeight : 0);
      if (window.pageYOffset > top) window.scrollTo(0, top);
    }
  }
  function showFromHash(initial) {
    var target = targetOfHash();
    var sec = sectionOf(target) || (initial ? tabSections[0] : null);
    if (!sec) return;
    showTab(sec, { scroll: !initial && target === sec });
    // A link to something inside a section (a figure, a subsection): open the tab, then go there.
    if (target && target !== sec && target.scrollIntoView) target.scrollIntoView();
  }

  if (mainEl && !TABBED) mainEl.classList.add("scroll-layout");
  if (TABBED) {
    mainEl.classList.add("tabbed");
    var tablist = document.querySelector("nav.toc .toc-links");
    if (tablist) tablist.setAttribute("role", "tablist");
    tabSections.forEach(function (s, i) {
      var a = tocLinks[s.id];
      a.setAttribute("role", "tab");
      a.id = a.id || "tab-" + s.id;
      a.setAttribute("aria-controls", s.id);
      s.setAttribute("role", "tabpanel");
      s.setAttribute("aria-labelledby", a.id);
      a.addEventListener("click", function (e) {
        e.preventDefault();
        showTab(s, { push: true, scroll: true });
      });
      // Previous / next at the foot of each section, so reading continues without the tab bar.
      var pager = el("nav", "tab-pager");
      pager.setAttribute("aria-label", "Previous and next section");
      [[i - 1, "prev", "\u2190 "], [i + 1, "next", " \u2192"]].forEach(function (d) {
        var other = tabSections[d[0]];
        if (!other) { pager.appendChild(el("span")); return; }
        var label = tocLinks[other.id].textContent;
        var b = el("a", d[1], d[1] === "prev" ? d[2] + label : label + d[2]);
        b.href = "#" + other.id;
        pager.appendChild(b);
      });
      s.appendChild(pager);
    });
    if (tablist) {
      tablist.addEventListener("keydown", function (e) {
        var i = tabSections.indexOf(activeTab), n = tabSections.length, j = -1;
        if (e.key === "ArrowRight") j = (i + 1) % n;
        else if (e.key === "ArrowLeft") j = (i - 1 + n) % n;
        else if (e.key === "Home") j = 0;
        else if (e.key === "End") j = n - 1;
        if (j < 0) return;
        e.preventDefault();
        showTab(tabSections[j], { push: true });
        tocLinks[tabSections[j].id].focus();
      });
    }
    // Links in the text (and the pager) change the hash; back and forward do too.
    window.addEventListener("hashchange", function () { showFromHash(false); });
    window.addEventListener("popstate", function () { showFromHash(false); });
    showFromHash(true);
  }

  if (window.Plotly) {
    Array.prototype.forEach.call(document.querySelectorAll(".viz[data-chart]"), initViz);
    renderAll();
  } else {
    Array.prototype.forEach.call(document.querySelectorAll(".viz[data-chart]"), function (box) {
      box.appendChild(el("p", "viz-error", "Plotly did not load (offline?). Charts need cdn.jsdelivr.net."));
    });
  }

  // Text-size buttons: scale every rem on the page in 10% steps and re-render charts.
  // The percentage between them shows the current size; clicking it resets to 100%.
  var FONT_KEY = THEME_KEY + "-font";
  var FONT_MIN = 0.8, FONT_MAX = 1.6, FONT_STEP = 0.1;
  var fontDown = document.getElementById("fontDown");
  var fontUp = document.getElementById("fontUp");
  var fontOut = document.getElementById("fontScaleOut");
  if (fontDown && fontUp) {
    var timer = null;
    var showScale = function (f) {
      fontDown.disabled = f <= FONT_MIN + 1e-6;
      fontUp.disabled = f >= FONT_MAX - 1e-6;
      fontDown.parentNode.title = "Text size " + Math.round(f * 100) + "%";
      if (fontOut) fontOut.textContent = Math.round(f * 100) + "%";
    };
    var setScale = function (f) {
      f = Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(f * 100) / 100));
      root.style.fontSize = f === 1 ? "" : (f * 100) + "%";
      showScale(f);
      try { localStorage.setItem(FONT_KEY, String(f)); } catch (e) {}
      clearTimeout(timer);
      timer = setTimeout(function () {
        // The column width is in rem, so every chart container changed size.
        freshDraw = true;
        renderAll().then(function () { freshDraw = false; }, function () { freshDraw = false; });
      }, 120);
    };
    showScale(fontScale());
    fontDown.addEventListener("click", function () { setScale(fontScale() - FONT_STEP); });
    fontUp.addEventListener("click", function () { setScale(fontScale() + FONT_STEP); });
    if (fontOut) fontOut.addEventListener("click", function () { setScale(1); });
  }

  // Resize every chart once the window width has been stable for RESIZE_DELAY_MS.
  var RESIZE_DELAY_MS = 200;
  var resizeTimer = null;
  var lastWidth = window.innerWidth;
  window.addEventListener("resize", function () {
    if (window.innerWidth === lastWidth) return; // height-only changes do not affect the charts
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      lastWidth = window.innerWidth;
      if (!window.Plotly) return;
      fitters.forEach(function (f) { if (f.div.offsetParent !== null) f.fit(); });
      Array.prototype.forEach.call(document.querySelectorAll(".js-plotly-plot"), function (gd) {
        if (gd.offsetParent !== null) Plotly.Plots.resize(gd);
      });
      renderers.forEach(function (r) { if (!isShown(r.box)) r.stale = true; });
    }, RESIZE_DELAY_MS);
  });

  // Click a figure image to view it over the whole window. Clicking the enlarged image
  // switches between fit-to-window and full resolution; Esc, × or the backdrop closes it.
  var lightbox = null;
  function closeLightbox() {
    if (!lightbox) return;
    lightbox.remove();
    lightbox = null;
    document.body.classList.remove("lb-open");
  }
  function openLightbox(img) {
    closeLightbox();
    lightbox = el("div", "lightbox");
    lightbox.setAttribute("role", "dialog");
    lightbox.setAttribute("aria-modal", "true");
    lightbox.setAttribute("aria-label", img.alt || "Figure");
    var close = el("button", "lightbox-close", "\u00d7");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    var stage = el("div", "lightbox-stage");
    var big = el("img");
    big.src = img.currentSrc || img.src;
    big.alt = img.alt;
    stage.appendChild(big);
    lightbox.appendChild(close);
    lightbox.appendChild(stage);
    var fig = img.closest("figure");
    var cap = fig && fig.querySelector("figcaption");
    if (cap) {
      var c = el("div", "lightbox-caption");
      c.innerHTML = cap.innerHTML;
      lightbox.appendChild(c);
    }
    big.addEventListener("click", function (e) {
      e.stopPropagation();
      lightbox.classList.toggle("zoomed");
    });
    lightbox.addEventListener("click", closeLightbox);
    document.body.appendChild(lightbox);
    document.body.classList.add("lb-open");
    close.focus();
  }
  document.addEventListener("click", function (e) {
    var img = e.target.closest && e.target.closest("main figure img");
    if (img) openLightbox(img);
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") closeLightbox();
  });

  // Long-page layout only: highlight the TOC entry of the section in view.
  var links = tocLinks;
  if (!TABBED && "IntersectionObserver" in window) {
    var obs = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting && links[e.target.id]) {
          Object.keys(links).forEach(function (k) { links[k].classList.remove("active"); });
          links[e.target.id].classList.add("active");
        }
      });
    }, { rootMargin: "-30% 0px -60% 0px" });
    Array.prototype.forEach.call(document.querySelectorAll("main section[id]"), function (s) { obs.observe(s); });
  }

  document.addEventListener("DOMContentLoaded", function () {
    if (window.renderMathInElement) {
      renderMathInElement(document.body, {
        delimiters: [
          { left: "\\[", right: "\\]", display: true },
          { left: "\\(", right: "\\)", display: false },
        ],
        throwOnError: false,
      });
    }
  });
})();
