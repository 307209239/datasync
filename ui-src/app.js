// DBX Data Sync workbench UI (Navicat-style Data Sync & Structure Sync wizards).
// Host bridge: window.dbxPlugin (ready / locale / invoke / onEvent / copy).

const ICON_PATHS = {
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 6.7"/><path d="M20 4v7h-7"/>',
  swap: '<path d="M4 8h15l-4-4"/><path d="M20 16H5l4 4"/>',
  data: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/><path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/>',
  structure: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18"/><path d="M9 4v16"/><path d="M14 10v6"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  arrow: '<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>',
  warn: '<path d="M12 3 2 20h20L12 3z"/><path d="M12 9v5"/><path d="M12 17h.01"/>',
  err: '<circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6"/><path d="M9 9l6 6"/>',
  ok: '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>',
  home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18"/><path d="M3 15h18"/><path d="M9 4v16"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/><path d="M10 11v6"/><path d="M14 11v6"/>',
};

function icon(name) {
  return (
    '<svg class="ico" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    (ICON_PATHS[name] || "") +
    "</svg>"
  );
}

function emptySide() {
  return {
    connectionId: "",
    nsKey: "",
    namespaces: [],
    namespaceKind: "database",
    namespace: "",
    loadingNs: false,
    tables: [],
    tablesKey: "",
    tablesLoaded: false,
    loadingTables: false,
    error: "",
  };
}

const state = {
  booted: false,
  booting: false,
  fatal: "",
  locale: "zh",
  lang: "zh",
  view: "home", // home | wizard | tool
  tool: "",
  mode: "data", // data | structure
  step: 1,
  connections: [],
  refreshing: false,
  connInfo: {},
  source: emptySide(),
  target: emptySide(),
  options: { trimSpaces: false, ignoreCase: false, nullEqualsEmpty: false, maxRows: 100000 },
  modal: null, // { type: "options" } | { type: "mapping", ... }
  compareMode: "preview",
  busy: null,
  // data sync
  pairs: [],
  pairsScope: "",
  pairSeq: 0,
  batch: null,
  current: 0,
  pages: {},
  previewBatch: null,
  previewLoading: false,
  report: null,
  executed: false,
  step4Tab: "script",
  continueOnError: false,
  resultFilter: "diff",
  // structure sync
  structTables: [],
  structBatch: null,
  structCurrent: 0,
  structPreview: null,
  structPreviewLoading: false,
  structReport: null,
  structExecuted: false,
  structExecRpcError: "",
  // misc
  toasts: [],
  toastSeq: 0,
};

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------
const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function esc(value) {
  return String(value === null || value === undefined ? "" : value).replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);
}
function t(key, vars) {
  const table = DICT[state.lang] || DICT.en;
  let text = table[key];
  if (text === undefined) text = DICT.en[key];
  if (text === undefined) text = key;
  if (vars) {
    for (const name of Object.keys(vars)) {
      text = text.split("{" + name + "}").join(String(vars[name]));
    }
  }
  return text;
}
function langFromLocale(locale) {
  return String(locale || "").toLowerCase().startsWith("zh") ? "zh" : "en";
}
function errorText(err) {
  if (!err) return t("unknownError");
  if (typeof err === "string") return err;
  return err.message || t("unknownError");
}
function baseName(path) {
  const text = String(path || "");
  const parts = text.split(/[\\/]/);
  return parts[parts.length - 1] || text;
}
function dialectLabel(dialect) {
  switch (String(dialect || "").toLowerCase()) {
    case "mysql":
      return "MySQL / MariaDB";
    case "postgres":
    case "postgresql":
      return "PostgreSQL";
    case "sqlite":
      return "SQLite";
    default:
      return String(dialect || "—");
  }
}
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}
function samePairSet(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((item) => b.some((other) => other.source === item.source && other.target === item.target));
}
function selectedConn(id) {
  return state.connections.find((item) => item.id === id) || null;
}
function connectionLabel(c) {
  if (!c) return "—";
  const db = c.dialect === "sqlite" ? baseName(c.database) : c.database || "";
  return c.name + " · " + dialectLabel(c.dialect) + (db ? " · " + db : "");
}
function refLabel(ref) {
  if (!ref) return "—";
  return (ref.namespace ? ref.namespace + "." : "") + (ref.table || "");
}
function fullTablePath(ref) {
  if (!ref) return "—";
  return (ref.namespace ? ref.namespace + "." : "") + (ref.table || "");
}
function tablePairLabel(entry) {
  return fullTablePath(entry.sourceTable) + " → " + fullTablePath(entry.targetTable);
}
function reportTableLabel(report) {
  if (report && report.table) return report.table;
  if (report && report.sourceTable && report.targetTable) return tablePairLabel(report);
  return report && report.diffId ? report.diffId : "—";
}
function dataCounts(entry) {
  return (
    (entry && entry.counts) || { insert: 0, update: 0, delete: 0, same: 0, total: 0, changed: 0 }
  );
}
function dataChangeTotal(entry) {
  const counts = dataCounts(entry);
  return (counts.insert || 0) + (counts.update || 0) + (counts.delete || 0);
}
function currentDataEntry() {
  if (!state.batch || !state.batch.results) return null;
  return state.batch.results[state.current] || null;
}
function batchSelectedTotal() {
  if (!state.batch || !state.batch.results) return 0;
  return state.batch.results.reduce((sum, entry) => sum + (entry.status === "ok" ? entry.selectedCount || 0 : 0), 0);
}
function structSelectedCount() {
  if (!state.structBatch) return 0;
  return state.structBatch.entries.filter((entry) => entry.selected).length;
}
function structSelectedTotal() {
  if (!state.structBatch) return 0;
  return state.structBatch.entries.reduce(
    (sum, entry) =>
      sum + (entry.status === "ok" && entry.selected && entry.statements ? entry.statements.length : 0),
    0,
  );
}
function currentStructEntry() {
  if (!state.structBatch || !state.structBatch.entries) return null;
  return state.structBatch.entries[state.structCurrent] || null;
}

// ---------------------------------------------------------------------------
// RPC & toasts
// ---------------------------------------------------------------------------
async function rpc(method, params) {
  const bridge = window.dbxPlugin;
  if (!bridge || typeof bridge.invoke !== "function") throw new Error(t("fatalNoBridge"));
  const result = await bridge.invoke(method, params || {});
  return result || {};
}

function renderToasts() {
  const root = document.getElementById("toast-root");
  if (!root) return;
  root.innerHTML = state.toasts
    .map(
      (item) =>
        '<div class="toast toast--' +
        esc(item.kind) +
        '" data-toast-id="' +
        item.id +
        '" role="status">' +
        '<span>' +
        esc(item.text) +
        "</span></div>",
    )
    .join("");
}
function removeToast(id) {
  const index = state.toasts.findIndex((item) => item.id === id);
  if (index >= 0) {
    state.toasts.splice(index, 1);
    renderToasts();
  }
}
function toast(text, kind) {
  const id = ++state.toastSeq;
  state.toasts.push({ id, text: String(text), kind: kind || "info" });
  if (state.toasts.length > 4) state.toasts.shift();
  renderToasts();
  setTimeout(() => removeToast(id), 4500);
}

// ---------------------------------------------------------------------------
// connections & step 1 scopes
// ---------------------------------------------------------------------------
function resetSideState(side) {
  state[side] = emptySide();
}
function resetModeResults() {
  state.pairs = [];
  state.structTables = [];
  state.pairsScope = "";
  state.batch = null;
  state.pages = {};
  state.previewBatch = null;
  state.report = null;
  state.executed = false;
  state.structBatch = null;
  state.structPreview = null;
  state.structReport = null;
  state.structExecuted = false;
  state.structExecRpcError = "";
}
function dropDataBatchSilently() {
  const batch = state.batch;
  state.batch = null;
  state.pages = {};
  state.previewBatch = null;
  state.report = null;
  state.executed = false;
  if (batch && batch.batchId) rpc("sync/discard_batch", { batchId: batch.batchId }).catch(() => {});
}
function dropStructBatchSilently() {
  const batch = state.structBatch;
  state.structBatch = null;
  state.structPreview = null;
  state.structReport = null;
  state.structExecuted = false;
  state.structExecRpcError = "";
  if (batch && batch.batchId) rpc("structure/discard", { batchId: batch.batchId }).catch(() => {});
}
function dropBatchesSilently() {
  dropDataBatchSilently();
  dropStructBatchSilently();
}

async function refreshConnections(manual) {
  if (state.refreshing) return;
  state.refreshing = true;
  if (!state.booted) render();
  let error = null;
  try {
    const resp = await rpc("sync/connections");
    state.connections = resp.connections || [];
  } catch (err) {
    error = err;
  }
  state.refreshing = false;
  let lost = false;
  for (const side of ["source", "target"]) {
    const s = state[side];
    if (s.connectionId && !state.connections.some((item) => item.id === s.connectionId)) {
      resetSideState(side);
      lost = true;
    }
  }
  if (lost) {
    resetModeResults();
    if (state.view === "wizard") state.step = 1;
  }
  if (error) toast(errorText(error), "error");
  state.booted = true;
  render();
  if (state.view === "wizard") {
    await Promise.all([ensureConnInfoForSide("source"), ensureConnInfoForSide("target")]);
    await Promise.all([ensureNamespaces("source"), ensureNamespaces("target")]);
  } else if (state.view === "tool" && typeof toolScopeReady === "function") {
    await ensureConnInfoForSide("source");
    await ensureNamespaces("source");
    if (state.tool === "transfer") {
      await ensureConnInfoForSide("target");
      await ensureNamespaces("target");
    }
    if (state.view === "tool") await toolScopeReady();
    render();
  }
}

async function ensureConnInfo(connectionId) {
  if (!connectionId || state.connInfo[connectionId]) return;
  try {
    const info = await rpc("sync/connection_info", { connectionId });
    state.connInfo[connectionId] = info;
  } catch (err) {
    state.connInfo[connectionId] = { serverVersion: "" };
  }
  if (state.booted) render();
}
async function ensureConnInfoForSide(side) {
  const id = state[side].connectionId;
  if (id) await ensureConnInfo(id);
}

async function loadNamespaces(side) {
  const s = state[side];
  const cid = s.connectionId;
  if (!cid) {
    s.namespaces = [];
    s.namespace = "";
    s.nsKey = "";
    return;
  }
  s.loadingNs = true;
  s.error = "";
  render();
  try {
    const resp = await rpc("sync/namespaces", { connectionId: cid });
    if (state[side] !== s || s.connectionId !== cid) return;
    s.namespaceKind = resp.kind || "database";
    s.namespaces = resp.items || [];
    s.nsKey = cid;
    if (!s.namespaces.includes(s.namespace)) {
      s.namespace = resp.default || s.namespaces[0] || "";
    }
    s.tables = [];
    s.tablesKey = "";
    s.tablesLoaded = false;
  } catch (err) {
    if (state[side] !== s) return;
    s.error = t("errLoadNs", { msg: errorText(err) });
    s.namespaces = [];
    s.namespace = "";
    s.nsKey = cid;
  } finally {
    s.loadingNs = false;
  }
  if (state.booted) render();
}
async function ensureNamespaces(side) {
  const s = state[side];
  if (s.connectionId && s.nsKey !== s.connectionId && !s.loadingNs) {
    await loadNamespaces(side);
  }
}

async function onConnectionChange(side, connectionId) {
  const s = state[side];
  if (state.busy || s.connectionId === connectionId) return;
  dropBatchesSilently();
  s.connectionId = connectionId;
  s.namespaces = [];
  s.namespace = "";
  s.nsKey = "";
  s.namespaceKind = "database";
  s.tables = [];
  s.tablesKey = "";
  s.tablesLoaded = false;
  s.error = "";
  state.pairs = [];
  state.structTables = [];
  state.pairsScope = "";
  if (state.step > 1) state.step = 1;
  render();
  if (connectionId) {
    await ensureConnInfo(connectionId);
    await loadNamespaces(side);
  }
}
function onNamespaceChange(side, namespace) {
  const s = state[side];
  if (s.namespace === namespace || state.busy) return;
  dropBatchesSilently();
  s.namespace = namespace;
  s.tables = [];
  s.tablesKey = "";
  s.tablesLoaded = false;
  state.pairs = [];
  state.structTables = [];
  state.pairsScope = "";
  if (state.step > 1) state.step = 1;
  render();
}
function swapSides() {
  if (state.busy) return;
  dropBatchesSilently();
  const temp = state.source;
  state.source = state.target;
  state.target = temp;
  state.pairs = [];
  state.structTables = [];
  state.pairsScope = "";
  if (state.step > 1) state.step = 1;
  render();
  ensureConnInfoForSide("source");
  ensureConnInfoForSide("target");
}

async function loadSideTables(side) {
  const s = state[side];
  const cid = s.connectionId;
  const ns = s.namespace;
  if (!cid || !ns) return false;
  const key = cid + "|" + ns;
  if (s.tablesLoaded && s.tablesKey === key) return true;
  s.loadingTables = true;
  s.error = "";
  try {
    const resp = await rpc("sync/tables", { connectionId: cid, namespace: ns });
    if (s.connectionId !== cid || s.namespace !== ns) return false;
    s.tables = resp.tables || [];
    s.tablesKey = key;
    s.tablesLoaded = true;
    return true;
  } catch (err) {
    s.error = t("errLoadTables", { msg: errorText(err) });
    s.tables = [];
    s.tablesLoaded = false;
    return false;
  } finally {
    s.loadingTables = false;
  }
}

// ---------------------------------------------------------------------------
// navigation
// ---------------------------------------------------------------------------
function goHome() {
  if (state.busy) return;
  if (typeof leaveTool === "function") leaveTool();
  dropBatchesSilently();
  state.view = "home";
  state.modal = null;
  state.step = 1;
  state.pairs = [];
  state.structTables = [];
  state.pairsScope = "";
  render();
}
async function startTool(mode) {
  if (state.busy) return;
  if (typeof leaveTool === "function") leaveTool();
  dropBatchesSilently();
  state.view = "wizard";
  state.mode = mode === "structure" ? "structure" : "data";
  state.step = 1;
  state.modal = null;
  state.compareMode = "preview";
  state.resultFilter = "diff";
  state.continueOnError = false;
  state.pairs = [];
  state.structTables = [];
  state.pairsScope = "";
  const conns = state.connections;
  if (!state.source.connectionId && conns.length) {
    state.source.connectionId = conns[0].id;
  }
  if (!state.target.connectionId && conns.length) {
    state.target.connectionId = (conns[1] || conns[0]).id;
  }
  render();
  await Promise.all([ensureConnInfoForSide("source"), ensureConnInfoForSide("target")]);
  await Promise.all([ensureNamespaces("source"), ensureNamespaces("target")]);
  render();
}
function prevStep() {
  if (state.busy) return;
  if (state.step > 1) {
    state.step -= 1;
    render();
    if (state.step === 3 && state.mode === "data") {
      const entry = currentDataEntry();
      if (entry && entry.status === "ok" && !state.pages[entry.diffId]) loadPage();
    }
  }
}

