// Runs inside legacymap.earthmc.net (the Leaflet map). Highlights the towns that fall at the next daily run,
// dims every other town, marks the nearest teleports, and adds a filter panel.
// Keep this file pure ASCII: symbols below are \u escapes so no tool or charset can garble them.
(() => {
  if (window.__emcFall) return;
  window.__emcFall = true;

  const VERSION = "0.8.1";  // shown in the panel header, so it is clear which version Chrome is running

  const DOT = " \u00b7 ", LOCK = "\ud83d\udd12", UNLOCK = "\ud83d\udd13", ARROW = "\u21b3 ", COIN = "\ud83d\udcb0", DASH = "\u2013";
  const COLORS = {
    // light fill so the map stays readable inside the town, strong outline so it still stands out
    closed: { fillColor: "#ff2b2b", color: "#ff1111", fillOpacity: 0.16, opacity: 1, weight: 4 },
    open: { fillColor: "#ffe600", color: "#ffe600", fillOpacity: 0.16, opacity: 1, weight: 4 },
    tp: { fillColor: "#2ecc71", color: "#2ecc71", fillOpacity: 0.14, opacity: 1, weight: 3 },
    dim: { fillColor: "#ffffff", color: "#ffffff", fillOpacity: 0.1, opacity: 0.3, weight: 1 },
    lastFell: { fillColor: "#ff4fa3", color: "#ff2d95", fillOpacity: 0.16, opacity: 1, weight: 4 },
  };
  const DEFAULT_PREFS = { enabled: true, day: "0", closed: true, open: true, minChunks: "", maxChunks: "", nation: "", tp: "near", dim: true, collapsed: false, minGold: "", sort: "chunks", pos: "tr", px: null, py: null };
  const norm = (s) => String(s).toLowerCase().replace(/_/g, " ").trim();
  const pretty = (s) => String(s).replace(/_/g, " ");

  const state = { busy: false, retry: null, lastLayer: null, lastIdx: new Map(), map: null, data: null, error: "Loading data...", idx: new Map(), epoch: 1, prefs: loadPrefs(), open: null, ui: {} };
  window.__emcState = state;

  function loadPrefs() {
    try { return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem("emcfall-prefs") || "{}") }; } catch { return { ...DEFAULT_PREFS }; }
  }
  function savePrefs() { try { localStorage.setItem("emcfall-prefs", JSON.stringify(state.prefs)); } catch { /* storage unavailable */ } }

  // ---- capture the Leaflet map: it is not exposed, so wait for the first event it fires ----
  const hookTimer = setInterval(() => {
    if (!(window.L && window.L.Map)) return;
    clearInterval(hookTimer);
    const fire = L.Map.prototype.fire;
    L.Map.prototype.fire = function () {
      if (!state.map && this instanceof L.Map) state.map = this;
      return fire.apply(this, arguments);
    };
  }, 30);

  // ---- data from the bot (through content.js and the background worker) ----
  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data || e.data.src !== "emcfall-content" || e.data.type !== "data") return;
    clearTimeout(state.waiting);
    state.waiting = null;
    state.busy = false;
    if (e.data.ok) { state.data = e.data.data; state.error = null; } else { state.error = e.data.error; scheduleRetry(); }
    changed();
  });
  const requestData = () => {
    window.postMessage({ src: "emcfall-page", type: "fetch" }, window.location.origin);
    // no reply at all means the extension's background part isn't running: say so instead of waiting forever
    if (!state.waiting) state.waiting = setTimeout(() => {
      state.waiting = null;
      state.busy = false;
      scheduleRetry();
      if (!state.data) { state.error = "No answer from the extension - open chrome://extensions, press the reload icon on this extension, then refresh the map page."; renderList(); }
    }, 8000);
  };
  // while the bot can't be reached (not started yet, PC just woke up...) keep trying every 15 seconds
  function scheduleRetry() {
    if (!state.retry) state.retry = setTimeout(() => { state.retry = null; requestData(); }, 15000);
  }
  const firstTimer = setInterval(() => { if (state.data) clearInterval(firstTimer); else requestData(); }, 3000);
  setTimeout(requestData, 400);
  setInterval(requestData, 5 * 60 * 1000);

  // ---- polygons ----
  function keyOf(layer) {
    if (layer.__emcKey !== undefined) return layer.__emcKey;
    let key = null;
    try {
      const tip = layer.getTooltip && layer.getTooltip();
      if (tip) {
        const html = typeof tip._content === "function" ? tip._content(layer) : tip._content;
        const m = /<b>([^<]+)<\/b>/.exec(String(html));
        if (m) key = norm(m[1]);
      }
    } catch { /* not a town polygon */ }
    layer.__emcKey = key;
    return key;
  }
  function eachTown(fn) {
    if (!state.map) return;
    state.map.eachLayer((l) => {
      if (!(l instanceof L.Polygon)) return;
      const key = keyOf(l);
      if (key) fn(l, key);
    });
  }

  // ---- what to highlight ----
  function selectedFalling() {
    const d = state.data;
    if (!d) return [];
    const p = state.prefs;
    const min = p.minChunks === "" ? 0 : +p.minChunks, max = p.maxChunks === "" ? Infinity : +p.maxChunks, nat = norm(p.nation);
    const days = p.day === "all" ? d.days : d.days.filter((x) => String(x.index) === String(p.day));
    const out = [];
    for (const day of days) for (const t of day.towns) {
      if (t.open ? !p.open : !p.closed) continue;
      if (t.chunks < min || t.chunks > max) continue;
      if (nat && !norm(t.nation || "").includes(nat)) continue;
      if (p.minGold !== "" && (t.gold || 0) < +p.minGold) continue;
      out.push({ ...t, dayIndex: day.index, at: day.at });
    }
    if (p.sort === "gold") return out.sort((a, b) => ((b.gold || 0) - (a.gold || 0)) || (b.chunks - a.chunks));
    return out.sort((a, b) => (a.open - b.open) || (b.chunks - a.chunks));
  }

  // towns that fell at the last run: the bot froze them an hour before it, so they look the same before and after
  function selectedLast() {
    const d = state.data;
    if (!d || !d.lastRun) return [];
    const p = state.prefs;
    const min = p.minChunks === "" ? 0 : +p.minChunks, max = p.maxChunks === "" ? Infinity : +p.maxChunks, nat = norm(p.nation);
    return d.lastRun
      .filter((r) => r.chunks >= min && r.chunks <= max && (!nat || norm(r.nation || "").includes(nat)) && (p.minGold === "" || r.gold >= +p.minGold))
      .map((r) => ({ ...r, lastRun: true }))
      .sort((a, b) => (b.gold - a.gold) || (b.chunks - a.chunks));
  }
  const selected = () => (state.prefs.day === "-1" ? selectedLast() : selectedFalling());
  const styleOf = (t) => (t.lastRun ? COLORS.lastFell : (t.open ? COLORS.open : COLORS.closed));

  // squaremap maps world (x, z) to Leaflet as [-z / 32, x / 32]  (measured on two one-chunk towns)
  const LL = (x, z) => [-z / 32, x / 32];

  // outline of a set of chunks: edges shared by two chunks cancel out, what is left are the border loops
  function outlineRings(blocks) {
    const edges = new Map();
    const add = (x1, z1, x2, z2) => {
      const back = `${x2},${z2}>${x1},${z1}`;
      if (edges.has(back)) edges.delete(back); else edges.set(`${x1},${z1}>${x2},${z2}`, [x1, z1, x2, z2]);
    };
    for (const [x, z] of blocks) {
      add(x, z, x + 1, z); add(x + 1, z, x + 1, z + 1); add(x + 1, z + 1, x, z + 1); add(x, z + 1, x, z);
    }
    const from = new Map();
    for (const e of edges.values()) { const k = `${e[0]},${e[1]}`; (from.get(k) || from.set(k, []).get(k)).push(e); }
    const id = (e) => `${e[0]},${e[1]}>${e[2]},${e[3]}`;
    const used = new Set(), rings = [];
    for (const first of edges.values()) {
      if (used.has(id(first))) continue;
      const ring = [];
      let e = first;
      while (e && !used.has(id(e))) {
        used.add(id(e));
        ring.push([e[0], e[1]]);
        e = (from.get(`${e[2]},${e[3]}`) || []).find((n) => !used.has(id(n)));
      }
      const pts = ring.filter((p, i) => {   // drop points in the middle of a straight run
        const a = ring[(i + ring.length - 1) % ring.length], b = ring[(i + 1) % ring.length];
        return !((a[0] === p[0] && p[0] === b[0]) || (a[1] === p[1] && p[1] === b[1]));
      });
      if (pts.length >= 3) rings.push(pts);
    }
    return rings;
  }

  // towns that already fell are no longer drawn by the map, so draw them ourselves
  function drawLast() {
    if (!state.map) return;
    if (state.lastLayer) { state.lastLayer.remove(); state.lastLayer = null; }
    state.lastIdx = new Map();
    const items = selected().filter((r) => r.lastRun);
    if (!state.prefs.enabled || !items.length) return;
    const group = L.layerGroup();
    for (const r of items) {
      const blocks = r.blocks && r.blocks.length ? r.blocks : [[Math.floor(r.x / 16), Math.floor(r.z / 16)]];
      const label = `${pretty(r.name)} - ${Math.round(r.gold)}g`;
      const rings = outlineRings(blocks).map((ring) => ring.map(([x, z]) => LL(x * 16, z * 16)));
      const poly = L.polygon(rings, { ...COLORS.lastFell }).bindTooltip(label);
      group.addLayer(poly);
      state.lastIdx.set(norm(r.name), poly.getBounds());
    }
    group.addTo(state.map);
    state.lastLayer = group;
  }

  function applyStyles() {
    if (!state.map) return;
    const p = state.prefs, sel = selected();
    const hit = new Map(sel.map((t) => [norm(t.name), t]));
    const tpSet = new Set();
    if (p.tp === "near") sel.forEach((t) => t.tp.forEach((x) => tpSet.add(norm(x.name))));
    else if (p.tp === "all" && state.data) state.data.tpTowns.forEach((n) => tpSet.add(norm(n)));
    const front = [];
    state.idx = new Map();
    eachTown((l, key) => {
      state.idx.set(key, l);
      if (!l.__emcOrig) l.__emcOrig = { fillColor: l.options.fillColor, color: l.options.color, fillOpacity: l.options.fillOpacity, opacity: l.options.opacity, weight: l.options.weight };
      let style;
      if (!p.enabled) style = l.__emcOrig;
      else if (hit.has(key)) { style = styleOf(hit.get(key)); front.push(l); }
      else if (tpSet.has(key)) { style = COLORS.tp; front.push(l); }
      else style = p.dim ? COLORS.dim : l.__emcOrig;
      l.setStyle(style);
      l.__emcEpoch = state.epoch;
    });
    front.forEach((l) => l.bringToFront());
    drawLast();
  }

  // squaremap re-creates the polygons on its own refresh: restyle whenever some are new
  setInterval(() => {
    if (!state.map) return;
    let stale = false;
    eachTown((l) => { if (l.__emcEpoch !== state.epoch) stale = true; });
    if (stale) applyStyles();
  }, 1500);

  function changed() { state.epoch++; applyStyles(); renderList(); }

  function focusTown(name) {
    if (!state.map) return false;
    const l = state.idx.get(norm(name));
    const bounds = l ? l.getBounds() : state.lastIdx.get(norm(name));
    if (!bounds) return false;
    state.map.fitBounds(bounds.pad(3));
    return true;
  }

  // ---- panel ----
  const el = (tag, props = {}, ...kids) => {
    const e = Object.assign(document.createElement(tag), props);
    kids.forEach((k) => e.append(k));
    return e;
  };
  const css = `
    #emcfall{position:fixed;width:320px;max-height:88vh;display:flex;flex-direction:column;z-index:10000;
      background:rgba(18,20,26,.95);color:#e8e8ee;font:13px/1.4 system-ui,"Segoe UI",sans-serif;border:1px solid #444;border-radius:8px;box-shadow:0 2px 12px #000a}
    #emcfall header{display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid #333;cursor:move;flex:0 0 auto;user-select:none}
    #emcfall .gold{color:#ffd24a;font-weight:600}
    #emcfall header b{flex:1;font-size:14px;white-space:nowrap}
    #emcfall .ver{color:#889;font-size:11px}
    #emcfall button{background:#2a2d36;color:#e8e8ee;border:1px solid #555;border-radius:4px;padding:2px 6px;cursor:pointer;font:inherit}
    #emcfall .body{padding:8px 10px;overflow:auto}
    #emcfall > .body:last-child{flex:1 1 auto;min-height:0}
    #emcfall details.filters{margin:0 0 6px;border:1px solid #2b2f3a;border-radius:7px;padding:4px 8px;background:#1a1d25}
    #emcfall details.filters summary{cursor:pointer;color:#c9cdd8;font-size:12.5px;user-select:none}
    #emcfall .count{margin:4px 0 6px;color:#c9cdd8;font-size:12px}
    #emcfall .row{display:flex;align-items:center;gap:6px;margin:4px 0;flex-wrap:wrap}
    #emcfall select,#emcfall input[type=text],#emcfall input[type=number]{background:#23262f;color:#e8e8ee;border:1px solid #555;border-radius:4px;padding:2px 4px;font:inherit}
    #emcfall input[type=number]{width:70px}
    #emcfall .statusbar{padding:6px 10px 0;flex:0 0 auto}
    #emcfall .status{font-size:12px;color:#9fd3ff}
    #emcfall .status.err{color:#ff8a8a}
    #emcfall .item{display:grid;grid-template-columns:1fr auto;gap:2px 10px;align-items:center;padding:7px 9px 7px 10px;margin:0 0 5px;
      border-radius:7px;cursor:pointer;background:#1d2029;border:1px solid #2b2f3a;border-left:4px solid}
    #emcfall .item:hover{background:#252935}
    #emcfall .item.sel{background:#262b38;border-color:#3a4050}
    #emcfall .item.closed{border-left-color:#ff3b3b}
    #emcfall .item.open{border-left-color:#ffe600}
    #emcfall .item.last{border-left-color:#ff4fa3}
    #emcfall .name{font-weight:600;font-size:13.5px;color:#f2f2f6;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    #emcfall .name .ic{font-size:11px;margin-right:5px;opacity:.9}
    #emcfall .meta{grid-column:1;color:#9aa0b0;font-size:11.5px}
    #emcfall .coord{grid-column:1 / -1;color:#7f8698;font-size:11px;font-variant-numeric:tabular-nums}
    #emcfall .pill{grid-column:2;grid-row:1;justify-self:end;font-weight:700;font-size:12.5px;color:#ffd24a;
      background:#ffd24a14;border:1px solid #ffd24a40;border-radius:999px;padding:2px 8px;font-variant-numeric:tabular-nums;white-space:nowrap}
    #emcfall .pill.dim{color:#8a8f9c;background:transparent;border-color:#3a3e48;font-weight:500}
    #emcfall .details{grid-column:1 / -1;margin-top:6px;padding-top:6px;border-top:1px solid #303542;color:#b4b9c6;font-size:12px}
    #emcfall .tps{display:flex;flex-wrap:wrap;gap:4px;margin-top:5px}
    #emcfall .sub{color:#9aa0b0;font-size:12px}
    #emcfall .tp{color:#7ee2a8;cursor:pointer;background:#2ecc7114;border:1px solid #2ecc7140;border-radius:999px;padding:1px 8px;font-size:11.5px}
    #emcfall .tp:hover{background:#2ecc7130}
    #emcfall .tp i{font-style:normal;color:#8fb8a0;margin-left:4px}
  `;

  function buildPanel() {
    document.head.append(el("style", { textContent: css }));
    const u = state.ui;
    u.status = el("div", { className: "status" });
    u.list = el("div");
    u.count = el("div", { className: "count" });
    const p = state.prefs;
    const bind = (node, key, kind = "value") => {
      node[kind] = p[key];
      node.addEventListener("input", () => { p[key] = kind === "checked" ? node.checked : node.value; savePrefs(); changed(); });
      return node;
    };
    const day = el("select");
    day.append(el("option", { value: "-1", textContent: "Fell at last run" }));
    day.append(el("option", { value: "0", textContent: "Next fall" }));
    for (let i = 1; i <= 6; i++) day.append(el("option", { value: String(i), textContent: `+${i} day${i > 1 ? "s" : ""}` }));
    day.append(el("option", { value: "all", textContent: "All days" }));
    const tp = el("select");
    [["near", "TPs near highlighted"], ["all", "All TP towns"], ["off", "No TP marks"]].forEach(([v, t]) => tp.append(el("option", { value: v, textContent: t })));
    const lab = (text, node) => el("label", {}, node, " " + text);
    const sortSel = el("select");
    [["chunks", "Closed first, big first"], ["gold", "Most gold first"]].forEach(([v, t]) => sortSel.append(el("option", { value: v, textContent: t })));
    u.fallRows = el("div", {},
      el("div", { className: "row" }, lab("Closed", bind(el("input", { type: "checkbox" }), "closed", "checked")), lab("Open (can still be saved)", bind(el("input", { type: "checkbox" }), "open", "checked"))),
      el("div", { className: "row" }, "Chunks ", bind(el("input", { type: "number", min: 0, placeholder: "min" }), "minChunks"), DASH, bind(el("input", { type: "number", min: 0, placeholder: "max" }), "maxChunks")),
      el("div", { className: "row" }, "Nation ", bind(el("input", { type: "text", placeholder: "contains..." }), "nation")),
      el("div", { className: "row" }, "Gold min ", bind(el("input", { type: "number", min: 0, placeholder: "any" }), "minGold")),
      el("div", { className: "row" }, "Sort ", bind(sortSel, "sort")));
    const filters = el("details", { className: "filters" }, el("summary", { textContent: "Filters and map options" }),
      u.fallRows,
      el("div", { className: "row" }, bind(tp, "tp"), lab("Dim others", bind(el("input", { type: "checkbox" }), "dim", "checked"))));
    filters.open = !!p.filtersOpen;
    filters.addEventListener("toggle", () => { p.filtersOpen = filters.open; savePrefs(); });
    u.body = el("div", { className: "body" },
      el("div", { className: "row" }, "Day ", bind(day, "day")),
      filters, u.count, u.list);
    const refresh = el("button", { title: "Fetch fresh data now", textContent: "Refresh" });
    refresh.onclick = () => { state.busy = true; renderStatus(); requestData(); };
    const toggle = el("button", { title: "Turn the highlighting on/off", textContent: "On/Off" });
    toggle.onclick = () => { p.enabled = !p.enabled; savePrefs(); changed(); };
    const fold = el("button", { title: "Collapse", textContent: DASH });
    const move = el("button", { title: "Move the panel to the next corner (or drag the title bar anywhere)", textContent: "\u2725" });
    move.onclick = () => { const order = ["tr", "tl", "bl", "br"]; p.pos = order[(order.indexOf(p.pos) + 1) % 4]; p.px = p.py = null; savePrefs(); place(); };
    const sync = () => { u.body.style.display = p.collapsed ? "none" : ""; u.status.parentElement.style.display = p.collapsed ? "none" : ""; };
    fold.onclick = () => { p.collapsed = !p.collapsed; savePrefs(); sync(); };
    const header = el("header", {}, el("b", { textContent: "Falling towns" }), el("span", { className: "ver", textContent: "v" + VERSION }), refresh, toggle, move, fold);
    const panel = el("div", { id: "emcfall" }, header, el("div", { className: "statusbar" }, u.status), u.body);
    document.body.append(panel);
    // corners, or a free spot after dragging the title bar; kept inside the window
    function place() {
      const s = panel.style;
      s.top = s.bottom = s.left = s.right = "";
      if (p.px != null && p.py != null) {
        const x = Math.min(Math.max(0, p.px), Math.max(0, window.innerWidth - panel.offsetWidth));
        const y = Math.min(Math.max(0, p.py), Math.max(0, window.innerHeight - 40));
        s.left = x + "px"; s.top = y + "px"; return;
      }
      s[p.pos[0] === "t" ? "top" : "bottom"] = "10px";
      s[p.pos[1] === "r" ? "right" : "left"] = "10px";
    }
    header.addEventListener("mousedown", (ev) => {
      if (ev.target.closest("button") || ev.button !== 0) return;
      const r = panel.getBoundingClientRect(), dx = ev.clientX - r.left, dy = ev.clientY - r.top;
      const onMove = (e) => { p.px = e.clientX - dx; p.py = e.clientY - dy; place(); };
      const onUp = () => { document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp); savePrefs(); };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
      ev.preventDefault();
    });
    window.addEventListener("resize", place);
    place();
    sync();
    renderList();
  }

  const timeStr = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  function renderStatus() {
    const u = state.ui;
    if (!u.status) return;
    if (state.busy) { u.status.textContent = "Refreshing..."; u.status.className = "status"; return; }
    if (state.error) { u.status.textContent = state.error; u.status.className = "status err"; return; }
    if (!state.data) { u.status.textContent = "Loading..."; u.status.className = "status"; return; }
    const mins = Math.max(0, Math.round((Date.now() - state.data.dataAt) / 60000));
    u.status.textContent = `Data updated ${timeStr(state.data.dataAt)} (${mins} min ago)` + (mins > 90 ? " - data is late, try again later" : "");
    u.status.className = "status" + (mins > 45 ? " err" : "");
  }
  setInterval(renderStatus, 30000);

  function renderList() {
    const u = state.ui;
    if (!u.list) return;
    renderStatus();
    const lastRun = state.prefs.day === "-1";
    const sel = selected();
    if (lastRun) {
      u.count.textContent = state.data ? `${sel.length} towns fell at ${timeStr(state.data.lastRunAt)}${DOT}${Math.round(sel.reduce((a, r) => a + r.gold, 0))}g in their banks` : "";
    } else {
      const dayInfo = state.data && state.prefs.day !== "all" ? state.data.days.find((d) => String(d.index) === String(state.prefs.day)) : null;
      const gold = Math.round(sel.reduce((a, t) => a + (t.gold || 0), 0));
      u.count.textContent = state.data ? `${sel.length} towns${DOT}fall ${dayInfo ? "at " + timeStr(dayInfo.at) : "in the next 7 runs"}${DOT}${gold}g in their banks` : "";
    }
    const g = (v) => Math.round(v).toLocaleString("en-US") + "g";
    const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
    u.list.replaceChildren(...sel.map((t) => {
      const cls = t.lastRun ? "last" : (t.open ? "open" : "closed");
      const key = norm(t.name);
      const icon = t.lastRun ? COIN : (t.open ? UNLOCK : LOCK);
      const meta = t.lastRun
        ? `fell at the last run${DOT}${plural(t.chunks, "chunk")}`
        : `${t.nation ? pretty(t.nation) : "no nation"}${DOT}${plural(t.chunks, "chunk")}` + (state.prefs.day === "all" ? `${DOT}+${t.dayIndex}d` : "")
          + (t.late ? `${DOT}\u23f3 skipped at the last run` : "") + (t.unsure ? `${DOT}\u2753 may not fall` : "");
      const pill = el("span", { className: "pill" + (t.gold ? "" : " dim"), title: "Gold in the town bank", textContent: t.gold == null ? "?g" : g(t.gold) });
      const coord = t.lastRun ? `spawn ${t.x}, ${t.z}` : (t.nx == null ? "" : `nether ${t.nx}, ${t.nz}`);
      const item = el("div", { className: "item " + cls + (state.open === key ? " sel" : "") },
        el("div", { className: "name" }, el("span", { className: "ic", textContent: icon }), pretty(t.name)),
        pill,
        el("div", { className: "meta", textContent: meta }));
      if (coord) item.append(el("div", { className: "coord", textContent: coord }));
      item.onclick = () => {
        focusTown(t.name);
        state.open = state.open === key ? null : key;
        renderList();
      };
      if (state.open === key) {
        const d = el("div", { className: "details" });
        if (!t.lastRun) d.append(el("div", { textContent: `Mayor ${t.mayor}${DOT}offline ${t.offlineDays}d${DOT}${plural(t.residents, "resident")}` }));
        const tps = el("div", { className: "tps" });
        t.tp.forEach((x) => {
          const link = el("span", { className: "tp", title: "Show on the map" }, pretty(x.name), el("i", { textContent: `${x.dist} blocks` }));
          link.onclick = (ev) => { ev.stopPropagation(); focusTown(x.name); };
          tps.append(link);
        });
        d.append(t.tp.length ? tps : el("div", { className: "sub", textContent: "No TP town nearby." }));
        item.append(d);
      }
      return item;
    }));
  }

  const ready = () => { if (!document.getElementById("emcfall")) buildPanel(); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready); else ready();
})();