function buildDataPairs() {
  const src = state.source.tables || [];
  const tgt = state.target.tables || [];
  const used = new Set();
  const rows = [];
  const findTgt = (name) => {
    const exact = tgt.find((item) => item.name === name);
    if (exact) return exact;
    const matches = tgt.filter((item) => item.name.toLowerCase() === String(name).toLowerCase());
    return matches.length === 1 ? matches[0] : null;
  };
  for (const s of src) {
    const m = findTgt(s.name);
    const tn = m ? m.name : "";
    if (tn) used.add(tn);
    rows.push(newDataPair(s.name, tn, !!tn));
  }
  for (const item of tgt) {
    if (!used.has(item.name)) rows.push(newDataPair("", item.name, false));
  }
  rows.sort((a, b) => (a.source || a.target).toLowerCase().localeCompare((b.source || b.target).toLowerCase()));
  state.pairs = rows;
}
function newDataPair(source, target, checked) {
  return {
    id: ++state.pairSeq,
    source,
    target,
    checked: !!checked,
    keyMode: "default",
    fieldMode: "default",
    pairs: null,
    keyPairs: null,
    condition: "",
    srcMeta: null,
    tgtMeta: null,
    metaError: "",
  };
}
function buildStructTables() {
  const names = new Map();
  for (const item of state.source.tables || []) {
    if (item.kind && item.kind !== "table") continue;
    names.set(item.name.toLowerCase(), { name: item.name, sourceExists: true, targetExists: false });
  }
  for (const item of state.target.tables || []) {
    if (item.kind && item.kind !== "table") continue;
    const key = item.name.toLowerCase();
    if (names.has(key)) {
      names.get(key).targetExists = true;
    } else {
      names.set(key, { name: item.name, sourceExists: false, targetExists: true });
    }
  }
  state.structTables = Array.from(names.values())
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    .map((row) => ({ ...row, checked: row.sourceExists }));
}

async function goStep1Next() {
  if (state.busy) return;
  const s = state.source;
  const g = state.target;
  if (!s.connectionId || !g.connectionId) {
    toast(t("errPickConn"), "warn");
    return;
  }
  if (!s.namespace || !g.namespace) {
    toast(t("errPickNs"), "warn");
    return;
  }
  state.busy = { kind: "load", mode: state.mode, title: t("loading"), detail: t("loadingConnections") };
  render();
  const ok1 = await loadSideTables("source");
  const ok2 = await loadSideTables("target");
  state.busy = null;
  if (!ok1 || !ok2) {
    const message = s.error || g.error || t("errLoadTables", { msg: "" });
    toast(message, "error");
    render();
    return;
  }
  const scopeKey = state.mode + ":" + s.connectionId + "|" + s.namespace + "|" + g.connectionId + "|" + g.namespace;
  if (state.mode === "data") {
    if (state.pairsScope !== scopeKey || !state.pairs.length) {
      buildDataPairs();
      state.pairsScope = scopeKey;
    }
    if (!state.pairs.length) {
      toast(t("errNoTables"), "warn");
      render();
      return;
    }
  } else {
    if (state.pairsScope !== scopeKey || !state.structTables.length) {
      buildStructTables();
      state.pairsScope = scopeKey;
    }
    if (!state.structTables.length) {
      toast(t("errNoTables"), "warn");
      render();
      return;
    }
  }
  state.step = 2;
  state.resultFilter = "diff";
  render();
}

// ---------------------------------------------------------------------------
// options modal & mapping modal
// ---------------------------------------------------------------------------
function openOptions() {
  if (state.busy) return;
  state.modal = { type: "options" };
  render();
}
function closeModal() {
  if (state.busy) return;
  state.modal = null;
  render();
}
function autoMapRows(srcMeta, tgtMeta) {
  const used = new Set();
  const pairs = [];
  for (const sc of srcMeta.columns) {
    const tc = tgtMeta.columns.find((c) => c.name === sc.name && !used.has(c.name));
    if (tc) {
      used.add(tc.name);
      pairs.push({ source: sc.name, target: tc.name });
    }
  }
  for (const sc of srcMeta.columns) {
    if (pairs.some((p) => p.source === sc.name)) continue;
    const matches = tgtMeta.columns.filter(
      (c) => !used.has(c.name) && c.name.toLowerCase() === sc.name.toLowerCase(),
    );
    if (matches.length === 1) {
      used.add(matches[0].name);
      pairs.push({ source: sc.name, target: matches[0].name });
    }
  }
  return pairs;
}
function defaultKeysFor(pairs, srcMeta) {
  if (!srcMeta || !srcMeta.primaryKey || !srcMeta.primaryKey.length) return null;
  const keys = [];
  for (const pk of srcMeta.primaryKey) {
    const row = pairs.find((p) => p.source === pk);
    if (!row) return null;
    keys.push({ source: row.source, target: row.target });
  }
  return keys;
}
async function ensurePairMeta(pair) {
  const jobs = [];
  if (!pair.srcMeta || pair.srcMeta.table !== pair.source) {
    jobs.push(
      rpc("sync/table_meta", {
        connectionId: state.source.connectionId,
        namespace: state.source.namespace,
        table: pair.source,
      }).then((meta) => {
        pair.srcMeta = { table: pair.source, meta };
      }),
    );
  }
  if (!pair.tgtMeta || pair.tgtMeta.table !== pair.target) {
    jobs.push(
      rpc("sync/table_meta", {
        connectionId: state.target.connectionId,
        namespace: state.target.namespace,
        table: pair.target,
      }).then((meta) => {
        pair.tgtMeta = { table: pair.target, meta };
      }),
    );
  }
  await Promise.all(jobs);
}
async function openMapping(pairId, tab) {
  if (state.busy) return;
  const pair = state.pairs.find((item) => item.id === pairId);
  if (!pair) return;
  if (!pair.source || !pair.target) {
    toast(t("errIncompletePair", { table: pair.source || pair.target || "" }), "warn");
    return;
  }
  const modal = {
    type: "mapping",
    pairId,
    tab: tab === "keys" ? "keys" : "fields",
    loading: true,
    error: "",
    rows: [],
  };
  state.modal = modal;
  render();
  try {
    await ensurePairMeta(pair);
  } catch (err) {
    if (state.modal !== modal) return;
    modal.loading = false;
    modal.error = t("mapErrLoad", { msg: errorText(err) });
    render();
    return;
  }
  if (state.modal !== modal) return;
  const srcMeta = pair.srcMeta.meta;
  const tgtMeta = pair.tgtMeta.meta;
  let rows;
  if (pair.pairs && pair.pairs.length) {
    const keys = pair.keyPairs || defaultKeysFor(pair.pairs, srcMeta) || [];
    rows = pair.pairs.map((p) => ({
      source: p.source,
      target: p.target,
      key: keys.some((k) => k.source === p.source && k.target === p.target),
    }));
  } else {
    rows = autoMapRows(srcMeta, tgtMeta).map((p) => ({
      source: p.source,
      target: p.target,
      key: (srcMeta.primaryKey || []).includes(p.source),
    }));
    if (pair.keyPairs) {
      rows.forEach((row) => {
        row.key = pair.keyPairs.some((k) => k.source === row.source && k.target === row.target);
      });
    }
  }
  modal.rows = rows;
  modal.loading = false;
  render();
}
function saveMapping() {
  const modal = state.modal;
  if (!modal || modal.type !== "mapping" || modal.loading) return;
  const pair = state.pairs.find((item) => item.id === modal.pairId);
  if (!pair || !pair.srcMeta || !pair.tgtMeta) return;
  const srcMeta = pair.srcMeta.meta;
  const tgtMeta = pair.tgtMeta.meta;
  const rows = modal.rows.filter((row) => row.source || row.target);
  if (!rows.length) {
    modal.error = t("mapErrNoPairs");
    render();
    return;
  }
  if (rows.some((row) => !row.source || !row.target)) {
    modal.error = t("mapErrIncomplete");
    render();
    return;
  }
  const seenSource = new Set();
  const seenTarget = new Set();
  for (const row of rows) {
    if (seenSource.has(row.source)) {
      modal.error = t("mapErrDupSource", { name: row.source });
      render();
      return;
    }
    seenSource.add(row.source);
    if (seenTarget.has(row.target)) {
      modal.error = t("mapErrDupTarget", { name: row.target });
      render();
      return;
    }
    seenTarget.add(row.target);
  }
  const keys = rows.filter((row) => row.key).map((row) => ({ source: row.source, target: row.target }));
  if (!keys.length) {
    modal.error = t("mapErrNoKey");
    render();
    return;
  }
  const cleanPairs = rows.map((row) => ({ source: row.source, target: row.target }));
  const auto = autoMapRows(srcMeta, tgtMeta);
  const fieldDefault = samePairSet(cleanPairs, auto);
  const defKeys = defaultKeysFor(cleanPairs, srcMeta);
  const keyDefault = !!defKeys && samePairSet(keys, defKeys);
  pair.fieldMode = fieldDefault ? "default" : "custom";
  pair.pairs = fieldDefault ? null : cleanPairs;
  pair.keyMode = keyDefault ? "default" : "custom";
  pair.keyPairs = keyDefault ? null : keys;
  pair.metaError = "";
  state.modal = null;
  dropDataBatchSilently();
  render();
}

// ---------------------------------------------------------------------------
// step 2 interactions
// ---------------------------------------------------------------------------
function changePairTable(index, side, value) {
  const pair = state.pairs[index];
  if (!pair) return;
  const wasComplete = !!(pair.source && pair.target);
  const hadEmpty = !pair.source || !pair.target;
  if (side === "source") pair.source = value;
  else pair.target = value;
  pair.srcMeta = null;
  pair.tgtMeta = null;
  pair.pairs = null;
  pair.keyPairs = null;
  pair.keyMode = "default";
  pair.fieldMode = "default";
  pair.metaError = "";
  const complete = !!(pair.source && pair.target);
  if (!complete) pair.checked = false;
  else if (!wasComplete || hadEmpty) pair.checked = true;
  dropDataBatchSilently();
  render();
}
function pairComparePayload(pair) {
  const filter = String(pair.condition || "").trim();
  const base = { connectionId: "", namespace: "", table: "", filter: filter || undefined };
  const payload = {
    source: {
      connectionId: state.source.connectionId,
      namespace: state.source.namespace,
      table: pair.source,
      filter: filter || undefined,
    },
    target: {
      connectionId: state.target.connectionId,
      namespace: state.target.namespace,
      table: pair.target,
      filter: filter || undefined,
    },
  };
  if (pair.fieldMode === "custom" && pair.pairs && pair.pairs.length) {
    payload.pairs = pair.pairs.map((item) => ({ source: item.source, target: item.target }));
  }
  if (pair.keyMode === "custom" && pair.keyPairs && pair.keyPairs.length) {
    payload.keyPairs = pair.keyPairs.map((item) => ({ source: item.source, target: item.target }));
  }
  return payload;
}
function warnIfIncomplete() {
  // Validation happens inside runCompare so it can give specific messages.
}

// ---------------------------------------------------------------------------
// compare (data / structure)
// ---------------------------------------------------------------------------
async function runCompare(forcePreview) {
  if (state.busy) return;
  if (state.mode === "data") await compareData(forcePreview);
  else await compareStructure(forcePreview);
}
function handleDataRpcError(err) {
  const message = errorText(err);
  if (/expired/i.test(message)) {
    toast(t("errBatchExpired"), "error");
    state.batch = null;
    state.pages = {};
    state.previewBatch = null;
    state.report = null;
    state.executed = false;
    state.step = Math.min(state.step, 2);
    render();
    return;
  }
  toast(message, "error");
  render();
}
function handleStructRpcError(err) {
  const message = errorText(err);
  if (/expired/i.test(message)) {
    toast(t("errBatchExpired"), "error");
    state.structBatch = null;
    state.structPreview = null;
    state.structReport = null;
    state.structExecuted = false;
    state.step = Math.min(state.step, 2);
    render();
    return;
  }
  toast(message, "error");
  render();
}
async function compareData(forcePreview) {
  const rows = state.pairs.filter((pair) => pair.checked);
  if (!rows.length) {
    toast(t("errNoPairs"), "warn");
    return;
  }
  if (rows.length > 20) {
    toast(t("errTooMany", { n: 20 }), "warn");
    return;
  }
  for (const pair of rows) {
    if (!pair.source || !pair.target) {
      toast(t("errIncompletePair", { table: pair.source || pair.target || "" }), "warn");
      return;
    }
  }
  if (state.batch) dropDataBatchSilently();
  const payload = {
    tables: rows.map((pair) => pairComparePayload(pair)),
    options: {
      trimSpaces: !!state.options.trimSpaces,
      ignoreCase: !!state.options.ignoreCase,
      nullEqualsEmpty: !!state.options.nullEqualsEmpty,
      maxRows: state.options.maxRows || 100000,
    },
  };
  state.busy = {
    kind: "compare",
    mode: "data",
    title: t("busyCompareData"),
    detail: t("progressWait"),
    done: 0,
    total: rows.length,
    table: "",
  };
  render();
  let resp = null;
  let error = null;
  try {
    resp = await rpc("sync/compare_tables", payload);
  } catch (err) {
    error = err;
  }
  state.busy = null;
  if (error) {
    toast(errorText(error), "error");
    render();
    return;
  }
  state.batch = resp;
  state.pages = {};
  state.previewBatch = null;
  state.report = null;
  state.executed = false;
  state.step4Tab = "script";
  state.resultFilter = "diff";
  let pick = (resp.results || []).findIndex((entry) => entry.status === "ok" && dataChangeTotal(entry) > 0);
  if (pick < 0) pick = (resp.results || []).findIndex((entry) => entry.status === "ok");
  state.current = pick < 0 ? 0 : pick;
  const autoDeploy = !forcePreview && state.compareMode === "deploy";
  if (autoDeploy) {
    state.step = 4;
    state.step4Tab = "script";
    render();
    await prepareDataPreview();
    if (state.previewBatch && state.previewBatch.totalStatements > 0) {
      await runExecuteData();
    } else {
      state.step4Tab = "log";
      render();
    }
    return;
  }
  state.step = 3;
  render();
  const entry = currentDataEntry();
  if (entry && entry.status === "ok") await loadPage();
}

async function compareStructure(forcePreview) {
  const rows = state.structTables.filter((row) => row.checked);
  if (!rows.length) {
    toast(t("errNoPairs"), "warn");
    return;
  }
  if (rows.length > 100) {
    toast(t("errTooMany", { n: 100 }), "warn");
    return;
  }
  if (state.structBatch) dropStructBatchSilently();
  const payload = {
    source: { connectionId: state.source.connectionId, namespace: state.source.namespace },
    target: { connectionId: state.target.connectionId, namespace: state.target.namespace },
    tables: rows.map((row) => row.name),
  };
  state.busy = {
    kind: "compare",
    mode: "structure",
    title: t("busyCompareStruct"),
    detail: t("progressWait"),
    done: 0,
    total: rows.length,
    table: "",
  };
  render();
  let resp = null;
  let error = null;
  try {
    resp = await rpc("structure/compare", payload);
  } catch (err) {
    error = err;
  }
  state.busy = null;
  if (error) {
    toast(errorText(error), "error");
    render();
    return;
  }
  state.structBatch = resp;
  state.structPreview = null;
  state.structReport = null;
  state.structExecuted = false;
  state.structExecRpcError = "";
  state.step4Tab = "script";
  state.resultFilter = "diff";
  const entries = resp.entries || [];
  let pick = entries.findIndex((entry) => entry.status === "ok" && entry.hasChanges);
  if (pick < 0) pick = entries.findIndex((entry) => entry.status === "ok");
  state.structCurrent = pick < 0 ? 0 : pick;
  const autoDeploy = !forcePreview && state.compareMode === "deploy";
  if (autoDeploy) {
    state.step = 4;
    state.step4Tab = "script";
    render();
    await prepareStructPreview();
    if (state.structPreview && state.structPreview.totalStatements > 0) {
      await runExecuteStruct();
    } else {
      state.step4Tab = "log";
      render();
    }
    return;
  }
  state.step = 3;
  render();
}

// ---------------------------------------------------------------------------
// data step 3: pages, selection, preview
// ---------------------------------------------------------------------------
function ensureDataPage(entry) {
  let page = state.pages[entry.diffId];
  if (!page) {
    const changed = dataChangeTotal(entry);
    page = state.pages[entry.diffId] = {
      offset: 0,
      limit: 100,
      filter: changed > 0 ? "diff" : "all",
      rows: [],
      total: 0,
      counts: dataCounts(entry),
      selectedCount: entry.selectedCount || 0,
      selectedByAction: entry.selectedByAction || { insert: 0, update: 0, delete: 0 },
      loading: false,
      loaded: false,
    };
  }
  return page;
}
async function loadPage() {
  const entry = currentDataEntry();
  if (!entry || entry.status !== "ok") return;
  const diffId = entry.diffId;
  const page = ensureDataPage(entry);
  page.loading = true;
  render();
  let resp = null;
  let error = null;
  try {
    resp = await rpc("sync/page", {
      diffId,
      filter: page.filter,
      offset: page.offset,
      limit: page.limit,
    });
  } catch (err) {
    error = err;
  }
  page.loading = false;
  if (error) {
    handleDataRpcError(error);
    return;
  }
  if (state.pages[diffId] !== page) return;
  page.rows = resp.rows || [];
  page.total = resp.total || 0;
  page.counts = resp.counts || page.counts;
  page.selectedCount = resp.selectedCount || 0;
  page.selectedByAction = resp.selectedByAction || {};
  page.loaded = true;
  entry.selectedCount = resp.selectedCount || 0;
  entry.selectedByAction = resp.selectedByAction || {};
  render();
}
function selectDataResult(index) {
  if (!state.batch || state.busy) return;
  const entry = state.batch.results[index];
  if (!entry) return;
  if (state.current === index && state.executed) {
    // still allow switching rows for inspection
  }
  state.current = index;
  render();
  if (entry.status === "ok") {
    const page = state.pages[entry.diffId];
    if (!page || !page.loaded) loadPage();
  }
}
async function dataSelect(diffId, params) {
  if (state.busy || state.executed) return null;
  try {
    const resp = await rpc("sync/select", { diffId, ...params });
    const entry = state.batch.results.find((item) => item.diffId === diffId);
    if (entry) {
      entry.selectedCount = resp.selectedCount || 0;
      entry.selectedByAction = resp.selectedByAction || {};
    }
    const page = state.pages[diffId];
    if (page) {
      page.selectedCount = resp.selectedCount || 0;
      page.selectedByAction = resp.selectedByAction || {};
    }
    state.previewBatch = null;
    state.report = null;
    return resp;
  } catch (err) {
    handleDataRpcError(err);
    return null;
  }
}
async function onRowSelect(rowId, checked) {
  const entry = currentDataEntry();
  if (!entry || entry.status !== "ok" || state.executed || state.busy) return;
  const page = state.pages[entry.diffId];
  const row = page && page.rows.find((item) => item.id === rowId);
  if (row) row.selected = checked;
  const resp = await dataSelect(entry.diffId, { ids: [rowId], value: checked });
  if (!resp && row) row.selected = !checked;
  render();
}
async function onSelectAction(scope) {
  const entry = currentDataEntry();
  if (!entry || entry.status !== "ok" || state.executed || state.busy) return;
  const diffId = entry.diffId;
  let params;
  if (scope === "all") params = { value: true };
  else if (scope === "deletes") params = { actions: ["delete"], value: true };
  else params = { value: false };
  const resp = await dataSelect(diffId, params);
  if (resp) await loadPage();
}
async function onResultTableCheck(index, checked) {
  if (!state.batch || state.executed || state.busy) return;
  const entry = state.batch.results[index];
  if (!entry || entry.status !== "ok") return;
  const resp = await dataSelect(entry.diffId, { value: checked });
  if (resp) render();
}
async function setPreviewFilter(filter) {
  const entry = currentDataEntry();
  if (!entry || entry.status !== "ok" || state.busy) return;
  const page = ensureDataPage(entry);
  if (page.filter === filter) return;
  page.filter = filter;
  page.offset = 0;
  await loadPage();
}
async function shiftPage(dir) {
  const entry = currentDataEntry();
  if (!entry || entry.status !== "ok" || state.busy) return;
  const page = ensureDataPage(entry);
  const next = page.offset + dir * page.limit;
  if (next < 0 || next >= page.total) return;
  page.offset = next;
  await loadPage();
}
async function changePageSize(limit) {
  const entry = currentDataEntry();
  if (!entry || entry.status !== "ok" || state.busy) return;
  const page = ensureDataPage(entry);
  page.limit = limit;
  page.offset = 0;
  await loadPage();
}

async function prepareDataPreview() {
  if (!state.batch) return;
  state.previewLoading = true;
  render();
  let resp = null;
  let error = null;
  try {
    resp = await rpc("sync/preview_batch", { batchId: state.batch.batchId, maxStatements: 2000 });
  } catch (err) {
    error = err;
  }
  state.previewLoading = false;
  if (error) {
    state.previewBatch = null;
    handleDataRpcError(error);
    return;
  }
  state.previewBatch = resp;
  render();
}
async function goStep4Data() {
  if (!state.batch || state.busy) return;
  if (batchSelectedTotal() <= 0) {
    toast(t("errNothingToDeploy"), "warn");
    return;
  }
  state.step = 4;
  state.step4Tab = "script";
  state.previewBatch = null;
  render();
  await prepareDataPreview();
}
async function runExecuteData() {
  if (!state.batch || state.busy || state.executed) return;
  const total = state.previewBatch ? state.previewBatch.totalStatements : batchSelectedTotal();
  if (total <= 0) return;
  state.busy = {
    kind: "execute",
    mode: "data",
    title: t("busyDeployData"),
    detail: t("progressWait"),
    done: 0,
    total,
    table: "",
  };
  render();
  let resp = null;
  let error = null;
  try {
    resp = await rpc("sync/execute_batch", {
      batchId: state.batch.batchId,
      continueOnError: !!state.continueOnError,
    });
  } catch (err) {
    error = err;
  }
  state.busy = null;
  if (error) {
    state.report = {
      success: false,
      total: 0,
      executed: 0,
      failed: 0,
      tables: [],
      error: errorText(error),
      rpcError: true,
    };
    state.executed = true;
    state.step4Tab = "log";
    render();
    toast(errorText(error), "error");
    return;
  }
  state.report = resp;
  state.executed = true;
  state.step4Tab = "log";
  render();
}

// ---------------------------------------------------------------------------
// structure interactions
// ---------------------------------------------------------------------------
async function toggleStructSelect(index, checked) {
  if (!state.structBatch || state.busy || state.structExecuted) return;
  try {
    const resp = await rpc("structure/select", {
      batchId: state.structBatch.batchId,
      index,
      selected: checked,
    });
    const entry = state.structBatch.entries[index];
    if (entry) entry.selected = !!resp.selected;
    state.structPreview = null;
    state.structReport = null;
    render();
  } catch (err) {
    handleStructRpcError(err);
  }
}
function selectStructResult(index) {
  if (!state.structBatch || state.busy) return;
  if (!state.structBatch.entries[index]) return;
  state.structCurrent = index;
  render();
}
async function prepareStructPreview() {
  if (!state.structBatch) return;
  state.structPreviewLoading = true;
  render();
  let resp = null;
  let error = null;
  try {
    resp = await rpc("structure/preview", { batchId: state.structBatch.batchId });
  } catch (err) {
    error = err;
  }
  state.structPreviewLoading = false;
  if (error) {
    state.structPreview = null;
    handleStructRpcError(error);
    return;
  }
  state.structPreview = resp;
  render();
}
async function goStep4Struct() {
  if (!state.structBatch || state.busy) return;
  if (structSelectedTotal() <= 0) {
    toast(t("errNothingToDeploy"), "warn");
    return;
  }
  state.step = 4;
  state.step4Tab = "script";
  state.structPreview = null;
  render();
  await prepareStructPreview();
}
async function runExecuteStruct() {
  if (!state.structBatch || state.busy || state.structExecuted) return;
  const total = state.structPreview ? state.structPreview.totalStatements : structSelectedTotal();
  if (total <= 0) return;
  state.busy = {
    kind: "execute",
    mode: "structure",
    title: t("busyDeployStruct"),
    detail: t("progressWait"),
    done: 0,
    total,
    table: "",
  };
  render();
  let resp = null;
  let error = null;
  try {
    resp = await rpc("structure/execute", {
      batchId: state.structBatch.batchId,
      continueOnError: !!state.continueOnError,
    });
  } catch (err) {
    error = err;
  }
  state.busy = null;
  if (error) {
    state.structReport = { error: errorText(error), rpcError: true, tables: [] };
    state.structExecuted = true;
    state.structExecRpcError = errorText(error);
    state.step4Tab = "log";
    render();
    toast(errorText(error), "error");
    return;
  }
  state.structReport = resp;
  state.structExecuted = true;
  if (state.structBatch && state.structBatch.entries) {
    state.structBatch.entries.forEach((entry) => {
      if (entry.selected && entry.status === "ok" && entry.statements && entry.statements.length) {
        entry.executed = true;
      }
    });
  }
  state.step4Tab = "log";
  render();
}

async function copyScript() {
  const bridge = window.dbxPlugin;
  let sql = "";
  if (state.mode === "data" && state.previewBatch) sql = state.previewBatch.sql || "";
  if (state.mode === "structure" && state.structPreview) sql = state.structPreview.sql || "";
  if (!sql) return;
  try {
    if (bridge && typeof bridge.copy === "function") {
      await bridge.copy(sql);
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(sql);
    } else {
      throw new Error("clipboard unavailable");
    }
    toast(t("copiedToast"), "ok");
  } catch (err) {
    toast(t("copyFailed", { msg: errorText(err) }), "error");
  }
}

// ---------------------------------------------------------------------------
// rendering helpers
// ---------------------------------------------------------------------------
const SQL_KEYWORDS = new Set(
  (
    "DELETE UPDATE INSERT INTO SET WHERE VALUES AND OR NOT NULL IS IN EXISTS SELECT FROM LIMIT OFFSET " +
    "CREATE TABLE ALTER ADD COLUMN DROP PRIMARY KEY CONSTRAINT INDEX UNIQUE RENAME TO IF EXISTS " +
    "DEFAULT AUTO_INCREMENT GENERATED ALWAYS BY AS IDENTITY CURRENT_TIMESTAMP CASCADE RESTRICT " +
    "TYPE SET DEFAULT DROP NOT NULL USING CHECK REFERENCES ON CONSTRAINT"
  ).split(" "),
);
function highlightSql(sql) {
  const text = String(sql || "");
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === quote) {
          if (text[j + 1] === quote && quote !== "`") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        if (quote === "'" && text[j] === "\\" && text[i] === "'") {
          j += 2;
          continue;
        }
        j += 1;
      }
      const cls = quote === "`" ? "sql-comment" : "sql-string";
      out += '<span class="' + cls + '">' + esc(text.slice(i, j)) + "</span>";
      i = j;
      continue;
    }
    if (text[i] === "-" && text[i + 1] === "-") {
      let j = text.indexOf("\n", i);
      if (j < 0) j = text.length;
      out += '<span class="sql-comment">' + esc(text.slice(i, j)) + "</span>";
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1]))) {
      let j = i;
      while (j < text.length && /[0-9.]/.test(text[j])) j++;
      out += '<span class="sql-number">' + esc(text.slice(i, j)) + "</span>";
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
      const word = text.slice(i, j);
      if (SQL_KEYWORDS.has(word.toUpperCase())) {
        out += '<span class="sql-keyword">' + esc(word) + "</span>";
      } else {
        out += esc(word);
      }
      i = j;
      continue;
    }
    out += esc(ch);
    i += 1;
  }
  return out;
}
function cellPlain(cell) {
  if (!cell || cell.t === "null") return "NULL";
  if (cell.t === "bytes") return "BLOB (" + (cell.n || 0) + ")";
  if (cell.t === "bool") return cell.v === "1" ? "true" : "false";
  return String(cell.v === null || cell.v === undefined ? "" : cell.v);
}
function valueHtml(cell) {
  if (!cell || cell.t === "null") return '<span class="v v--null">' + esc(t("valueNull")) + "</span>";
  if (cell.t === "bytes") return '<span class="v v--blob">' + esc(t("valueBlob", { n: cell.n || 0 })) + "</span>";
  if (cell.t === "bool") return '<span class="v">' + (cell.v === "1" ? "true" : "false") + "</span>";
  return '<span class="v">' + esc(cell.v === null || cell.v === undefined ? "" : cell.v) + "</span>";
}
function cellTitle(s, tg) {
  return t("cellTitle", { s: cellPlain(s), t: cellPlain(tg) });
}
function actionLabel(action) {
  const map = { insert: "actInsert", update: "actUpdate", delete: "actDelete", same: "actSame" };
  return t(map[action] || "actSame");
}
function actionBadge(action) {
  return '<span class="chg-badge chg-badge--' + (action === "insert" ? "add" : action === "delete" ? "drop" : action === "update" ? "modify" : "same") + '">' + esc(actionLabel(action)) + "</span>";
}
function countHtml(value, kind, prefix) {
  const n = Number(value) || 0;
  const cls = n > 0 ? "pos-" + (prefix + kind) : "zero";
  return '<span class="cnt ' + cls + '">' + n + "</span>";
}
function stepLabels() {
  if (state.mode === "structure") {
    return [t("step1"), t("step2Struct"), t("step3Struct"), t("step4")];
  }
  return [t("step1"), t("step2"), t("step3"), t("step4")];
}
function renderSteps() {
  const labels = stepLabels();
  return (
    '<div class="steps">' +
    labels
      .map((label, index) => {
        const num = index + 1;
        const cls = num === state.step ? "active" : num < state.step ? "done" : "";
        return (
          '<div class="step-chip ' +
          cls +
          '"><span class="num">' +
          (num < state.step ? "✓" : num) +
          "</span><span>" +
          esc(label) +
          "</span></div>"
        );
      })
      .join("") +
    "</div>"
  );
}
function renderHeader() {
  const count = state.connections.length;
  return (
    '<header class="topbar">' +
    '<div class="brand"><span class="brand-icon">' +
    icon(state.mode === "structure" && state.view === "wizard" ? "structure" : "data") +
    '</span><div><div class="brand-title">' +
    esc(t("appName")) +
    '</div><div class="brand-sub">' +
    esc(t("appSub")) +
    "</div></div></div>" +
    '<div class="topbar-right">' +
    '<span class="conn-pill ' +
    (count ? "ok" : "") +
    '"><span class="dot"></span>' +
    esc(count ? t("openConns", { n: count }) : t("noConns")) +
    "</span>" +
    '<button class="btn small" data-act="refresh">' +
    icon("refresh") +
    esc(t("refresh")) +
    "</button>" +
    "</div></header>"
  );
}
function renderHome() {
  if (!state.booted) {
    return '<div class="page"><div class="page-inner"><div class="empty-state">' + esc(t("loadingConnections")) + "</div></div></div>";
  }
  const count = state.connections.length;
  const ready = count > 0;
  return (
    '<div class="page"><div class="page-inner">' +
    '<div class="home-hero"><h1>' +
    esc(t("homeTitle")) +
    "</h1><p>" +
    esc(t("homeHint")) +
    "</p></div>" +
    '<div class="home-banner ' +
    (ready ? "" : "warn") +
    '">' +
    (ready ? esc(t("homeReady", { n: count })) : esc(t("homeNoConnTip"))) +
    "</div>" +
    (ready || typeof connGuideHtml !== "function" ? "" : connGuideHtml()) +
    '<div class="tool-grid">' +
    '<div class="tool-card"><span class="tool-icon">' +
    icon("data") +
    "</span><h2>" +
    esc(t("dataCardTitle")) +
    "</h2><p>" +
    esc(t("dataCardDesc")) +
    '</p><div class="tool-meta"><span>' +
    esc(t("dataCardMeta")) +
    '</span></div><button class="btn primary" data-act="start-tool" data-mode="data">' +
    esc(t("dataCardAction")) +
    " " +
    icon("arrow") +
    "</button></div>" +
    '<div class="tool-card struct"><span class="tool-icon">' +
    icon("structure") +
    "</span><h2>" +
    esc(t("structCardTitle")) +
    "</h2><p>" +
    esc(t("structCardDesc")) +
    '</p><div class="tool-meta"><span>' +
    esc(t("structCardMeta")) +
    '</span></div><button class="btn primary" data-act="start-tool" data-mode="structure">' +
    esc(t("structCardAction")) +
    " " +
    icon("arrow") +
    "</button></div>" +
    "</div>" +
    '<div class="tool-section"><div class="tool-section-head"><h2>' +
    esc(t("toolSectionTitle")) +
    '</h2><span class="hint">' +
    esc(t("toolSectionHint")) +
    '</span></div><div class="tool-mini-grid">' +
    (typeof renderToolCards === "function" ? renderToolCards() : "") +
    "</div></div>" +
    '<div class="home-foot">' +
    esc(t("homeHint")) +
    "</div>" +
    "</div></div>"
  );
}

// ---------- step 1 ----------
function renderSideCard(side) {
  const s = state[side];
  const conn = selectedConn(s.connectionId);
  const info = state.connInfo[s.connectionId] || {};
  const isSource = side === "source";
  const title = isSource ? t("sourceTitle") : t("targetTitle");
  const sub = isSource ? t("sourceSub") : t("targetSub");
  const connOptions =
    '<option value="">' +
    esc(t("pickConnection")) +
    "</option>" +
    state.connections
      .map(
        (item) =>
          '<option value="' +
          esc(item.id) +
          '"' +
          (item.id === s.connectionId ? " selected" : "") +
          ">" +
          esc(connectionLabel(item)) +
          "</option>",
      )
      .join("");
  let selects = "";
  if (conn && conn.dialect === "postgres") {
    selects =
      '<div class="scope-field"><label>' +
      esc(t("databaseLabel")) +
      '</label><select disabled><option>' +
      esc(conn.database || "—") +
      "</option></select></div>" +
      '<div class="scope-field"><label>' +
      esc(t("schemaLabel")) +
      '</label><select data-change="side-ns" data-side="' +
      side +
      '"' +
      (s.loadingNs || !s.namespaces.length ? " disabled" : "") +
      ">" +
      (s.namespaces.length
        ? s.namespaces
            .map(
              (ns) =>
                '<option value="' +
                esc(ns) +
                '"' +
                (ns === s.namespace ? " selected" : "") +
                ">" +
                esc(ns) +
                "</option>",
            )
            .join("")
        : '<option value="">' + esc(s.loadingNs ? t("loading") : t("noNamespace")) + "</option>") +
      "</select></div>";
  } else {
    selects =
      '<div class="scope-field"><label>' +
      esc(t("databaseLabel")) +
      '</label><select data-change="side-ns" data-side="' +
      side +
      '"' +
      (s.loadingNs || !s.namespaces.length ? " disabled" : "") +
      ">" +
      (s.namespaces.length
        ? s.namespaces
            .map(
              (ns) =>
                '<option value="' +
                esc(ns) +
                '"' +
                (ns === s.namespace ? " selected" : "") +
                ">" +
                esc(ns) +
                "</option>",
            )
            .join("")
        : '<option value="">' +
          esc(
            s.loadingNs
              ? t("loading")
              : !state[side].connectionId
                ? t("pickConnection")
                : t("noNamespace"),
          ) +
          "</option>") +
      "</select></div>";
  }
  const hostText = conn
    ? conn.dialect === "sqlite"
      ? baseName(conn.database || "")
      : conn.host || "—"
    : "—";
  const dbText = conn ? (conn.dialect === "postgres" ? conn.database : s.namespace || conn.database || "—") : "—";
  const infoRows = [
    [t("infoType"), conn ? dialectLabel(conn.dialect) : "—"],
    [t("infoName"), conn ? conn.name : "—"],
    [t("infoHost"), hostText],
    [t("infoPort"), conn && conn.dialect !== "sqlite" ? String(conn.port || "—") : "—"],
    [t("infoDb"), dbText],
    [t("infoUser"), conn && conn.username ? conn.username : "—"],
    [t("infoVersion"), info.serverVersion || (s.connectionId ? t("loading") : "—")],
  ];
  return (
    '<section class="scope-card scope-card--' +
    side +
    '">' +
    '<div class="scope-head"><h3>' +
    esc(title) +
    '</h3><span class="hint">' +
    esc(sub) +
    "</span></div>" +
    '<div class="scope-field"><label>' +
    esc(t("connectionLabel")) +
    '</label><select data-change="side-conn" data-side="' +
    side +
    '">' +
    connOptions +
    "</select></div>" +
    '<div class="scope-fields">' +
    selects +
    "</div>" +
    (s.error ? '<div class="error-text">' + esc(s.error) + "</div>" : "") +
    '<div class="info-box"><h4>' +
    esc(t("infoTitle")) +
    '</h4><dl class="info-grid">' +
    infoRows
      .map((row) => "<dt>" + esc(row[0]) + "</dt><dd>" + esc(row[1]) + "</dd>")
      .join("") +
    "</dl></div></section>"
  );
}
function renderStep1() {
  return (
    '<div class="step-inner grow-scroll"><div class="step1-wrap">' +
    '<div class="step-hint">' +
    esc(t("step1Hint")) +
    "</div>" +
    (state.connections.length || typeof connGuideHtml !== "function" ? "" : connGuideHtml()) +
    '<div class="scope-grid">' +
    renderSideCard("source") +
    '<div class="swap-wrap"><button class="swap-btn" data-act="swap" title="' +
    esc(t("swapTitle")) +
    '">' +
    icon("swap") +
    "</button></div>" +
    renderSideCard("target") +
    "</div>" +
    '<div class="step1-note">' +
    esc(t("optRulesHint")) +
    "</div>" +
    "</div></div>"
  );
}
function renderWizardFooter(buttons, info) {
  return (
    '<div class="wizard-foot"><div class="foot-info">' +
    esc(info || "") +
    "</div>" +
    buttons +
    "</div>"
  );
}
function renderStep1Footer() {
  return (
    '<div class="wizard-foot">' +
    '<button class="btn" data-act="options">' +
    esc(t("optionsBtn")) +
    "</button>" +
    '<div class="foot-info"></div>' +
    '<button class="btn primary" data-act="step1-next" ' +
    (state.busy ? "disabled" : "") +
    ">" +
    esc(t("nextBtn")) +
    "</button>" +
    "</div>"
  );
}

// ---------- step 2 (data) ----------
function renderMappingCell(pair, kind) {
  const custom = kind === "keys" ? pair.keyMode === "custom" : pair.fieldMode === "custom";
  const count = kind === "keys" ? (pair.keyPairs ? pair.keyPairs.length : 0) : (pair.pairs ? pair.pairs.length : 0);
  const label = custom ? t("mappingCustom", { n: count }) : t("mappingDefault");
  const disabled = !pair.source || !pair.target;
  return (
    '<button class="map-link ' +
    (custom ? "custom" : "") +
    '" data-act="open-mapping" data-id="' +
    pair.id +
    '" data-tab="' +
    kind +
    '"' +
    (disabled ? " disabled" : "") +
    ">" +
    esc(label) +
    (custom ? '<span class="count-badge">' + count + "</span>" : "") +
    "</button>"
  );
}
function renderStep2Data() {
  const srcTables = state.source.tables || [];
  const tgtTables = state.target.tables || [];
  const srcOpts = (current) =>
    '<option value="">' +
    esc(t("tableSelectEmpty")) +
    "</option>" +
    srcTables
      .map(
        (item) =>
          '<option value="' +
          esc(item.name) +
          '"' +
          (item.name === current ? " selected" : "") +
          ">" +
          esc(item.name) +
          "</option>",
      )
      .join("");
  const tgtOpts = (current) =>
    '<option value="">' +
    esc(t("tableSelectEmpty")) +
    "</option>" +
    tgtTables
      .map(
        (item) =>
          '<option value="' +
          esc(item.name) +
          '"' +
          (item.name === current ? " selected" : "") +
          ">" +
          esc(item.name) +
          "</option>",
      )
      .join("");
  const rows = state.pairs
    .map((pair, index) => {
      const srcValid = !pair.source || srcTables.some((item) => item.name === pair.source);
      const tgtValid = !pair.target || tgtTables.some((item) => item.name === pair.target);
      return (
        '<tr data-pair-index="' +
        index +
        '"><td class="c-check"><input type="checkbox" data-change="pair-check" data-index="' +
        index +
        '"' +
        (pair.checked ? " checked" : "") +
        (pair.source && pair.target ? "" : " disabled") +
        ' aria-label="' +
        esc(t("colCheck")) +
        '"></td>' +
        '<td><select class="cell-select" data-change="pair-table" data-index="' +
        index +
        '" data-side="source">' +
        (srcValid ? "" : '<option value="' + esc(pair.source) + '" selected>' + esc(pair.source) + " (?)</option>") +
        srcOpts(pair.source) +
        "</select></td>" +
        '<td><select class="cell-select" data-change="pair-table" data-index="' +
        index +
        '" data-side="target">' +
        (tgtValid ? "" : '<option value="' + esc(pair.target) + '" selected>' + esc(pair.target) + " (?)</option>") +
        tgtOpts(pair.target) +
        "</select></td>" +
        "<td>" +
        renderMappingCell(pair, "keys") +
        "</td><td>" +
        renderMappingCell(pair, "fields") +
        "</td>" +
        '<td><input class="cell-input" type="text" data-input="pair-condition" data-index="' +
        index +
        '" value="' +
        esc(pair.condition || "") +
        '" placeholder="' +
        esc(t("conditionPh")) +
        '"></td></tr>'
      );
    })
    .join("");
  const checkedCount = state.pairs.filter((pair) => pair.checked).length;
  const body = state.pairs.length
    ? '<table class="grid"><thead><tr>' +
      '<th class="c-check"></th><th style="min-width:210px">' +
      esc(t("colSourceTable")) +
      '</th><th style="min-width:210px">' +
      esc(t("colTargetTable")) +
      "</th><th>" +
      esc(t("colKeyMap")) +
      "</th><th>" +
      esc(t("colFieldMap")) +
      "</th><th>" +
      esc(t("colCondition")) +
      "</th></tr></thead><tbody>" +
      rows +
      "</tbody></table>"
    : '<div class="empty-state">' + esc(t("errNoTables")) + "</div>";
  return (
    '<div class="step-inner"><div class="table-filter-bar"><span class="hint grow">' +
    esc(t("dataStep2Hint")) +
    '</span><span class="hint nowrap">' +
    esc(t("selectedTables", { n: checkedCount, total: state.pairs.length })) +
    "</span></div>" +
    '<div class="grid-wrap">' +
    body +
    "</div>" +
    '<div class="compare-bar">' +
    '<label class="radio"><input type="radio" name="compare-mode" value="preview" data-change="compare-mode"' +
    (state.compareMode === "preview" ? " checked" : "") +
    '><span>' +
    esc(t("comparePreview")) +
    ' <span class="radio-desc">- ' +
    esc(t("radioPreviewDesc")) +
    "</span></span></label>" +
    '<label class="radio"><input type="radio" name="compare-mode" value="deploy" data-change="compare-mode"' +
    (state.compareMode === "deploy" ? " checked" : "") +
    '><span>' +
    esc(t("compareDeploy")) +
    ' <span class="radio-desc">- ' +
    esc(t("radioDeployDesc")) +
    "</span></span></label>" +
    "</div></div>"
  );
}
function renderStep2DataFooter() {
  const label = state.compareMode === "deploy" ? t("compareDeploy") : t("comparePreview");
  return (
    '<div class="wizard-foot">' +
    '<button class="btn" data-act="prev-step"' +
    (state.busy ? " disabled" : "") +
    ">" +
    esc(t("prevBtn")) +
    "</button>" +
    '<div class="foot-info"></div>' +
    '<button class="btn primary" data-act="compare"' +
    (state.busy ? " disabled" : "") +
    ">" +
    esc(label) +
    "</button>" +
    "</div>"
  );
}

// ---------- step 2 (structure) ----------
function renderStep2Struct() {
  const rows = state.structTables
    .map((row, index) => {
      let note = t("structBoth");
      let noteCls = "hint";
      if (!row.targetExists) note = t("structOnlySource");
      else if (!row.sourceExists) {
        note = t("structOnlyTarget");
        noteCls = "mapping-error";
      }
      return (
        '<tr><td class="c-check"><input type="checkbox" data-change="struct-check" data-index="' +
        index +
        '"' +
        (row.checked ? " checked" : "") +
        ' aria-label="' +
        esc(t("colCheck")) +
        '"></td><td style="font-weight:600">' +
        esc(row.name) +
        '</td><td><span class="' +
        (row.sourceExists ? "status-yes" : "status-no") +
        '">' +
        esc(row.sourceExists ? t("structExists") : t("structNotExists")) +
        '</span></td><td><span class="' +
        (row.targetExists ? "status-yes" : "status-no") +
        '">' +
        esc(row.targetExists ? t("structExists") : t("structNotExists")) +
        '</span></td><td><span class="' +
        noteCls +
        '">' +
        esc(note) +
        "</span></td></tr>"
      );
    })
    .join("");
  const checkedCount = state.structTables.filter((row) => row.checked).length;
  return (
    '<div class="step-inner"><div class="table-filter-bar"><span class="hint grow">' +
    esc(t("structStep2Hint")) +
    '</span><span class="hint nowrap">' +
    esc(t("selectedTables", { n: checkedCount, total: state.structTables.length })) +
    "</span></div>" +
    '<div class="grid-wrap">' +
    (state.structTables.length
      ? '<table class="grid"><thead><tr><th class="c-check"></th><th style="min-width:220px">' +
        esc(t("colTable")) +
        '</th><th style="width:90px">' +
        esc(t("resColSource")) +
        '</th><th style="width:90px">' +
        esc(t("resColTarget")) +
        "</th><th>" +
        esc(t("colStatus")) +
        "</th></tr></thead><tbody>" +
        rows +
        "</tbody></table>"
      : '<div class="empty-state">' + esc(t("errNoTables")) + "</div>") +
    "</div>" +
    '<div class="compare-bar">' +
    '<label class="radio"><input type="radio" name="compare-mode" value="preview" data-change="compare-mode"' +
    (state.compareMode === "preview" ? " checked" : "") +
    '><span>' +
    esc(t("comparePreview")) +
    ' <span class="radio-desc">- ' +
    esc(t("radioPreviewDesc")) +
    "</span></span></label>" +
    '<label class="radio"><input type="radio" name="compare-mode" value="deploy" data-change="compare-mode"' +
    (state.compareMode === "deploy" ? " checked" : "") +
    '><span>' +
    esc(t("compareDeploy")) +
    ' <span class="radio-desc">- ' +
    esc(t("radioDeployDesc")) +
    "</span></span></label>" +
    "</div></div>"
  );
}

// ---------- result filtering (shared) ----------
function entryVisible(entry) {
  const ok = entry.status === "ok";
  if (state.resultFilter === "all") return true;
  if (state.mode === "data") {
    const changed = ok && dataChangeTotal(entry) > 0;
    if (state.resultFilter === "same") return ok && !changed;
    return changed;
  }
  const changed = ok && !!entry.hasChanges;
  if (state.resultFilter === "same") return ok && !changed;
  return changed;
}
function applyResultFilter(filter) {
  state.resultFilter = filter === "same" || filter === "all" ? filter : "diff";
  const entries = state.mode === "data" ? (state.batch ? state.batch.results : []) : state.structBatch ? state.structBatch.entries : [];
  const visible = entries.map((entry, index) => ({ entry, index })).filter((item) => entryVisible(item.entry));
  if (state.mode === "data") {
    if (visible.length && !visible.some((item) => item.index === state.current)) {
      state.current = visible[0].index;
      render();
      const entry = currentDataEntry();
      if (entry && entry.status === "ok") loadPage();
      return;
    }
  } else if (visible.length && !visible.some((item) => item.index === state.structCurrent)) {
    state.structCurrent = visible[0].index;
  }
  render();
}
function renderResultToolbar() {
  return (
    '<div class="result-toolbar">' +
    '<label class="check"><input type="checkbox" data-change="show-same"' +
    (state.resultFilter === "all" ? " checked" : "") +
    "><span>" +
    esc(t("showSame")) +
    "</span></label>" +
    '<select data-change="result-filter" aria-label="' +
    esc(t("colStatus")) +
    '">' +
    ['diff', 'same', 'all']
      .map(
        (value) =>
          '<option value="' +
          value +
          '"' +
          (state.resultFilter === value ? " selected" : "") +
          ">" +
          esc(value === "diff" ? t("filterDiff") : value === "same" ? t("filterSame") : t("filterAll")) +
          "</option>",
      )
      .join("") +
    "</select>" +
    '<span class="hint grow"></span>' +
    "</div>"
  );
}

// ---------- step 3 (data) ----------
function renderPreviews(entry, page) {
  const listed = (state.batch.results || []).filter((item, index) => entryVisible(item));
  if (!listed.length) {
    const allSame = entry.status === "ok" && dataChangeTotal(entry) === 0;
    return (
      '<div class="empty-state">' +
      (allSame && state.resultFilter === "diff"
        ? '<div class="title">' + esc(t("allSameData")) + '</div><div class="hint">' + esc(t("allSameDataHint")) + "</div>"
        : esc(t("emptyResultFilter"))) +
      "</div>"
    );
  }
  if (entry.status !== "ok") {
    return (
      '<div class="empty-state"><div class="title" style="color:var(--error)">' +
      esc(t("tableErrorLabel")) +
      '</div><div class="hint">' +
      esc(entry.error || "") +
      '</div><div class="hint">' +
      esc(t("tableErrorHint")) +
      "</div></div>"
    );
  }
  const counts = dataCounts(entry);
  const changed = dataChangeTotal(entry);
  if (!page || (!page.loaded && !page.loading)) {
    return '<div class="empty-state">' + esc(t("loadPage")) + "</div>";
  }
  const columns = entry.columns || [];
  const rows = page.rows || [];
  const filterTabs = [
    { key: "diff", label: t("filterOnlyDiff"), n: changed },
    { key: "all", label: t("filterAllRows"), n: counts.total || 0 },
    { key: "insert", label: t("actInsert"), n: counts.insert || 0 },
    { key: "update", label: t("actUpdate"), n: counts.update || 0 },
    { key: "delete", label: t("actDelete"), n: counts.delete || 0 },
    { key: "same", label: t("actSame"), n: counts.same || 0 },
  ];
  const locked = state.executed || !!state.busy;
  const headCells =
    '<th class="c-check"><input type="checkbox" data-change="page-select-all" aria-label="' +
    esc(t("colCheck")) +
    '" ' +
    (page.rows.length && page.rows.every((row) => row.selected || row.action === "same") && rows.some((row) => row.selected)
      ? "checked"
      : "") +
    "></th>" +
    columns
      .map(
        (col) =>
          '<th title="' +
          esc(col.source + " → " + col.target + " (" + col.sourceType + " → " + col.targetType + ")") +
          '">' +
          esc(col.target) +
          (col.key ? '<span class="th-key">' + esc(t("keyShort")) + "</span>" : "") +
          "</th>",
      )
      .join("");
  const rowHtml = rows
    .map((row) => {
      const selectable = row.action !== "same";
      const leftCells = columns
        .map((col, index) => {
          const cell = row.cells[index] || {};
          const hasSource = cell.s !== null && cell.s !== undefined;
          let cls = "";
          if (row.action === "insert") cls = "changed-new";
          else if (row.action === "update" && cell.changed && !col.key) cls = "changed-new";
          const html = hasSource ? valueHtml(cell.s) : '<span class="cell-na">—</span>';
          return '<td class="' + cls + '" title="' + esc(cellTitle(cell.s, cell.t)) + '">' + html + "</td>";
        })
        .join("");
      const rowCls = ["row-" + row.action, row.selected ? "is-selected" : ""].join(" ");
      return (
        '<tr class="' +
        rowCls +
        '"><td class="c-check"><input type="checkbox" data-change="row-select" data-id="' +
        row.id +
        '"' +
        (row.selected ? " checked" : "") +
        (locked || !selectable ? " disabled" : "") +
        ' aria-label="' +
        esc(t("colSelect")) +
        '"></td>' +
        leftCells +
        "</tr>"
      );
    })
    .join("");
  const from = page.total === 0 ? 0 : page.offset + 1;
  const to = page.total === 0 ? 0 : Math.min(page.total, page.offset + rows.length);
  const pageSizes = [50, 100, 200, 500];
  return (
    '<div class="preview-head">' +
    '<span class="tag tag--source">' +
    esc(t("previewSource")) +
    "</span><span class=\"tag tag--soft\">" +
    esc(entry.sourceTable ? refLabel(entry.sourceTable) : "—") +
    "</span>" +
    icon("arrow") +
    '<span class="tag tag--target">' +
    esc(t("previewTarget")) +
    "</span><span class=\"tag tag--soft\">" +
    esc(entry.targetTable ? refLabel(entry.targetTable) : "—") +
    "</span>" +
    '<span class="spacer"></span>' +
    '<span class="hint">' +
    esc(t("selectedSummary", { n: entry.selectedCount || 0, total: changed })) +
    "</span>" +
    "</div>" +
    '<div class="preview-toolbar-row">' +
    '<div class="mini-tabs">' +
    filterTabs
      .map(
        (tab) =>
          '<button class="mini-tab ' +
          (page.filter === tab.key ? "active" : "") +
          '" data-act="set-filter" data-filter="' +
          tab.key +
          '">' +
          esc(tab.label) +
          ' <span class="n">' +
          tab.n +
          "</span></button>",
      )
      .join("") +
    "</div>" +
    '<span class="spacer" style="flex:1"></span>' +
    '<button class="btn small" data-act="select-rows-action" data-scope="all"' +
    (locked ? " disabled" : "") +
    ">" +
    esc(t("selectAllTable")) +
    "</button>" +
    '<button class="btn small" data-act="select-rows-action" data-scope="none"' +
    (locked ? " disabled" : "") +
    ">" +
    esc(t("selectNoneTable")) +
    "</button>" +
    '<button class="btn small" data-act="select-rows-action" data-scope="deletes"' +
    (locked ? " disabled" : "") +
    ">" +
    esc(t("selectDeletesTable")) +
    "</button>" +
    "</div>" +
    '<div class="preview-split">' +
    '<div class="pv-pane"><div class="pv-pane-head"><span class="tag tag--source">' +
    esc(t("previewSource")) +
    "</span><span>" +
    esc(entry.sourceTable ? refLabel(entry.sourceTable) : "—") +
    "</span></div>" +
    '<div class="pv-scroll">' +
    (page.loading
      ? '<div class="pv-empty">' + esc(t("loadPage")) + "</div>"
      : rows.length
        ? '<table class="pv-table"><thead><tr>' +
          headCells +
          "</tr></thead><tbody>" +
          rowHtml +
          "</tbody></table>"
        : '<div class="pv-empty">' + esc(t("emptyGrid")) + "</div>") +
    "</div></div>" +
    '<div class="pv-pane"><div class="pv-pane-head"><span class="tag tag--target">' +
    esc(t("previewTarget")) +
    "</span><span>" +
    esc(entry.targetTable ? refLabel(entry.targetTable) : "—") +
    "</span></div>" +
    '<div class="pv-scroll" id="pv-target-scroll">' +
    (page.loading
      ? '<div class="pv-empty">' + esc(t("loadPage")) + "</div>"
      : rows.length
        ? '<table class="pv-table" data-mirror="1"><thead><tr><th class="c-check c-spacer"></th>' +
          columns
            .map(
              (col) =>
                '<th title="' +
                esc(col.source + " → " + col.target + " (" + col.sourceType + " → " + col.targetType + ")") +
                '">' +
                esc(col.target) +
                (col.key ? '<span class="th-key">' + esc(t("keyShort")) + "</span>" : "") +
                "</th>",
            )
            .join("") +
          "</tr></thead><tbody>" +
          rows
            .map((row) => {
              const right = columns
                .map((col, index) => {
                  const cell = row.cells[index] || {};
                  const hasTarget = cell.t !== null && cell.t !== undefined;
                  let cls = "";
                  if (row.action === "delete") cls = "changed-old";
                  else if (row.action === "update" && cell.changed && !col.key) cls = "changed-old";
                  const html = hasTarget ? valueHtml(cell.t) : '<span class="cell-na">—</span>';
                  return '<td class="' + cls + '" title="' + esc(cellTitle(cell.s, cell.t)) + '">' + html + "</td>";
                })
                .join("");
              const rowCls = ["row-" + row.action, row.selected ? "is-selected" : ""].join(" ");
              return '<tr class="' + rowCls + '"><td class="c-check c-spacer"></td>' + right + "</tr>";
            })
            .join("") +
          "</tbody></table>"
        : '<div class="pv-empty">' + esc(t("emptyGrid")) + "</div>") +
    "</div></div>" +
    "</div>" +
    '<div class="preview-foot">' +
    '<span>' +
    esc(t("rowsSummary", { from, to, total: page.total })) +
    "</span>" +
    '<span class="spacer" style="flex:1"></span>' +
    '<button class="btn small" data-act="page-prev"' +
    (locked || page.offset <= 0 ? " disabled" : "") +
    ">" +
    esc(t("pagePrev")) +
    "</button>" +
    '<button class="btn small" data-act="page-next"' +
    (locked || page.offset + page.limit >= page.total ? " disabled" : "") +
    ">" +
    esc(t("pageNext")) +
    "</button>" +
    '<select data-change="page-size" aria-label="page size">' +
    pageSizes
      .map((size) => '<option value="' + size + '"' + (size === page.limit ? " selected" : "") + ">" + esc(t("pageSize", { n: size })) + "</option>")
      .join("") +
    "</select>" +
    "</div>"
  );
}
function renderStep3Data() {
  const batch = state.batch;
  if (!batch) return '<div class="step-inner"><div class="empty-state">' + esc(t("errBatchExpired")) + "</div></div>";
  const entry = currentDataEntry();
  const results = batch.results || [];
  const visible = results.map((item, index) => ({ item, index })).filter((it) => entryVisible(it.item));
  const body = visible.length
    ? visible
        .map(({ item, index }) => {
          const ok = item.status === "ok";
          const counts = dataCounts(item);
          const changed = dataChangeTotal(item);
          const isCurrent = index === state.current;
          const checked = ok && (item.selectedCount || 0) > 0;
          const disabled = !ok || changed === 0 || state.executed || !!state.busy;
          let message = "";
          let msgCls = "msg-cell";
          if (!ok) {
            message = item.error || t("tableErrorLabel");
            msgCls += " is-error";
          } else if (changed === 0) {
            message = t("msgNoDiff");
          } else {
            message = t("msgStatements", { n: changed }) + ((item.warnings && item.warnings.length) ? " · ⚠" : "");
          }
          return (
            '<tr data-act="select-result" data-index="' +
            index +
            '" class="' +
            (isCurrent ? "is-current" : "") +
            '"><td class="c-check"><input type="checkbox" data-change="result-check" data-index="' +
            index +
            '"' +
            (checked ? " checked" : "") +
            (disabled ? " disabled" : "") +
            ' aria-label="' +
            esc(t("colCheck")) +
            '"></td><td><span class="table-label-cell">' +
            (ok ? "" : '<span class="err-dot"></span>') +
            esc(item.sourceTable ? refLabel(item.sourceTable) : "—") +
            "</span></td><td>" +
            esc(item.targetTable ? refLabel(item.targetTable) : "—") +
            '</td><td class="c-num">' +
            countHtml(counts.insert, "insert", "") +
            '</td><td class="c-num">' +
            countHtml(counts.update, "update", "") +
            '</td><td class="c-num">' +
            countHtml(counts.delete, "delete", "") +
            '</td><td class="c-num">' +
            countHtml(counts.same, "same", "plain-") +
            '</td><td class="' +
            msgCls +
            '" title="' +
            esc(message) +
            '">' +
            esc(message) +
            "</td></tr>"
          );
        })
        .join("")
    : '<tr><td colspan="8"><div class="empty-state" style="padding:18px">' +
      esc(
        state.resultFilter === "diff" && results.length && results.every((item) => item.status === "ok" && dataChangeTotal(item) === 0)
          ? t("allSameData")
          : t("emptyResultFilter"),
      ) +
      "</div></td></tr>";
  const table = '<div class="result-grid-wrap"><table class="grid result-grid"><thead><tr>' +
    '<th class="c-check"></th><th>' +
    esc(t("resColSource")) +
    "</th><th>" +
    esc(t("resColTarget")) +
    '</th><th class="c-num">' +
    esc(t("resColInsert")) +
    '</th><th class="c-num">' +
    esc(t("resColUpdate")) +
    '</th><th class="c-num">' +
    esc(t("resColDelete")) +
    '</th><th class="c-num">' +
    esc(t("resColSame")) +
    "</th><th>" +
    esc(t("resColMessage")) +
    "</th></tr></thead><tbody>" +
    body +
    "</tbody></table></div>";
  const previewPanel =
    '<div class="preview-panel">' +
    (entry ? renderPreviews(entry, entry.status === "ok" ? state.pages[entry.diffId] : null) : "") +
    "</div>";
  const selected = batchSelectedTotal();
  const summary = t("batchSummaryLine", {
    tables: results.length,
    selected,
    ms: (batch.summary && batch.summary.elapsedMs) || 0,
  });
  return (
    '<div class="step-inner">' +
    renderResultToolbar() +
    '<div class="result-area">' +
    table +
    "</div>" +
    previewPanel +
    "</div>"
  );
}
function renderStep3DataFooter() {
  const selected = batchSelectedTotal();
  return (
    '<div class="wizard-foot">' +
    '<button class="btn" data-act="prev-step"' +
    (state.busy ? " disabled" : "") +
    ">" +
    esc(t("prevBtn")) +
    "</button>" +
    '<div class="foot-info">' +
    esc(t("batchSummaryLine", { tables: state.batch ? state.batch.results.length : 0, selected, ms: (state.batch && state.batch.summary && state.batch.summary.elapsedMs) || 0 })) +
    "</div>" +
    '<button class="btn" data-act="recompare"' +
    (state.busy ? " disabled" : "") +
    ">" +
    esc(t("recompare")) +
    "</button>" +
    '<button class="btn primary" data-act="next-step"' +
    (state.busy || state.executed || selected <= 0 ? " disabled" : "") +
    ">" +
    esc(t("nextBtn")) +
    "</button>" +
    "</div>"
  );
}

// ---------- step 3 (structure) ----------
function structureHighlight(entry, side) {
  const map = new Map();
  const changes = entry.changes || [];
  for (const change of changes) {
    if (change.object !== "column") continue;
    const key = String(change.name || "").toLowerCase();
    const allow =
      side === "source"
        ? change.action === "add" || change.action === "modify"
        : change.action === "drop" || change.action === "modify";
    if (allow && !map.has(key)) map.set(key, change.action);
  }
  return map;
}
function renderStructPane(entry, side) {
  const structure = side === "source" ? entry.sourceStructure : entry.targetStructure;
  const label = side === "source" ? t("structSourceStructure") : t("structTargetStructure");
  const tagCls = side === "source" ? "tag--source" : "tag--target";
  const ref = side === "source" ? entry.sourceLabel : entry.targetLabel;
  let body;
  if (!structure) {
    body =
      '<div class="struct-placeholder">' +
      esc(side === "source" ? t("structSourceMissing") : t("structTargetMissing")) +
      "</div>";
  } else {
    const marks = structureHighlight(entry, side);
    const cols = structure.columns || [];
    const rowsHtml = cols
      .map((col) => {
        const mark = marks.get(String(col.name || "").toLowerCase());
        const cls = mark === "add" ? "st-add" : mark === "drop" ? "st-drop" : mark === "modify" ? "st-modify" : "";
        return (
          '<tr class="' +
          cls +
          '"><td style="font-weight:600">' +
          esc(col.name) +
          (col.primaryKey ? ' <span class="pk-flag">PK</span>' : "") +
          "</td><td>" +
          esc(col.dataType || "—") +
          "</td><td>" +
          esc(col.nullable ? t("structYes") : t("structNo")) +
          "</td><td>" +
          esc(col.defaultValue === null || col.defaultValue === undefined ? "—" : col.defaultValue) +
          "</td></tr>"
        );
      })
      .join("");
    const indexes = structure.indexes || [];
    const idxHtml = indexes.length
      ? indexes
          .map(
            (idx) =>
              '<span class="idx-chip" title="' +
              esc((idx.unique ? "UNIQUE " : "") + "INDEX") +
              '">' +
              esc(idx.name) +
              (idx.unique ? " · U" : "") +
              " (" +
              esc((idx.columns || []).join(", ")) +
              ")</span>",
          )
          .join("")
      : '<span class="hint">' + esc(t("structNoIndexes")) + "</span>";
    body =
      '<table class="struct-table"><thead><tr><th>' +
      esc(t("structColName")) +
      "</th><th>" +
      esc(t("structColType")) +
      "</th><th>" +
      esc(t("structColNullable")) +
      "</th><th>" +
      esc(t("structColDefault")) +
      "</th></tr></thead><tbody>" +
      rowsHtml +
      "</tbody></table>" +
      '<div class="struct-indexes"><span class="hint">' +
      esc(t("structIndexes")) +
      "：</span>" +
      idxHtml +
      "</div>";
  }
  return (
    '<div class="pv-pane"><div class="pv-pane-head"><span class="tag ' +
    tagCls +
    '">' +
    esc(label) +
    "</span><span>" +
    esc(ref || "—") +
    '</span></div><div class="struct-pane-body">' +
    body +
    "</div></div>"
  );
}
function renderStructPreview(entry) {
  if (!entry) return '<div class="empty-state">' + esc(t("emptyResultFilter")) + "</div>";
  if (entry.status !== "ok") {
    return (
      '<div class="empty-state"><div class="title" style="color:var(--error)">' +
      esc(t("tableErrorLabel")) +
      '</div><div class="hint">' +
      esc(entry.error || "") +
      '</div><div class="hint">' +
      esc(t("tableErrorHint")) +
      "</div></div>"
    );
  }
  const changes = entry.changes || [];
  const actionText = { add: "actInsert", drop: "actDelete", modify: "actUpdate" };
  const changesHtml = changes.length
    ? '<ul class="change-list">' +
      changes
        .map((change) => {
          const badgeCls = change.action === "add" ? "add" : change.action === "drop" ? "drop" : "modify";
          const obj = t("structChangeObject_" + (change.object || "column"));
          return (
            '<li class="change-item"><span class="chg-badge chg-badge--' +
            badgeCls +
            '">' +
            esc(t(actionText[change.action] || "actUpdate")) +
            '</span><span class="chg-name">' +
            esc(obj) +
            " " +
            esc(change.name || "") +
            '</span><span class="chg-detail">' +
            esc(change.detail || "") +
            "</span></li>"
          );
        })
        .join("") +
      "</ul>"
    : '<div class="same-inline">' +
      icon("ok") +
      "<span>" +
      esc(t("structSameTable")) +
      "</span></div>";
  const warnings = entry.warnings || [];
  return (
    '<div class="preview-head"><span class="preview-title">' +
    esc(t("structChangesTitle")) +
    '</span><span class="tag tag--source">' +
    esc(t("structSourceStructure")) +
    "</span><span>" +
    esc(entry.sourceLabel || "—") +
    '</span><span class="tag tag--target">' +
    esc(t("structTargetStructure")) +
    "</span><span>" +
    esc(entry.targetLabel || "—") +
    '</span><span class="spacer"></span><span class="hint">' +
    esc(t("structStatementsCount", { n: (entry.statements || []).length })) +
    "</span></div>" +
    '<div class="struct-preview-body">' +
    changesHtml +
    '<div class="preview-split struct-split">' +
    renderStructPane(entry, "source") +
    renderStructPane(entry, "target") +
    "</div>" +
    (warnings.length
      ? '<div class="struct-warnings">' +
        warnings.map((warning) => "<div>· " + esc(warning) + "</div>").join("") +
        "</div>"
      : "") +
    "</div>"
  );
}
function renderStep3Struct() {
  const batch = state.structBatch;
  if (!batch) return '<div class="step-inner"><div class="empty-state">' + esc(t("errBatchExpired")) + "</div></div>";
  const entries = batch.entries || [];
  const visible = entries.map((entry, index) => ({ entry, index })).filter((item) => entryVisible(item.entry));
  const body = visible.length
    ? visible
        .map(({ entry, index }) => {
          const ok = entry.status === "ok";
          const counts = entry.counts || { create: 0, drop: 0, modify: 0, same: 0 };
          const isCurrent = index === state.structCurrent;
          const disabled = !ok || !entry.hasChanges || state.structExecuted || !!state.busy;
          let message = "";
          let msgCls = "msg-cell";
          if (!ok) {
            message = entry.error || t("tableErrorLabel");
            msgCls += " is-error";
          } else if (!entry.hasChanges) {
            message = t("msgNoDiff");
          } else {
            message = t("structStatementsCount", { n: (entry.statements || []).length });
          }
          return (
            '<tr data-act="select-result" data-index="' +
            index +
            '" class="' +
            (isCurrent ? "is-current" : "") +
            '"><td class="c-check"><input type="checkbox" data-change="struct-result-check" data-index="' +
            index +
            '"' +
            (entry.selected ? " checked" : "") +
            (disabled ? " disabled" : "") +
            ' aria-label="' +
            esc(t("colCheck")) +
            '"></td><td><span class="table-label-cell">' +
            (ok ? "" : '<span class="err-dot"></span>') +
            esc(entry.sourceTable ? entry.sourceTable.table : "—") +
            "</span></td><td>" +
            esc(entry.targetTable ? entry.targetTable.table : "—") +
            '</td><td class="c-num">' +
            countHtml(counts.create, "create", "") +
            '</td><td class="c-num">' +
            countHtml(counts.drop, "drop", "") +
            '</td><td class="c-num">' +
            countHtml(counts.modify, "modify", "") +
            '</td><td class="c-num">' +
            countHtml(counts.same, "same", "plain-") +
            '</td><td class="' +
            msgCls +
            '" title="' +
            esc(message) +
            '">' +
            esc(message) +
            "</td></tr>"
          );
        })
        .join("")
    : '<tr><td colspan="8"><div class="empty-state" style="padding:18px">' +
      esc(
        state.resultFilter === "diff" && entries.length && entries.every((entry) => entry.status === "ok" && !entry.hasChanges)
          ? t("allSameData")
          : t("emptyResultFilter"),
      ) +
      "</div></td></tr>";
  const table =
    '<div class="result-grid-wrap"><table class="grid result-grid"><thead><tr><th class="c-check"></th><th>' +
    esc(t("resColSource")) +
    "</th><th>" +
    esc(t("resColTarget")) +
    '</th><th class="c-num">' +
    esc(t("resColCreate")) +
    '</th><th class="c-num">' +
    esc(t("resColDrop")) +
    '</th><th class="c-num">' +
    esc(t("resColModify")) +
    '</th><th class="c-num">' +
    esc(t("resColSame")) +
    "</th><th>" +
    esc(t("resColMessage")) +
    "</th></tr></thead><tbody>" +
    body +
    "</tbody></table></div>";
  const entry = currentStructEntry();
  return (
    '<div class="step-inner">' +
    renderResultToolbar() +
    '<div class="result-area">' +
    table +
    "</div>" +
    '<div class="preview-panel">' +
    renderStructPreview(entry) +
    "</div></div>"
  );
}
function renderStep3StructFooter() {
  const selected = structSelectedTotal();
  const entries = (state.structBatch && state.structBatch.entries) || [];
  const changed = entries.filter((entry) => entry.status === "ok" && entry.hasChanges).length;
  return (
    '<div class="wizard-foot">' +
    '<button class="btn" data-act="prev-step"' +
    (state.busy ? " disabled" : "") +
    ">" +
    esc(t("prevBtn")) +
    "</button>" +
    '<div class="foot-info">' +
    esc(t("structSummaryLine", { tables: entries.length, changed, selected: structSelectedCount(), ms: (state.structBatch && state.structBatch.summary && state.structBatch.summary.elapsedMs) || 0 })) +
    "</div>" +
    '<button class="btn" data-act="recompare"' +
    (state.busy ? " disabled" : "") +
    ">" +
    esc(t("recompare")) +
    "</button>" +
    '<button class="btn primary" data-act="next-step"' +
    (state.busy || state.structExecuted || selected <= 0 ? " disabled" : "") +
    ">" +
    esc(t("nextBtn")) +
    "</button>" +
    "</div>"
  );
}

// ---------- step 4 (deploy) ----------
function renderDeployTabs() {
  return (
    '<div class="deploy-tabs">' +
    '<button class="deploy-tab ' +
    (state.step4Tab === "script" ? "active" : "") +
    '" data-act="step4-tab" data-tab="script">' +
    esc(t("tabScript")) +
    "</button>" +
    '<button class="deploy-tab ' +
    (state.step4Tab === "log" ? "active" : "") +
    '" data-act="step4-tab" data-tab="log">' +
    esc(t("tabLog")) +
    "</button>" +
    "</div>"
  );
}
function renderScriptSections(sections) {
  return sections
    .map((section) => {
      const statements = section.statements || [];
      return (
        '<div class="script-section"><div class="script-section-head">-- ' +
        esc(refLabel(section.sourceTable)) +
        " → " +
        esc(refLabel(section.targetTable) || section.table || "") +
        " (" +
        (section.totalStatements || statements.length) +
        " statement(s))" +
        (section.executed ? " [executed]" : "") +
        "</div>" +
        (statements.length
          ? statements.map((sql) => '<div class="sql-line">' + highlightSql(sql) + "</div>").join("")
          : '<div class="hint">' + esc(t("logTruncated")) + "</div>") +
        (section.truncated ? '<div class="hint">' + esc(t("scriptTruncated", { returned: section.returned || 0, total: section.totalStatements || 0 })) + "</div>" : "") +
        "</div>"
      );
    })
    .join("");
}
function renderLogLines(lines) {
  if (!lines.length) return '<div class="hint">' + esc(t("logNoEntries")) + "</div>";
  return lines
    .map((line) => '<div class="log-line log-line--' + esc(line.kind || "info") + '">' + esc(line.text) + "</div>")
    .join("");
}
function buildDataLog() {
  const lines = [];
  const batch = state.batch;
  if (!batch) return lines;
  const results = batch.results || [];
  if (!state.executed || !state.report) {
    lines.push({ kind: "title", text: t("logCompareNotes") });
    results.forEach((entry) => {
      const label = tablePairLabel(entry);
      if (entry.status !== "ok") {
        lines.push({ kind: "err", text: t("logCompareFailed", { table: label, msg: entry.error || "" }) });
        return;
      }
      (entry.warnings || []).forEach((warning) => lines.push({ kind: "warn", text: t("logWarnings", { table: label, msg: warning }) }));
      if ((entry.selectedCount || 0) > 0) {
        lines.push({ kind: "info", text: t("logTableSelected", { table: label, n: entry.selectedCount }) });
      } else if (dataChangeTotal(entry) === 0) {
        lines.push({ kind: "info", text: t("logTableSame", { table: label }) });
      }
    });
    if (state.previewBatch && state.previewBatch.truncated) {
      lines.push({ kind: "warn", text: t("logTruncated") });
    }
    lines.push({ kind: "warn", text: t("logNotRun") });
    return lines;
  }
  const report = state.report;
  if (report.rpcError || (report.error && !report.tables)) {
    lines.push({ kind: "err", text: t("logExecError", { msg: report.error || "" }) });
    return lines;
  }
  lines.push({ kind: report.success ? "ok" : "err", text: report.success ? t("logSuccess") : t("logPartial") });
  lines.push({
    kind: "info",
    text: t("runSummary", {
      total: report.total || 0,
      executed: report.executed || 0,
      failed: report.failed || 0,
      ms: report.elapsedMs || 0,
    }),
  });
  (report.tables || []).forEach((item) => {
    const label = item.table || (item.sourceTable && item.targetTable ? tablePairLabel(item) : "—");
    if (item.error) {
      lines.push({ kind: "err", text: t("logTableError", { table: label, msg: item.error }) });
      return;
    }
    if (item.success) {
      lines.push({ kind: "ok", text: t("logTableOk", { table: label, executed: item.executed || 0, ms: item.elapsedMs || 0 }) });
    } else if (item.rolledBack) {
      lines.push({ kind: "err", text: t("logTableRolled", { table: label, failed: item.failed || 0, ms: item.elapsedMs || 0 }) });
      lines.push({ kind: "detail", text: "  " + t("logRolledBack") });
    } else {
      lines.push({ kind: "warn", text: t("logTablePartial", { table: label, executed: item.executed || 0, failed: item.failed || 0, ms: item.elapsedMs || 0 }) });
    }
    (item.errors || []).forEach((err) => {
      const act = err.action ? actionLabel(err.action) : "";
      const key = err.key ? "(" + t("keyShort") + " " + err.key + ")" : "";
      lines.push({
        kind: "detail",
        text: "  " + t("logErrorDetail", { index: (err.index || 0) + 1, action: act, key, message: err.message || "" }),
      });
      if (err.sql) lines.push({ kind: "sql", text: "  " + t("logSql", { sql: err.sql }) });
    });
    if (item.errorsTruncated) lines.push({ kind: "warn", text: "  …" });
  });
  return lines;
}
function buildStructLog() {
  const lines = [];
  const batch = state.structBatch;
  if (!batch) return lines;
  const entries = batch.entries || [];
  if (!state.structExecuted || !state.structReport) {
    lines.push({ kind: "title", text: t("logCompareNotes") });
    entries.forEach((entry) => {
      const label = (entry.sourceTable && entry.sourceTable.namespace ? entry.sourceTable.namespace + "." : "") + (entry.name || "") + " → " + (entry.targetTable ? refLabel(entry.targetTable) : "—");
      if (entry.status !== "ok") {
        lines.push({ kind: "err", text: t("logCompareFailed", { table: label, msg: entry.error || "" }) });
        return;
      }
      (entry.warnings || []).forEach((warning) => lines.push({ kind: "warn", text: t("logWarnings", { table: label, msg: warning }) }));
      if (entry.hasChanges) {
        if (entry.selected) lines.push({ kind: "info", text: t("logStructSelected", { table: label, n: (entry.statements || []).length }) });
      } else {
        lines.push({ kind: "info", text: t("logStructSame", { table: label }) });
      }
    });
    const dialects = new Set(entries.filter((entry) => entry.status === "ok").map((entry) => entry.dialect));
    if (dialects.has("mysql")) lines.push({ kind: "warn", text: t("logMysqlNote") });
    lines.push({ kind: "warn", text: t("logNotRunStruct") });
    return lines;
  }
  const report = state.structReport;
  if (report.rpcError || (report.error && !report.tables)) {
    lines.push({ kind: "err", text: t("logExecError", { msg: report.error || "" }) });
    return lines;
  }
  const tables = report.tables || [];
  const title = report.success ? report.tables && report.tables.length ? t("logSuccess") : t("logNotRunStruct") : t("logPartial");
  lines.push({ kind: report.success ? "ok" : "err", text: title });
  lines.push({
    kind: "info",
    text: t("logStructSummary", {
      tables: tables.length,
      total: report.total || 0,
      executed: report.executed || 0,
      failed: report.failed || 0,
      ms: report.elapsedMs || 0,
    }),
  });
  let hasMysql = false;
  tables.forEach((item) => {
    const label = item.table || "—";
    if (item.dialect === "mysql") hasMysql = true;
    if (item.error) {
      lines.push({ kind: "err", text: t("logTableError", { table: label, msg: item.error }) });
      return;
    }
    if (item.success) {
      lines.push({ kind: "ok", text: t("logStructTableOk", { table: label, executed: item.executed || 0, ms: item.elapsedMs || 0 }) });
    } else {
      lines.push({
        kind: item.rolledBack ? "err" : "warn",
        text: t("logStructTableFail", {
          table: label,
          executed: item.executed || 0,
          failed: item.failed || 0,
          rolled: item.rolledBack ? t("logStructRolled") : "",
          ms: item.elapsedMs || 0,
        }),
      });
    }
    (item.errors || []).forEach((err) => {
      lines.push({ kind: "detail", text: "  [#" + ((err.index || 0) + 1) + "] " + (err.message || "") });
      if (err.sql) lines.push({ kind: "sql", text: "  " + t("logSql", { sql: err.sql }) });
    });
    if (item.errorsTruncated) lines.push({ kind: "warn", text: "  …" });
  });
  if (hasMysql) lines.push({ kind: "warn", text: t("logMysqlNote") });
  return lines;
}
function renderStep4Data() {
  const pb = state.previewBatch;
  const results = (state.batch && state.batch.results) || [];
  const activeTables = results.filter((entry) => entry.status === "ok" && (entry.selectedCount || 0) > 0).length;
  let pane;
  if (state.step4Tab === "log") {
    pane = '<div class="deploy-pane"><div class="log-view">' + renderLogLines(buildDataLog()) + "</div></div>";
  } else if (state.previewLoading || (!pb && !state.previewBatch && batchSelectedTotal() > 0)) {
    pane = '<div class="script-empty"><div>' + esc(t("scriptPreparing")) + "</div></div>";
  } else if (!pb || !pb.totalStatements) {
    pane =
      '<div class="script-empty"><div class="title">' +
      esc(t("scriptEmpty")) +
      '</div><div class="hint">' +
      esc(t("scriptEmptyHint")) +
      "</div></div>";
  } else {
    const dialect = pb.dialect ? dialectLabel(pb.dialect) : "";
    pane =
      '<div class="deploy-pane">' +
      '<div class="deploy-info"><span class="hint grow">' +
      esc(t("scriptSummary", { tables: activeTables, total: pb.totalStatements })) +
      (dialect ? " · " + esc(dialect) : "") +
      '</span><button class="btn small" data-act="copy-sql">' +
      icon("copy") +
      esc(t("copyScript")) +
      "</button></div>" +
      '<div class="deploy-options"><label class="check"><input type="checkbox" data-change="continue-on-error"' +
      (state.continueOnError ? " checked" : "") +
      "><span>" +
      esc(t("continueOnError")) +
      '</span></label><div class="hint" style="margin-left:20px">' +
      esc(t("continueOnErrorHint")) +
      "</div></div>" +
      (pb.truncated ? '<div class="warn-box" style="margin-bottom:8px">' + esc(t("scriptTruncated", { returned: pb.returned || 0, total: pb.totalStatements || 0 })) + "</div>" : "") +
      '<div class="script-view">' +
      renderScriptSections(pb.tables || []) +
      "</div></div>";
  }
  return '<div class="step-inner">' + renderDeployTabs() + pane + "</div>";
}
function renderStep4DataFooter() {
  const total = state.previewBatch ? state.previewBatch.totalStatements : batchSelectedTotal();
  const canRun = !state.busy && !state.executed && !!state.previewBatch && total > 0;
  return (
    '<div class="wizard-foot">' +
    '<button class="btn" data-act="prev-step"' +
    (state.busy ? " disabled" : "") +
    ">" +
    esc(t("prevBtn")) +
    "</button>" +
    '<div class="foot-info"></div>' +
    '<button class="btn" data-act="recompare"' +
    (state.busy ? " disabled" : "") +
    ">" +
    esc(t("recompare")) +
    "</button>" +
    '<button class="btn primary" data-act="start-deploy"' +
    (canRun ? "" : " disabled") +
    ">" +
    esc(state.executed ? t("deployed") : t("startDeploy")) +
    "</button>" +
    "</div>"
  );
}
function renderStep4Struct() {
  const pv = state.structPreview;
  const entries = (state.structBatch && state.structBatch.entries) || [];
  const activeTables = entries.filter((entry) => entry.status === "ok" && entry.selected && entry.hasChanges).length;
  let pane;
  if (state.step4Tab === "log") {
    pane = '<div class="deploy-pane"><div class="log-view">' + renderLogLines(buildStructLog()) + "</div></div>";
  } else if (state.structPreviewLoading || (!pv && structSelectedTotal() > 0 && !state.structExecuted)) {
    pane = '<div class="script-empty"><div>' + esc(t("scriptPreparing")) + "</div></div>";
  } else if (!pv || !pv.totalStatements) {
    pane =
      '<div class="script-empty"><div class="title">' +
      esc(t("scriptEmpty")) +
      '</div><div class="hint">' +
      esc(t("scriptEmptyHint")) +
      "</div></div>";
  } else {
    const dialect = pv.dialect ? dialectLabel(pv.dialect) : "";
    pane =
      '<div class="deploy-pane">' +
      '<div class="deploy-info"><span class="hint grow">' +
      esc(t("scriptSummary", { tables: activeTables, total: pv.totalStatements })) +
      (dialect ? " · " + esc(dialect) : "") +
      '</span><button class="btn small" data-act="copy-sql">' +
      icon("copy") +
      esc(t("copyScript")) +
      "</button></div>" +
      '<div class="deploy-options"><label class="check"><input type="checkbox" data-change="continue-on-error"' +
      (state.continueOnError ? " checked" : "") +
      "><span>" +
      esc(t("continueOnError")) +
      '</span></label><div class="hint" style="margin-left:20px">' +
      esc(t("continueOnErrorHint")) +
      "</div></div>" +
      ((pv.dialect === "mysql" || (pv.sections || []).some((section) => section.dialect === "mysql"))
        ? '<div class="warn-box" style="margin-bottom:8px">' + esc(t("logMysqlNote")) + "</div>"
        : "") +
      '<div class="script-view">' +
      renderScriptSections(pv.sections || []) +
      "</div></div>"
  }
  return '<div class="step-inner">' + renderDeployTabs() + pane + "</div>";
}
function renderStep4StructFooter() {
  const total = state.structPreview ? state.structPreview.totalStatements : structSelectedTotal();
  const canRun = !state.busy && !state.structExecuted && !!state.structPreview && total > 0;
  return (
    '<div class="wizard-foot">' +
    '<button class="btn" data-act="prev-step"' +
    (state.busy ? " disabled" : "") +
    ">" +
    esc(t("prevBtn")) +
    "</button>" +
    '<div class="foot-info"></div>' +
    '<button class="btn" data-act="recompare"' +
    (state.busy ? " disabled" : "") +
    ">" +
    esc(t("recompare")) +
    "</button>" +
    '<button class="btn primary" data-act="start-deploy"' +
    (canRun ? "" : " disabled") +
    ">" +
    esc(state.structExecuted ? t("deployed") : t("startDeploy")) +
    "</button>" +
    "</div>"
  );
}

// ---------- modals & busy ----------
function renderOptionsModal() {
  const o = state.options;
  return (
    '<div class="modal-backdrop" data-act="modal-backdrop"><div class="modal-card" role="dialog" aria-modal="true">' +
    '<div class="modal-head"><h3>' +
    esc(t("optionsTitle")) +
    '</h3><button class="icon-btn" data-act="close-modal" aria-label="' +
    esc(t("close")) +
    '">✕</button></div>' +
    '<div class="modal-body">' +
    '<label class="check option-row"><input type="checkbox" data-change="option" data-option="trimSpaces"' +
    (o.trimSpaces ? " checked" : "") +
    "><span>" +
    esc(t("optTrim")) +
    "</span></label>" +
    '<label class="check option-row"><input type="checkbox" data-change="option" data-option="ignoreCase"' +
    (o.ignoreCase ? " checked" : "") +
    "><span>" +
    esc(t("optCase")) +
    "</span></label>" +
    '<label class="check option-row"><input type="checkbox" data-change="option" data-option="nullEqualsEmpty"' +
    (o.nullEqualsEmpty ? " checked" : "") +
    "><span>" +
    esc(t("optNull")) +
    "</span></label>" +
    '<div class="option-row"><label style="min-width:160px">' +
    esc(t("optMaxRows")) +
    '</label><input class="input-num" type="number" min="1" max="1000000" step="1" data-change="option-max-rows" value="' +
    esc(o.maxRows) +
    '"></div>' +
    '<div class="hint">' +
    esc(t("optRulesHint")) +
    "</div></div>" +
    '<div class="modal-foot"><button class="btn primary" data-act="close-modal">' +
    esc(t("ok")) +
    "</button></div></div></div>"
  );
}
function renderMappingModal() {
  const modal = state.modal;
  const pair = state.pairs.find((item) => item.id === modal.pairId);
  if (!pair) return "";
  const title = t("mapTitle") + " — " + (pair.source || "") + " → " + (pair.target || "");
  let body;
  if (modal.loading) {
    body = '<div class="empty-state" style="min-height:160px">' + esc(t("mapLoading")) + "</div>";
  } else {
    const srcMeta = pair.srcMeta ? pair.srcMeta.meta : { columns: [], primaryKey: [] };
    const tgtMeta = pair.tgtMeta ? pair.tgtMeta.meta : { columns: [], primaryKey: [] };
    const typeOf = (cols, name) => {
      const col = cols.find((item) => item.name === name);
      return col ? col.dataType : "";
    };
    let list;
    if (modal.tab === "keys") {
      const rowsHtml = modal.rows
        .map((row, index) => {
          const complete = !!(row.source && row.target);
          return (
            '<label class="map-key-row"><input type="checkbox" data-change="map-key" data-index="' +
            index +
            '"' +
            (row.key ? " checked" : "") +
            (complete ? "" : " disabled") +
            "><span>" +
            esc(row.source || t("pickColumn")) +
            " → " +
            esc(row.target || t("pickColumn")) +
            "</span>" +
            (complete ? "" : '<span class="mapping-error" style="margin-left:auto">' + esc(t("mapErrIncomplete")) + "</span>") +
            "</label>"
          );
        })
        .join("");
      list =
        '<div class="hint">' +
        esc(t("mapKeyHint")) +
        '</div><div class="map-toolbar"><span class="hint grow">' +
        esc(t("mapFieldsHint")) +
        "</span></div>" +
        '<div style="margin-top:4px">' +
        (rowsHtml || '<div class="hint">' + esc(t("mapErrNoPairs")) + "</div>") +
        "</div>";
    } else {
      const rowsHtml = modal.rows
        .map((row, index) => {
          const sourceOptions =
            '<option value="">' +
            esc(t("pickColumn")) +
            "</option>" +
            srcMeta.columns
              .map(
                (col) =>
                  '<option value="' +
                  esc(col.name) +
                  '"' +
                  (col.name === row.source ? " selected" : "") +
                  ">" +
                  esc(col.name) +
                  "</option>",
              )
              .join("");
          const targetOptions =
            '<option value="">' +
            esc(t("pickColumn")) +
            "</option>" +
            tgtMeta.columns
              .map(
                (col) =>
                  '<option value="' +
                  esc(col.name) +
                  '"' +
                  (col.name === row.target ? " selected" : "") +
                  ">" +
                  esc(col.name) +
                  "</option>",
              )
              .join("");
          const st = row.source ? typeOf(srcMeta.columns, row.source) : "";
          const tt = row.target ? typeOf(tgtMeta.columns, row.target) : "";
          return (
            '<tr><td><select data-change="map-source" data-index="' +
            index +
            '">' +
            sourceOptions +
            '</select></td><td><select data-change="map-target" data-index="' +
            index +
            '">' +
            targetOptions +
            '</select></td><td class="map-type">' +
            esc(st || "—") +
            " → " +
            esc(tt || "—") +
            '</td><td style="width:64px;text-align:center"><button class="btn small" data-act="map-remove" data-index="' +
            index +
            '">' +
            esc(t("mapRemove")) +
            "</button></td></tr>"
          );
        })
        .join("");
      list =
        '<div class="hint">' +
        esc(t("mapFieldsHint")) +
        '</div><div class="map-toolbar"><button class="btn small" data-act="map-auto">' +
        esc(t("mapAuto")) +
        '</button><button class="btn small" data-act="map-add">' +
        esc(t("mapAdd")) +
        "</button></div>" +
        '<div class="map-table-wrap"><table class="map-table"><thead><tr><th>' +
        esc(t("mapColSource")) +
        "</th><th>" +
        esc(t("mapColTarget")) +
        "</th><th>" +
        esc(t("mapColType")) +
        "</th><th></th></tr></thead><tbody>" +
        (rowsHtml || '<tr><td colspan="4" class="hint" style="padding:12px">' + esc(t("mapErrNoPairs")) + "</td></tr>") +
        "</tbody></table></div>";
    }
    body =
      '<div class="map-tabs"><button class="map-tab ' +
      (modal.tab === "fields" ? "active" : "") +
      '" data-act="map-tab" data-tab="fields">' +
      esc(t("mapFieldsTab")) +
      '</button><button class="map-tab ' +
      (modal.tab === "keys" ? "active" : "") +
      '" data-act="map-tab" data-tab="keys">' +
      esc(t("mapKeysTab")) +
      "</button></div>" +
      (modal.error ? '<div class="error-box">' + esc(modal.error) + "</div>" : "") +
      list;
  }
  return (
    '<div class="modal-backdrop" data-act="modal-backdrop"><div class="modal-card modal-card--wide" role="dialog" aria-modal="true">' +
    '<div class="modal-head"><h3>' +
    esc(title) +
    '</h3><button class="icon-btn" data-act="close-modal" aria-label="' +
    esc(t("close")) +
    '">✕</button></div>' +
    '<div class="modal-body">' +
    body +
    "</div>" +
    '<div class="modal-foot"><button class="btn" data-act="close-modal">' +
    esc(t("cancel")) +
    '</button><button class="btn primary" data-act="map-save"' +
    (modal.loading ? " disabled" : "") +
    ">" +
    esc(t("mapSave")) +
    "</button></div></div></div>"
  );
}
function renderBusy() {
  if (!state.busy) return "";
  const b = state.busy;
  const total = b.total || 0;
  const done = b.done || 0;
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const detailText = b.table ? t("progressTable", { table: b.table }) : b.detail || t("progressWait");
  if (b.kind === "load") {
    return (
      '<div class="busy-backdrop"><div class="busy-card">' +
      '<div class="busy-title">' +
      esc(b.title || t("loading")) +
      '</div><div class="busy-detail">' +
      esc(b.detail || t("progressWait")) +
      '</div><div class="busy-indeterminate"></div></div></div>'
    );
  }
  return (
    '<div class="busy-backdrop"><div class="busy-card">' +
    '<div class="busy-title">' +
    esc(b.title || "") +
    '</div><div class="busy-detail" id="busy-detail">' +
    esc(detailText) +
    '</div><div class="progress"><div class="progress-fill" id="busy-fill" style="width:' +
    pct +
    '%"></div></div><div class="busy-step" id="busy-step">' +
    esc(t("progressStepLabel", { done, total })) +
    "</div></div></div>"
  );
}
function patchBusy() {
  const b = state.busy;
  if (!b) return;
  const fill = document.getElementById("busy-fill");
  const detail = document.getElementById("busy-detail");
  const step = document.getElementById("busy-step");
  const total = b.total || 0;
  const done = b.done || 0;
  if (fill) fill.style.width = (total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0) + "%";
  if (detail) detail.textContent = b.table ? t("progressTable", { table: b.table }) : b.detail || t("progressWait");
  if (step) step.textContent = t("progressStepLabel", { done, total });
}

// ---------- main render ----------
function render() {
  const app = document.getElementById("app");
  const modalRoot = document.getElementById("modal-root");
  if (!app) return;
  let html = renderHeader();
  if (state.fatal) {
    html +=
      '<div class="page"><div class="fatal-card"><div class="error-box">' +
      esc(state.fatal) +
      "</div></div></div>";
    app.innerHTML = html;
    modalRoot.innerHTML = "";
    renderToasts();
    return;
  }
  if (state.view === "home") {
    html += renderHome();
    modalRoot.innerHTML = "";
    app.innerHTML = html;
    renderToasts();
    return;
  }
  if (state.view === "tool") {
    html += renderToolView();
    modalRoot.innerHTML = renderBusy();
    app.innerHTML = html;
    renderToasts();
    return;
  }
  const s = state.source;
  const g = state.target;
  const scopeText =
    (s.connectionId ? connectionLabel(selectedConn(s.connectionId)) : "—") +
    (s.namespace ? " / " + s.namespace : "") +
    "  →  " +
    (g.connectionId ? connectionLabel(selectedConn(g.connectionId)) : "—") +
    (g.namespace ? " / " + g.namespace : "");
  html +=
    '<div class="wizard"><div class="wizard-head"><div class="wizard-head-row">' +
    '<button class="btn small link" data-act="home">' +
    icon("home") +
    esc(t("backHome")) +
    "</button>" +
    '<div class="wizard-title">' +
    esc(state.mode === "structure" ? t("toolStructure") : t("toolData")) +
    '<span class="mode-tag">' +
    esc(t("appSub")) +
    "</span></div>" +
    '<div class="wizard-scope" title="' +
    esc(scopeText) +
    '">' +
    esc(scopeText) +
    "</div></div>" +
    renderSteps() +
    "</div>";
  let body = "";
  let footer = "";
  if (state.step === 1) {
    body = renderStep1();
    footer = renderStep1Footer();
  } else if (state.step === 2) {
    body = state.mode === "data" ? renderStep2Data() : renderStep2Struct();
    footer = state.mode === "data" ? renderStep2DataFooter() : renderStep2DataFooter();
  } else if (state.step === 3) {
    body = state.mode === "data" ? renderStep3Data() : renderStep3Struct();
    footer = state.mode === "data" ? renderStep3DataFooter() : renderStep3StructFooter();
  } else {
    body = state.mode === "data" ? renderStep4Data() : renderStep4Struct();
    footer = state.mode === "data" ? renderStep4DataFooter() : renderStep4StructFooter();
  }
  html += '<div class="wizard-body">' + body + "</div>" + footer + "</div>";
  app.innerHTML = html;
  let modalHtml = "";
  if (state.modal) {
    modalHtml = state.modal.type === "options" ? renderOptionsModal() : state.modal.type === "mapping" ? renderMappingModal() : "";
  }
  modalRoot.innerHTML = modalHtml + renderBusy();
  // Mirror the source data grid into the target pane: the same rows/columns are
  // rendered twice in markup above for simplicity, so keep the target table's
  // row count aligned by hiding the extra placeholder rows.
  renderToasts();
}

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------
async function handleAct(el, event) {
  const act = el.dataset.act;
  if (state.busy && !["backdrop"].includes(act)) return;
  if (typeof handleToolAct === "function") {
    const handled = await handleToolAct(act, el, event);
    if (handled) return;
  }
  switch (act) {
    case "refresh":
      await refreshConnections(true);
      break;
    case "home":
      goHome();
      break;
    case "start-tool":
      await startTool(el.dataset.mode);
      break;
    case "options":
      openOptions();
      break;
    case "swap":
      swapSides();
      break;
    case "step1-next":
      await goStep1Next();
      break;
    case "prev-step":
      prevStep();
      break;
    case "next-step":
      if (state.mode === "data") await goStep4Data();
      else await goStep4Struct();
      break;
    case "compare":
      await runCompare(false);
      break;
    case "recompare":
      await runCompare(true);
      break;
    case "open-mapping":
      await openMapping(Number(el.dataset.id), el.dataset.tab);
      break;
    case "modal-backdrop":
      if (event && event.target === el) closeModal();
      break;
    case "close-modal":
      closeModal();
      break;
    case "map-tab":
      if (state.modal && state.modal.type === "mapping") {
        state.modal.tab = el.dataset.tab === "keys" ? "keys" : "fields";
        state.modal.error = "";
        render();
      }
      break;
    case "map-auto": {
      const modal = state.modal;
      if (!modal || modal.type !== "mapping") break;
      const pair = state.pairs.find((item) => item.id === modal.pairId);
      if (!pair || !pair.srcMeta || !pair.tgtMeta) break;
      const srcMeta = pair.srcMeta.meta;
      modal.rows = autoMapRows(srcMeta, pair.tgtMeta.meta).map((row) => ({
        source: row.source,
        target: row.target,
        key: (srcMeta.primaryKey || []).includes(row.source),
      }));
      modal.error = "";
      render();
      break;
    }
    case "map-add":
      if (state.modal && state.modal.type === "mapping") {
        state.modal.rows.push({ source: "", target: "", key: false });
        state.modal.error = "";
        render();
      }
      break;
    case "map-remove":
      if (state.modal && state.modal.type === "mapping") {
        state.modal.rows.splice(Number(el.dataset.index), 1);
        state.modal.error = "";
        render();
      }
      break;
    case "map-save":
      saveMapping();
      break;
    case "select-result":
      if (state.mode === "data") selectDataResult(Number(el.dataset.index));
      else selectStructResult(Number(el.dataset.index));
      break;
    case "set-filter":
      await setPreviewFilter(el.dataset.filter);
      break;
    case "select-rows-action":
      await onSelectAction(el.dataset.scope);
      break;
    case "page-prev":
      await shiftPage(-1);
      break;
    case "page-next":
      await shiftPage(1);
      break;
    case "step4-tab":
      state.step4Tab = el.dataset.tab === "log" ? "log" : "script";
      render();
      break;
    case "copy-sql":
      await copyScript();
      break;
    case "start-deploy":
      if (state.mode === "data") await runExecuteData();
      else await runExecuteStruct();
      break;
    default:
      break;
  }
}

async function handleChange(el) {
  const kind = el.dataset.change;
  if (state.view === "tool" && typeof handleToolChange === "function") {
    const handled = await handleToolChange(el);
    if (handled) return;
  }
  switch (kind) {
    case "side-conn":
      await onConnectionChange(el.dataset.side, el.value);
      break;
    case "side-ns":
      onNamespaceChange(el.dataset.side, el.value);
      break;
    case "compare-mode":
      state.compareMode = el.value === "deploy" ? "deploy" : "preview";
      render();
      break;
    case "pair-check": {
      const pair = state.pairs[Number(el.dataset.index)];
      if (!pair) break;
      if (el.checked && (!pair.source || !pair.target)) {
        render();
        break;
      }
      pair.checked = !!el.checked;
      dropDataBatchSilently();
      render();
      break;
    }
    case "pair-table":
      changePairTable(Number(el.dataset.index), el.dataset.side, el.value);
      break;
    case "struct-check": {
      const row = state.structTables[Number(el.dataset.index)];
      if (!row) break;
      row.checked = !!el.checked;
      dropStructBatchSilently();
      render();
      break;
    }
    case "result-check":
      await onResultTableCheck(Number(el.dataset.index), !!el.checked);
      break;
    case "struct-result-check":
      await toggleStructSelect(Number(el.dataset.index), !!el.checked);
      break;
    case "row-select":
      await onRowSelect(Number(el.dataset.id), !!el.checked);
      break;
    case "page-select-all": {
      const entry = currentDataEntry();
      if (!entry || entry.status !== "ok") break;
      const page = ensureDataPage(entry);
      const targetIds = page.rows.filter((row) => row.action !== "same" && row.selected !== !!el.checked).map((row) => row.id);
      if (!targetIds.length) {
        render();
        break;
      }
      page.rows.forEach((row) => {
        if (targetIds.includes(row.id)) row.selected = !!el.checked;
      });
      const resp = await dataSelect(entry.diffId, { ids: targetIds, value: !!el.checked });
      if (!resp) {
        if (el.checked) page.rows.forEach((row) => { if (targetIds.includes(row.id)) row.selected = false; });
        else page.rows.forEach((row) => { if (targetIds.includes(row.id)) row.selected = true; });
      }
      render();
      break;
    }
    case "page-size":
      await changePageSize(Number(el.value) || 100);
      break;
    case "result-filter":
      applyResultFilter(el.value);
      break;
    case "show-same":
      applyResultFilter(el.checked ? "all" : "diff");
      break;
    case "option": {
      const key = el.dataset.option;
      if (!key || !(key in state.options)) break;
      state.options[key] = !!el.checked;
      dropBatchesSilently();
      break;
    }
    case "option-max-rows": {
      const value = Math.floor(Number(el.value));
      if (isFinite(value) && value >= 1 && value <= 1000000) {
        state.options.maxRows = value;
        dropBatchesSilently();
      }
      render();
      break;
    }
    case "map-source":
    case "map-target": {
      const modal = state.modal;
      if (!modal || modal.type !== "mapping") break;
      const row = modal.rows[Number(el.dataset.index)];
      if (!row) break;
      if (kind === "map-source") row.source = el.value;
      else row.target = el.value;
      modal.error = "";
      render();
      break;
    }
    case "map-key": {
      const modal = state.modal;
      if (!modal || modal.type !== "mapping") break;
      const row = modal.rows[Number(el.dataset.index)];
      if (!row) break;
      row.key = !!el.checked;
      modal.error = "";
      render();
      break;
    }
    case "continue-on-error":
      state.continueOnError = !!el.checked;
      break;
    default:
      break;
  }
}
function handleInput(el) {
  const kind = el.dataset.input;
  if (state.view === "tool" && typeof handleToolInput === "function" && handleToolInput(el)) return;
  if (kind === "pair-condition") {
    const pair = state.pairs[Number(el.dataset.index)];
    if (!pair) return;
    pair.condition = el.value;
    if (state.batch) dropDataBatchSilently();
  }
}

function onProgress(params) {
  if (typeof onToolProgress === "function" && onToolProgress(params)) return;
  const b = state.busy;
  if (!b || !params) return;
  const kind = params.kind;
  if (kind === "compare" && b.kind === "compare" && b.mode === "data") {
    b.done = params.done || b.done;
    b.total = params.total || b.total;
    const src = params.sourceTable ? params.sourceTable.table || "" : "";
    const tgt = params.targetTable ? params.targetTable.table || "" : "";
    b.table = src || tgt ? src + " → " + tgt : b.table;
    patchBusy();
  } else if (kind === "execute" && b.kind === "execute" && b.mode === "data") {
    b.done = params.overallDone !== undefined ? params.overallDone : params.done || b.done;
    b.total = params.overallTotal !== undefined ? params.overallTotal : params.total || b.total;
    if (params.table) b.table = params.table;
    patchBusy();
  } else if (kind === "struct-compare" && b.kind === "compare" && b.mode === "structure") {
    b.done = params.done || b.done;
    b.total = params.total || b.total;
    if (params.table) b.table = params.table;
    patchBusy();
  } else if (kind === "struct-execute" && b.kind === "execute" && b.mode === "structure") {
    b.done = params.overallDone !== undefined ? params.overallDone : params.done || b.done;
    b.total = params.overallTotal !== undefined ? params.overallTotal : params.total || b.total;
    if (params.table) b.table = params.table;
    patchBusy();
  }
}

function setupEvents() {
  const app = document.getElementById("app");
  const modalRoot = document.getElementById("modal-root");
  const toastRoot = document.getElementById("toast-root");

  const onClick = (event) => {
    const target = event.target;
    const actEl = target.closest("[data-act]");
    if (!actEl) return;
    if (actEl.disabled) return;
    const insideControl = target.closest("input, select, textarea");
    if (insideControl && actEl.tagName !== "BUTTON") return;
    Promise.resolve()
      .then(() => handleAct(actEl, event))
      .catch((err) => {
        toast(errorText(err), "error");
        render();
      });
  };
  app.addEventListener("click", onClick);
  modalRoot.addEventListener("click", onClick);

  const onChange = (event) => {
    const el = event.target.closest("[data-change]");
    if (!el) return;
    Promise.resolve()
      .then(() => handleChange(el, event))
      .catch((err) => {
        toast(errorText(err), "error");
        render();
      });
  };
  app.addEventListener("change", onChange);
  modalRoot.addEventListener("change", onChange);

  const onInput = (event) => {
    const el = event.target.closest("[data-input]");
    if (!el) return;
    handleInput(el);
  };
  app.addEventListener("input", onInput);
  modalRoot.addEventListener("input", onInput);

  toastRoot.addEventListener("click", (event) => {
    const item = event.target.closest("[data-toast-id]");
    if (item) removeToast(Number(item.dataset.toastId));
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.modal && !state.busy) closeModal();
  });

  const bridge = window.dbxPlugin;
  if (!bridge || typeof bridge.onEvent !== "function") return;
  bridge.onEvent((raw) => {
    try {
      if (!raw || typeof raw !== "object") return;
      if (raw.type === "env") {
        if (raw.locale) {
          state.locale = raw.locale;
          state.lang = langFromLocale(raw.locale);
          render();
        }
        return;
      }
      let method = "";
      let params = {};
      if (typeof raw.method === "string") {
        method = raw.method;
        params = raw.params || {};
      } else if (raw.event && typeof raw.event === "object") {
        method = raw.event.method || raw.event.name || "";
        params = raw.event.params || raw.event.payload || {};
      } else if (typeof raw.event === "string") {
        method = raw.event;
        params = raw.params || {};
      } else if (raw.payload && typeof raw.payload === "object") {
        method = raw.payload.method || "";
        params = raw.payload.params || {};
      }
      if (method === "datasync/connections-changed") {
        clearTimeout(setupEvents._timer);
        setupEvents._timer = setTimeout(() => {
          refreshConnections(false).catch(() => {});
        }, 220);
      } else if (method === "datasync/progress") {
        onProgress(params);
      }
    } catch (err) {
      /* ignore malformed events */
    }
  });
}

async function boot() {
  state.lang = langFromLocale(navigator.language || "zh");
  const bridge = window.dbxPlugin;
  if (!bridge) {
    state.fatal = t("fatalNoBridge");
    state.booted = true;
    render();
    return;
  }
  render();
  let ready = false;
  try {
    await Promise.race([bridge.ready, new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000))]);
    ready = true;
  } catch (err) {
    ready = false;
  }
  if (!ready) {
    state.fatal = t("fatalNoHost");
    state.booted = true;
    render();
    return;
  }
  state.locale = bridge.locale || state.locale;
  state.lang = langFromLocale(state.locale);
  setupEvents();
  await refreshConnections(false);
}

boot().catch((err) => {
  state.fatal = errorText(err);
  state.booted = true;
  render();
});
