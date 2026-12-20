// DBX Data Sync tools workbench — Navicat-style "Tools" menu:
// SQL console, Data Transfer, Data Generation, Data Masking, Data Dictionary,
// Server Monitor, Find in Database/Schema and History Log.
// Inlined before app.js; shared helpers (state, t, esc, rpc, render, ...) come from app.js.

const TOOL_ICONS = {
  console: '<path d="M4 17l6-5-6-5"/><path d="M12 19h8"/>',
  transfer: '<path d="M4 7h13"/><path d="M14 4l3 3-3 3"/><path d="M20 17H7"/><path d="M10 14l-3 3 3 3"/>',
  generate: '<path d="M12 3v18"/><path d="M3 12h18"/><rect x="3" y="3" width="18" height="18" rx="3"/>',
  mask: '<path d="M12 3l7 3v6c0 4.2-2.9 7.5-7 9-4.1-1.5-7-4.8-7-9V6l7-3z"/><path d="M9 12l2 2 4-4"/>',
  dictionary: '<path d="M4 5a2 2 0 0 1 2-2h12v18H6a2 2 0 0 1-2-2V5z"/><path d="M8 7h7"/><path d="M8 11h7"/><path d="M8 15h4"/>',
  monitor: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  history: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
};

function toolIcon(name) {
  return (
    '<svg class="ico" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    (TOOL_ICONS[name] || "") +
    "</svg>"
  );
}

const TOOL_CARDS = [
  { id: "console", icon: "console", title: "toolConsoleTitle", desc: "toolConsoleDesc" },
  { id: "transfer", icon: "transfer", title: "toolTransferTitle", desc: "toolTransferDesc" },
  { id: "generate", icon: "generate", title: "toolGenerateTitle", desc: "toolGenerateDesc" },
  { id: "mask", icon: "mask", title: "toolMaskTitle", desc: "toolMaskDesc" },
  { id: "dictionary", icon: "dictionary", title: "toolDictionaryTitle", desc: "toolDictionaryDesc" },
  { id: "monitor", icon: "monitor", title: "toolMonitorTitle", desc: "toolMonitorDesc" },
  { id: "search", icon: "search", title: "toolSearchTitle", desc: "toolSearchDesc" },
  { id: "history", icon: "history", title: "toolHistoryTitle", desc: "toolHistoryDesc" },
];

const TOOL_META = {
  console: { title: "toolConsoleTitle", desc: "toolConsoleDesc", icon: "console" },
  transfer: { title: "toolTransferTitle", desc: "toolTransferDesc", icon: "transfer" },
  generate: { title: "toolGenerateTitle", desc: "toolGenerateDesc", icon: "generate" },
  mask: { title: "toolMaskTitle", desc: "toolMaskDesc", icon: "mask" },
  dictionary: { title: "toolDictionaryTitle", desc: "toolDictionaryDesc", icon: "dictionary" },
  monitor: { title: "toolMonitorTitle", desc: "toolMonitorDesc", icon: "monitor" },
  search: { title: "toolSearchTitle", desc: "toolSearchDesc", icon: "search" },
  history: { title: "toolHistoryTitle", desc: "toolHistoryDesc", icon: "history" },
};

const tools = {
  console: { sql: "", result: null, error: "" },
  transfer: { selected: {}, mode: "append", plan: null, result: null, error: "", scopeKey: "" },
  generate: { selected: {}, rowsByTable: {}, rowsAll: 10, prefix: "test_", result: null, error: "", scopeKey: "" },
  mask: { selectedTable: "", meta: null, metaKey: "", loading: false, rules: {}, result: null, error: "", scopeKey: "" },
  dictionary: { data: null, error: "", busy: false, key: "", filter: "" },
  monitor: { data: null, error: "", busy: false, auto: true, key: "", updatedAt: 0 },
  search: { keyword: "", scopes: { table: true, view: true, column: true }, data: null, error: "", searched: false },
  historyLog: [],
  historyFilter: "",
  historySeq: 0,
  timer: null,
};

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------
function shorten(text, max) {
  const value = String(text === null || text === undefined ? "" : text).replace(/\s+/g, " ").trim();
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

function humanBytes(value) {
  if (!isFinite(value)) return String(value);
  const units = ["B", "KB", "MB", "GB", "TB"];
  let number = Number(value);
  let index = 0;
  while (number >= 1024 && index < units.length - 1) {
    number /= 1024;
    index += 1;
  }
  return (index === 0 ? number.toFixed(0) : number.toFixed(number >= 100 ? 0 : 1)) + " " + units[index];
}

function scopePayload(side) {
  return { connectionId: state[side].connectionId, namespace: state[side].namespace };
}

function toolScopeKey(side) {
  return state[side].connectionId + "|" + state[side].namespace;
}

function toolErrorBox(text) {
  if (!text) return "";
  return '<div class="error-box tool-error">' + icon("err") + "<span>" + esc(text) + "</span></div>";
}

function toolChips(items) {
  return (
    '<div class="tool-chips">' +
    items
      .map(
        (item) =>
          '<span class="tool-chip"><span class="tool-chip-label">' +
          esc(item.label) +
          '</span><span class="tool-chip-value">' +
          esc(item.value) +
          "</span></span>",
      )
      .join("") +
    "</div>"
  );
}

function connectionName(id) {
  const item = selectedConn(id);
  return item ? item.name : id || "—";
}

function formatTime(ms) {
  if (!ms) return "—";
  try {
    return new Date(ms).toLocaleString();
  } catch (err) {
    return String(ms);
  }
}

async function copyTextToClipboard(text) {
  const bridge = window.dbxPlugin;
  if (bridge && typeof bridge.copy === "function") {
    await bridge.copy(text);
    return;
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  throw new Error("clipboard unavailable");
}

function pushHistory(entry) {
  const id = ++tools.historySeq;
  tools.historyLog.unshift(Object.assign({ id, time: Date.now() }, entry));
  if (tools.historyLog.length > 100) tools.historyLog.length = 100;
}

// ---------------------------------------------------------------------------
// home cards
// ---------------------------------------------------------------------------
function renderToolCards() {
  return TOOL_CARDS.map(
    (card) =>
      '<button class="tool-mini" data-act="open-tool" data-tool="' +
      card.id +
      '"><span class="tool-mini-icon">' +
      toolIcon(card.icon) +
      '</span><span class="tool-mini-body"><span class="tool-mini-title">' +
      esc(t(card.title)) +
      '</span><span class="tool-mini-desc">' +
      esc(t(card.desc)) +
      "</span></span></button>",
  ).join("");
}

// ---------------------------------------------------------------------------
// connection onboarding guide
// ---------------------------------------------------------------------------
function connGuideHtml() {
  return (
    '<div class="conn-guide">' +
    '<div class="conn-guide-head"><h3>' +
    esc(t("connGuideTitle")) +
    '</h3><button class="btn small" data-act="refresh">' +
    icon("refresh") +
    esc(t("connGuideRefresh")) +
    "</button></div>" +
    '<ol class="conn-guide-steps">' +
    "<li>" + t("connGuideStep1") + "</li>" +
    "<li>" + t("connGuideStep2") + "</li>" +
    "<li>" + t("connGuideStep3") + "</li>" +
    "<li>" + t("connGuideStep4") + "</li>" +
    "</ol>" +
    '<div class="conn-guide-note">' +
    esc(t("connGuideNote")) +
    "</div></div>"
  );
}

// ---------------------------------------------------------------------------
// tool shell & scope selectors
// ---------------------------------------------------------------------------
function renderToolShell(body) {
  const meta = TOOL_META[state.tool] || { title: "", desc: "", icon: "console" };
  const guide = state.tool !== "history" && !state.connections.length ? connGuideHtml() : "";
  return (
    '<div class="page"><div class="page-inner tool-page">' +
    '<div class="tool-head">' +
    '<button class="btn small link" data-act="home">' +
    icon("home") +
    esc(t("backHome")) +
    "</button>" +
    '<div class="tool-title"><span class="tool-title-icon">' +
    toolIcon(meta.icon) +
    "</span><div><h1>" +
    esc(t(meta.title)) +
    "</h1><p>" +
    esc(t(meta.desc)) +
    "</p></div></div></div>" +
    guide +
    body +
    "</div></div>"
  );
}

function toolConnSelect(side) {
  const s = state[side];
  let options = '<option value="">' + esc(t("pickConnection")) + "</option>";
  for (const item of state.connections) {
    options +=
      '<option value="' +
      esc(item.id) +
      '"' +
      (item.id === s.connectionId ? " selected" : "") +
      ">" +
      esc(item.name || item.id) +
      "</option>";
  }
  return '<select data-change="tool-conn" data-side="' + side + '">' + options + "</select>";
}

function toolNsSelect(side) {
  const s = state[side];
  if (!s.connectionId) return '<select disabled><option>' + esc(t("toolPickConnFirst")) + "</option></select>";
  if (s.loadingNs) return '<select disabled><option>' + esc(t("loading")) + "</option></select>";
  if (!s.namespaces.length) return '<select disabled><option>' + esc(t("toolNoNamespaces")) + "</option></select>";
  let options = "";
  for (const ns of s.namespaces) {
    options +=
      '<option value="' + esc(ns) + '"' + (ns === s.namespace ? " selected" : "") + ">" + esc(ns) + "</option>";
  }
  return '<select data-change="tool-ns" data-side="' + side + '">' + options + "</select>";
}

function toolScopeCard(side, labelKey, opts) {
  const o = opts || {};
  const s = state[side];
  const conn = selectedConn(s.connectionId);
  const info = state.connInfo[s.connectionId] || {};
  let inner =
    '<div class="tool-scope-label">' +
    esc(t(labelKey)) +
    '</div><div class="tool-scope-controls">' +
    toolConnSelect(side);
  if (!o.noNamespace) inner += toolNsSelect(side);
  inner += "</div>";
  if (conn) {
    inner +=
      '<div class="hint tool-scope-info">' +
      esc(dialectLabel(conn.dialect)) +
      (info.serverVersion ? " · " + esc(info.serverVersion) : "") +
      "</div>";
  }
  return '<div class="tool-scope-item">' + inner + "</div>";
}

// ---------------------------------------------------------------------------
// open / leave / scope sync
// ---------------------------------------------------------------------------
function stopMonitorTimer() {
  if (tools.timer) {
    clearInterval(tools.timer);
    tools.timer = null;
  }
}

function startMonitorTimer() {
  stopMonitorTimer();
  if (!tools.monitor.auto) return;
  tools.timer = setInterval(() => {
    if (state.view === "tool" && state.tool === "monitor" && !state.busy) loadMonitor(true);
  }, 5000);
}

function dropTransferPlan() {
  const tf = tools.transfer;
  if (tf.plan && tf.plan.batchId) rpc("transfer/discard", { batchId: tf.plan.batchId }).catch(() => {});
  tf.plan = null;
}

function leaveTool() {
  stopMonitorTimer();
  dropTransferPlan();
  tools.transfer.result = null;
  tools.transfer.error = "";
  state.tool = "";
}

function resetToolForScope() {
  const tool = state.tool;
  if (tool === "console") {
    tools.console.result = null;
    tools.console.error = "";
  } else if (tool === "transfer") {
    tools.transfer.plan = null;
    tools.transfer.result = null;
    tools.transfer.error = "";
  } else if (tool === "generate") {
    tools.generate.result = null;
    tools.generate.error = "";
  } else if (tool === "mask") {
    const m = tools.mask;
    m.meta = null;
    m.metaKey = "";
    m.rules = {};
    m.result = null;
    m.error = "";
    m.loading = false;
  } else if (tool === "dictionary") {
    tools.dictionary.data = null;
    tools.dictionary.error = "";
    tools.dictionary.key = "";
  } else if (tool === "monitor") {
    tools.monitor.data = null;
    tools.monitor.error = "";
    tools.monitor.key = "";
  } else if (tool === "search") {
    tools.search.data = null;
    tools.search.error = "";
    tools.search.searched = false;
  }
}

async function openTool(tool) {
  if (state.busy || !TOOL_META[tool]) return;
  if (state.view === "wizard") dropBatchesSilently();
  leaveTool();
  state.view = "tool";
  state.tool = tool;
  if (!state.source.connectionId && state.connections.length) state.source.connectionId = state.connections[0].id;
  if (tool === "transfer" && !state.target.connectionId && state.connections.length) {
    const other = state.connections.find((item) => item.id !== state.source.connectionId) || state.connections[0];
    state.target.connectionId = other.id;
  }
  render();
  await ensureToolScope();
  if (state.view === "tool" && state.tool === "monitor") startMonitorTimer();
  render();
}

async function ensureToolScope() {
  const tool = state.tool;
  if (!tool) return;
  await ensureConnInfoForSide("source");
  await ensureNamespaces("source");
  if (tool === "transfer") {
    await ensureConnInfoForSide("target");
    await ensureNamespaces("target");
  }
  if (state.tool !== tool) return;
  await toolScopeReady();
}

async function toolScopeReady() {
  const tool = state.tool;
  if (!tool) return;
  if (!state.source.connectionId) {
    render();
    return;
  }
  if (tool === "monitor") {
    await loadMonitor(false);
    return;
  }
  if (tool === "dictionary") {
    await loadDictionary(false);
    return;
  }
  if (tool === "console" || tool === "search" || tool === "history") {
    render();
    return;
  }
  await loadSideTables("source");
  if (state.tool !== tool) return;
  if (tool === "transfer") syncTransferTables();
  else if (tool === "generate") syncGenerateTables();
  else if (tool === "mask") syncMaskTable();
  render();
  if (tool === "mask") {
    const m = tools.mask;
    const key = state.source.connectionId + "|" + state.source.namespace + "|" + m.selectedTable;
    if (m.selectedTable && (!m.meta || m.metaKey !== key)) await loadMaskMeta();
  }
}

async function onToolConnChange(side, connectionId) {
  const s = state[side];
  if (s.connectionId === connectionId) return;
  const tool = state.tool;
  if (tool === "transfer") dropTransferPlan();
  resetToolForScope();
  s.connectionId = connectionId;
  s.namespaces = [];
  s.namespace = "";
  s.nsKey = "";
  s.namespaceKind = "database";
  s.tables = [];
  s.tablesKey = "";
  s.tablesLoaded = false;
  s.loadingNs = false;
  s.error = "";
  render();
  if (!connectionId) return;
  await ensureConnInfoForSide(side);
  await loadNamespaces(side);
  if (state.tool !== tool || state.view !== "tool") return;
  if (side === "source") await toolScopeReady();
  else render();
}

async function onToolNsChange(side, namespace) {
  const s = state[side];
  if (s.namespace === namespace) return;
  const tool = state.tool;
  if (tool === "transfer") dropTransferPlan();
  resetToolForScope();
  s.namespace = namespace;
  s.tables = [];
  s.tablesKey = "";
  s.tablesLoaded = false;
  render();
  if (side === "source") await toolScopeReady();
  else render();
}

// ---------------------------------------------------------------------------
// tool: SQL console
// ---------------------------------------------------------------------------
function renderQueryResult(result) {
  if (!result) return "";
  const hasColumns = result.columns && result.columns.length;
  const meta = hasColumns
    ? t("consoleResultMeta", { rows: result.rowCount, ms: result.elapsedMs })
    : t("consoleAffected", { n: result.affectedRows });
  let body = "";
  if (hasColumns) {
    const head =
      '<tr><th class="num-col">#</th>' +
      result.columns.map((name) => "<th>" + esc(name) + "</th>").join("") +
      "</tr>";
    const rows = result.rows
      .map(
        (row, index) =>
          '<tr><td class="num-col">' +
          (index + 1) +
          "</td>" +
          row.map((cell) => "<td>" + valueHtml(cell) + "</td>").join("") +
          "</tr>",
      )
      .join("");
    body = '<div class="table-wrap tool-table-wrap"><table class="data-table"><thead>' + head + "</thead><tbody>" + rows + "</tbody></table></div>";
  }
  return (
    '<div class="tool-panel"><div class="tool-panel-head"><span>' +
    esc(t("consoleResultTitle")) +
    '</span><span class="hint">' +
    esc(meta) +
    "</span></div>" +
    body +
    "</div>"
  );
}

function renderConsole() {
  const c = tools.console;
  const conn = selectedConn(state.source.connectionId);
  const recent = tools.historyLog.filter((item) => item.kind === "sql").slice(0, 5);
  let body =
    '<div class="tool-scope">' +
    toolScopeCard("source", "toolScopeConn", { noNamespace: true }) +
    "</div>" +
    '<div class="tool-panel">' +
    '<div class="tool-panel-head"><span>' +
    esc(t("consoleEditor")) +
    '</span><span class="hint">' +
    esc(t("consoleShortcut")) +
    "</span></div>" +
    '<textarea class="sql-editor" id="tool-sql-editor" data-input="console-sql" spellcheck="false" placeholder="' +
    esc(t("consolePlaceholder")) +
    '">' +
    esc(c.sql) +
    "</textarea>" +
    '<div class="tool-toolbar">' +
    '<button class="btn primary" data-act="console-run"' +
    (conn ? "" : " disabled") +
    ">" +
    toolIcon("console") +
    esc(t("consoleRun")) +
    "</button>" +
    '<button class="btn" data-act="console-clear">' +
    esc(t("consoleClear")) +
    "</button>" +
    "</div></div>" +
    toolErrorBox(c.error) +
    renderQueryResult(c.result);
  body +=
    '<div class="tool-panel"><div class="tool-panel-head"><span>' +
    esc(t("consoleRecent")) +
    "</span></div>";
  if (recent.length) {
    body +=
      '<div class="tool-recent">' +
      recent
        .map(
          (item) =>
            '<button class="tool-recent-item" data-act="console-use-history" data-id="' +
            item.id +
            '" title="' +
            esc(item.sql) +
            '"><span class="badge ' +
            (item.ok ? "badge-ok" : "badge-err") +
            '">' +
            esc(item.ok ? t("histOk") : t("histError")) +
            '</span><code class="mono">' +
            esc(shorten(item.sql, 140)) +
            '</code><span class="hint">' +
            esc((item.elapsedMs || 0) + " ms") +
            "</span></button>",
        )
        .join("") +
      "</div>";
  } else {
    body += '<div class="hint tool-empty-line">' + esc(t("consoleNoRecent")) + "</div>";
  }
  body += "</div>";
  return renderToolShell(body);
}

async function runConsole() {
  const c = tools.console;
  const connectionId = state.source.connectionId;
  const sql = (c.sql || "").trim();
  if (!connectionId) {
    toast(t("toolNeedConn"), "error");
    return;
  }
  if (!sql) {
    toast(t("consoleEmpty"), "error");
    return;
  }
  c.error = "";
  c.result = null;
  state.busy = { kind: "load", title: t("loading"), detail: t("progressWait") };
  render();
  const started = Date.now();
  try {
    const resp = await rpc("query/execute", { connectionId, sql, maxRows: 500 });
    c.result = Object.assign({ sql }, resp);
    pushHistory({
      kind: "sql",
      connectionId,
      sql,
      ok: true,
      elapsedMs: resp.elapsedMs,
      detail: resp.columns && resp.columns.length ? t("consoleRows", { n: resp.rowCount }) : t("consoleAffected", { n: resp.affectedRows }),
    });
  } catch (err) {
    c.error = errorText(err);
    pushHistory({
      kind: "sql",
      connectionId,
      sql,
      ok: false,
      elapsedMs: Date.now() - started,
      detail: c.error,
    });
  }
  state.busy = null;
  render();
}

// ---------------------------------------------------------------------------
// tool: data transfer
// ---------------------------------------------------------------------------
function syncTransferTables() {
  const tf = tools.transfer;
  const key = toolScopeKey("source");
  const items = state.source.tables || [];
  if (tf.scopeKey !== key) {
    tf.scopeKey = key;
    tf.selected = {};
    items.forEach((tb) => {
      tf.selected[tb.name] = tb.kind === "table";
    });
    return;
  }
  const names = new Set(items.map((tb) => tb.name));
  Object.keys(tf.selected).forEach((name) => {
    if (!names.has(name)) delete tf.selected[name];
  });
  items.forEach((tb) => {
    if (tf.selected[tb.name] === undefined) tf.selected[tb.name] = tb.kind === "table";
  });
}

function selectedTransferNames() {
  const tf = tools.transfer;
  return (state.source.tables || [])
    .filter((tb) => tb.kind === "table" && tf.selected[tb.name])
    .map((tb) => tb.name);
}

function transferReady() {
  return !!(
    state.source.connectionId &&
    state.source.namespace &&
    state.target.connectionId &&
    state.target.namespace &&
    selectedTransferNames().length
  );
}

function transferActionLabel(entry) {
  if (entry.status === "error") return "—";
  if (entry.create) return t("xferActionCreate");
  return entry.mode === "replace" ? t("xferActionReplace") : t("xferActionAppend");
}

function renderTransferNotes(entry) {
  const parts = [];
  for (const warning of entry.warnings || []) parts.push('<div class="note-line warn">' + esc(warning) + "</div>");
  if (entry.error) parts.push('<div class="note-line err">' + esc(entry.error) + "</div>");
  if (entry.skippedColumns && entry.skippedColumns.length) {
    parts.push('<div class="note-line">' + esc(t("xferCols", { n: entry.skippedColumns.length })) + ": " + esc(entry.skippedColumns.join(", ")) + "</div>");
  }
  if (entry.ddl && entry.ddl.length) {
    parts.push(
      '<details class="ddl-details"><summary>' +
        esc(t("xferDdl")) +
        " (" +
        entry.ddl.length +
        ')</summary><pre class="sql-block">' +
        esc(entry.ddl.join(";\n") + ";") +
        "</pre></details>",
    );
  }
  return parts.length ? parts.join("") : '<span class="muted">—</span>';
}

function renderTransferPlan(plan, mode) {
  const summary = plan.summary || {};
  const chips = toolChips([
    { label: t("xferSummaryTables"), value: summary.tables || 0 },
    { label: t("xferSummaryCompared"), value: summary.compared || 0 },
    { label: t("xferSummaryFailed"), value: summary.failed || 0 },
    { label: t("xferSummaryCreate"), value: summary.willCreate || 0 },
    { label: t("xferSummaryRows"), value: summary.totalRows || 0 },
    { label: t("xferSummaryElapsed"), value: (summary.elapsedMs || 0) + " ms" },
  ]);
  const head =
    "<tr><th>" +
    esc(t("xferColTable")) +
    "</th><th>" +
    esc(t("xferColAction")) +
    "</th><th>" +
    esc(t("xferColColumns")) +
    "</th><th>" +
    esc(t("xferColRows")) +
    "</th><th>" +
    esc(t("xferColStatus")) +
    "</th><th>" +
    esc(t("xferColNotes")) +
    "</th></tr>";
  const rows = (plan.entries || [])
    .map(
      (entry) =>
        "<tr><td><span class=\"mono\">" +
        esc(entry.name) +
        "</span></td><td>" +
        esc(transferActionLabel(entry)) +
        '</td><td class="num-col">' +
        (entry.columns ? entry.columns.length : 0) +
        '</td><td class="num-col">' +
        (entry.rowCount === null || entry.rowCount === undefined ? "—" : entry.rowCount) +
        '</td><td><span class="badge ' +
        (entry.status === "error" ? "badge-err" : "badge-ok") +
        '">' +
        esc(entry.status === "error" ? t("xferStatusError") : t("xferStatusOk")) +
        "</span></td><td>" +
        renderTransferNotes(entry) +
        "</td></tr>",
    )
    .join("");
  return (
    '<div class="tool-panel"><div class="tool-panel-head"><span>' +
    esc(t("xferPlanTitle")) +
    '</span><span class="hint mono">' +
    esc(plan.batchId || "") +
    " · " +
    esc(mode === "replace" ? t("xferActionReplace") : t("xferActionAppend")) +
    "</span></div>" +
    chips +
    '<div class="table-wrap tool-table-wrap"><table class="data-table"><thead>' +
    head +
    "</thead><tbody>" +
    rows +
    "</tbody></table></div></div>"
  );
}

function renderTransferResult(result) {
  const head =
    "<tr><th>" +
    esc(t("xferColTable")) +
    "</th><th>" +
    esc(t("xferColStatus")) +
    "</th><th>" +
    esc(t("xferColRows")) +
    "</th><th>" +
    esc(t("xferSummaryElapsed")) +
    "</th><th>" +
    esc(t("xferColNotes")) +
    "</th></tr>";
  const rows = (result.tables || [])
    .map(
      (entry) =>
        "<tr><td><span class=\"mono\">" +
        esc(entry.name) +
        '</span></td><td><span class="badge ' +
        (entry.error ? "badge-err" : "badge-ok") +
        '">' +
        esc(entry.error ? t("xferStatusError") : t("histOk")) +
        '</span></td><td class="num-col">' +
        (entry.rowsCopied || 0) +
        '</td><td class="num-col">' +
        (entry.elapsedMs || 0) +
        " ms</td><td>" +
        renderTransferNotes(entry) +
        "</td></tr>",
    )
    .join("");
  return (
    '<div class="tool-panel ' +
    (result.success ? "panel-ok" : "panel-warn") +
    '"><div class="tool-panel-head"><span>' +
    esc(t("xferResultTitle")) +
    '</span><span class="badge ' +
    (result.success ? "badge-ok" : "badge-warn") +
    '">' +
    esc(result.success ? t("xferDoneOk") : t("xferDonePartial")) +
    "</span></div>" +
    '<div class="hint tool-result-meta">' +
    esc(
      t("xferResultMeta", {
        total: result.total || 0,
        executed: result.executed || 0,
        failed: result.failed || 0,
        rows: result.rowsCopied || 0,
        ms: result.elapsedMs || 0,
      }),
    ) +
    '</div><div class="table-wrap tool-table-wrap"><table class="data-table"><thead>' +
    head +
    "</thead><tbody>" +
    rows +
    "</tbody></table></div></div>"
  );
}

function renderTransfer() {
  const tf = tools.transfer;
  const items = state.source.tables || [];
  const selectedCount = selectedTransferNames().length;
  let body =
    '<div class="tool-scope tool-scope--pair">' +
    toolScopeCard("source", "toolSourceLabel") +
    toolScopeCard("target", "toolTargetLabel") +
    "</div>" +
    '<div class="tool-panel"><div class="tool-panel-head"><span>' +
    esc(t("xferTables")) +
    '</span><span class="hint">' +
    esc(t("toolSelectedCount", { n: selectedCount })) +
    '</span></div><div class="tool-toolbar"><button class="btn small" data-act="transfer-select-all" data-on="1">' +
    esc(t("toolAll")) +
    '</button><button class="btn small" data-act="transfer-select-all" data-on="0">' +
    esc(t("toolNone")) +
    '</button><span class="toolbar-sep"></span><span class="tool-field-label">' +
    esc(t("xferMode")) +
    '</span><label class="check"><input type="radio" name="xfer-mode" data-change="transfer-mode" value="append"' +
    (tf.mode !== "replace" ? " checked" : "") +
    ">" +
    esc(t("xferAppend")) +
    '</label><label class="check"><input type="radio" name="xfer-mode" data-change="transfer-mode" value="replace"' +
    (tf.mode === "replace" ? " checked" : "") +
    ">" +
    esc(t("xferReplace")) +
    "</label></div>";
  if (state.source.loadingTables) {
    body += '<div class="hint tool-empty-line">' + esc(t("loading")) + "</div>";
  } else if (!items.length) {
    body += '<div class="hint tool-empty-line">' + esc(t("toolNoTables")) + "</div>";
  } else {
    body +=
      '<div class="tool-table-list">' +
      items
        .map((tb) => {
          const isView = tb.kind !== "table";
          const checked = !isView && !!tf.selected[tb.name];
          return (
            '<label class="tool-table-row' +
            (checked ? " checked" : "") +
            (isView ? " disabled" : "") +
            '"><input type="checkbox" data-change="transfer-table" data-name="' +
            esc(tb.name) +
            '"' +
            (checked ? " checked" : "") +
            (isView ? " disabled" : "") +
            '><span class="tool-table-name mono">' +
            esc(tb.name) +
            "</span>" +
            (isView ? '<span class="badge badge-view">' + esc(t("searchKindView")) + "</span>" : "") +
            "</label>"
          );
        })
        .join("") +
      "</div>";
  }
  body += "</div>";
  body += toolErrorBox(tf.error);
  if (tf.plan && !tf.result) {
    body += renderTransferPlan(tf.plan, tf.mode);
    body +=
      '<div class="tool-actions">' +
      '<button class="btn primary" data-act="transfer-execute">' +
      toolIcon("transfer") +
      esc(t("xferExecute")) +
      "</button>" +
      '<button class="btn" data-act="transfer-recompare">' +
      esc(t("xferRecompare")) +
      "</button></div>";
  } else if (tf.result) {
    body += renderTransferResult(tf.result);
    body +=
      '<div class="tool-actions"><button class="btn" data-act="transfer-recompare">' +
      icon("refresh") +
      esc(t("xferRecompare")) +
      "</button></div>";
  } else {
    body +=
      '<div class="tool-actions"><button class="btn primary" data-act="transfer-compare"' +
      (transferReady() ? "" : " disabled") +
      ">" +
      toolIcon("transfer") +
      esc(t("xferCompare")) +
      "</button></div>";
  }
  return renderToolShell(body);
}

async function runTransferCompare() {
  const tf = tools.transfer;
  tf.error = "";
  tf.result = null;
  dropTransferPlan();
  if (!state.source.connectionId || !state.target.connectionId || !state.source.namespace || !state.target.namespace) {
    tf.error = t("xferNeedSides");
    render();
    return;
  }
  const names = selectedTransferNames();
  if (!names.length) {
    toast(t("toolSelectTables"), "error");
    return;
  }
  state.busy = { kind: "load", title: t("xferBusyCompare"), detail: t("progressWait") };
  render();
  try {
    const plan = await rpc("transfer/compare", {
      source: scopePayload("source"),
      target: scopePayload("target"),
      tables: names,
      mode: tf.mode,
    });
    tf.plan = plan;
  } catch (err) {
    tf.error = errorText(err);
  }
  state.busy = null;
  render();
}

async function runTransferExecute() {
  const tf = tools.transfer;
  if (!tf.plan || !tf.plan.batchId) return;
  tf.error = "";
  const all = (tf.plan.entries || []).length;
  state.busy = { kind: "execute", title: t("xferBusyExecute"), detail: t("progressWait"), total: all, done: 0, table: "" };
  render();
  try {
    const result = await rpc("transfer/execute", { batchId: tf.plan.batchId, continueOnError: true });
    tf.result = result;
    pushHistory({
      kind: "transfer",
      connectionId: state.source.connectionId,
      sql: "TRANSFER " + connectionName(state.source.connectionId) + " / " + state.source.namespace + " → " + connectionName(state.target.connectionId) + " / " + state.target.namespace + ": " + selectedTransferNames().join(", "),
      ok: !!result.success,
      elapsedMs: result.elapsedMs || 0,
      detail: t("xferResultMeta", {
        total: result.total || 0,
        executed: result.executed || 0,
        failed: result.failed || 0,
        rows: result.rowsCopied || 0,
        ms: result.elapsedMs || 0,
      }),
    });
  } catch (err) {
    tf.error = errorText(err);
  }
  state.busy = null;
  render();
}

// ---------------------------------------------------------------------------
// tool: data generation
// ---------------------------------------------------------------------------
function syncGenerateTables() {
  const g = tools.generate;
  const key = toolScopeKey("source");
  const items = (state.source.tables || []).filter((tb) => tb.kind === "table");
  if (g.scopeKey !== key) {
    g.scopeKey = key;
    g.selected = {};
    g.rowsByTable = {};
    items.forEach((tb) => {
      g.selected[tb.name] = false;
      g.rowsByTable[tb.name] = g.rowsAll || 10;
    });
    return;
  }
  const names = new Set(items.map((tb) => tb.name));
  Object.keys(g.selected).forEach((name) => {
    if (!names.has(name)) {
      delete g.selected[name];
      delete g.rowsByTable[name];
    }
  });
  items.forEach((tb) => {
    if (g.selected[tb.name] === undefined) g.selected[tb.name] = false;
    if (g.rowsByTable[tb.name] === undefined) g.rowsByTable[tb.name] = g.rowsAll || 10;
  });
}

function renderGenerateResult(result) {
  const chips = toolChips([
    { label: t("xferSummaryTables"), value: result.total || 0 },
    { label: t("genOk"), value: result.succeeded || 0 },
    { label: t("genFailed"), value: result.failed || 0 },
    { label: t("genColInserted"), value: result.inserted || 0 },
    { label: t("xferSummaryElapsed"), value: (result.elapsedMs || 0) + " ms" },
  ]);
  const head =
    "<tr><th>" +
    esc(t("genColTable")) +
    "</th><th>" +
    esc(t("genColRequested")) +
    "</th><th>" +
    esc(t("genColInserted")) +
    "</th><th>" +
    esc(t("genColStatus")) +
    "</th><th>" +
    esc(t("genColNotes")) +
    "</th></tr>";
  const rows = (result.tables || [])
    .map(
      (entry) =>
        "<tr><td><span class=\"mono\">" +
        esc(entry.table) +
        '</span></td><td class="num-col">' +
        (entry.requestedRows === null || entry.requestedRows === undefined ? "—" : entry.requestedRows) +
        '</td><td class="num-col">' +
        (entry.insertedRows || 0) +
        '</td><td><span class="badge ' +
        (entry.success ? "badge-ok" : "badge-err") +
        '">' +
        esc(entry.success ? t("genOk") : t("genFailed")) +
        '</span></td><td class="num-cell">' +
        (entry.error ? '<span class="note-line err">' + esc(entry.error) + "</span>" : '<span class="muted">—</span>') +
        "</td></tr>",
    )
    .join("");
  return (
    '<div class="tool-panel ' +
    (result.success ? "panel-ok" : "panel-warn") +
    '"><div class="tool-panel-head"><span>' +
    esc(t("genResultTitle")) +
    "</span></div>" +
    chips +
    '<div class="table-wrap tool-table-wrap"><table class="data-table"><thead>' +
    head +
    "</thead><tbody>" +
    rows +
    "</tbody></table></div></div>"
  );
}

function renderGenerate() {
  const g = tools.generate;
  const items = (state.source.tables || []).filter((tb) => tb.kind === "table");
  const selectedCount = items.filter((tb) => g.selected[tb.name]).length;
  let body =
    '<div class="tool-scope">' +
    toolScopeCard("source", "toolSourceLabel") +
    "</div>" +
    '<div class="tool-panel"><div class="tool-panel-head"><span>' +
    esc(t("genTables")) +
    '</span><span class="hint">' +
    esc(t("toolSelectedCount", { n: selectedCount })) +
    '</span></div><div class="tool-toolbar"><button class="btn small" data-act="generate-select-all" data-on="1">' +
    esc(t("toolAll")) +
    '</button><button class="btn small" data-act="generate-select-all" data-on="0">' +
    esc(t("toolNone")) +
    '</button><span class="toolbar-sep"></span><span class="tool-field-label">' +
    esc(t("genRowsAll")) +
    '</span><input class="input-num" type="number" min="1" max="5000" value="' +
    esc(g.rowsAll) +
    '" data-change="gen-rows-all"><span class="toolbar-sep"></span><span class="tool-field-label">' +
    esc(t("genPrefix")) +
    '</span><input type="text" class="input-prefix" value="' +
    esc(g.prefix) +
    '" data-input="gen-prefix" placeholder="test_"></div>' +
    '<div class="hint tool-hint">' +
    esc(t("genHint")) +
    "</div>";
  if (state.source.loadingTables) {
    body += '<div class="hint tool-empty-line">' + esc(t("loading")) + "</div>";
  } else if (!items.length) {
    body += '<div class="hint tool-empty-line">' + esc(t("toolNoTables")) + "</div>";
  } else {
    body +=
      '<div class="tool-table-list">' +
      items
        .map((tb) => {
          const checked = !!g.selected[tb.name];
          const rows = g.rowsByTable[tb.name] === undefined ? g.rowsAll : g.rowsByTable[tb.name];
          return (
            '<div class="tool-table-row' +
            (checked ? " checked" : "") +
            '"><label class="check grow"><input type="checkbox" data-change="generate-table" data-name="' +
            esc(tb.name) +
            '"' +
            (checked ? " checked" : "") +
            '><span class="tool-table-name mono">' +
            esc(tb.name) +
            '</span></label><label class="tool-rows-field"><span class="hint">' +
            esc(t("genRows")) +
            '</span><input type="number" min="1" max="5000" value="' +
            esc(rows) +
            '" data-change="generate-rows" data-name="' +
            esc(tb.name) +
            '"></label></div>'
          );
        })
        .join("") +
      "</div>";
  }
  body +=
    '<div class="tool-actions"><button class="btn primary" data-act="generate-run"' +
    (selectedCount ? "" : " disabled") +
    ">" +
    toolIcon("generate") +
    esc(t("genRun")) +
    "</button></div></div>" +
    toolErrorBox(g.error) +
    (g.result ? renderGenerateResult(g.result) : "");
  return renderToolShell(body);
}

function clampRows(value) {
  const number = Math.floor(Number(value));
  if (!isFinite(number) || number < 1) return 1;
  if (number > 5000) return 5000;
  return number;
}

async function runGenerate() {
  const g = tools.generate;
  g.error = "";
  const tables = (state.source.tables || [])
    .filter((tb) => tb.kind === "table" && g.selected[tb.name])
    .map((tb) => ({ table: tb.name, rows: clampRows(g.rowsByTable[tb.name]) }));
  if (!tables.length) {
    toast(t("genNoTables"), "error");
    return;
  }
  state.busy = { kind: "load", title: t("genBusy"), detail: tables.map((item) => item.table).slice(0, 4).join(", ") };
  render();
  try {
    const resp = await rpc("generate/run", {
      scope: scopePayload("source"),
      tables,
      prefix: g.prefix || "test_",
    });
    g.result = resp;
    pushHistory({
      kind: "generate",
      connectionId: state.source.connectionId,
      sql: "GENERATE " + tables.map((item) => item.table + "×" + item.rows).join(", "),
      ok: !!resp.success,
      elapsedMs: resp.elapsedMs || 0,
      detail: t("genResultMeta", {
        total: resp.total || 0,
        succeeded: resp.succeeded || 0,
        failed: resp.failed || 0,
        inserted: resp.inserted || 0,
        ms: resp.elapsedMs || 0,
      }),
    });
  } catch (err) {
    g.error = errorText(err);
  }
  state.busy = null;
  render();
}

// ---------------------------------------------------------------------------
// tool: data masking
// ---------------------------------------------------------------------------
function syncMaskTable() {
  const m = tools.mask;
  const key = toolScopeKey("source");
  const tables = (state.source.tables || []).filter((tb) => tb.kind === "table").map((tb) => tb.name);
  if (m.scopeKey !== key) {
    m.scopeKey = key;
    m.selectedTable = tables[0] || "";
    m.meta = null;
    m.metaKey = "";
    m.rules = {};
    m.result = null;
    m.error = "";
    return;
  }
  if (!tables.includes(m.selectedTable)) {
    m.selectedTable = tables[0] || "";
    m.meta = null;
    m.metaKey = "";
    m.rules = {};
    m.result = null;
  }
}

async function loadMaskMeta() {
  const m = tools.mask;
  const table = m.selectedTable;
  m.meta = null;
  m.metaKey = "";
  m.rules = {};
  m.result = null;
  m.error = "";
  if (!table) {
    render();
    return;
  }
  const key = state.source.connectionId + "|" + state.source.namespace + "|" + table;
  m.loading = true;
  render();
  try {
    const meta = await rpc("sync/table_meta", {
      connectionId: state.source.connectionId,
      namespace: state.source.namespace,
      table,
    });
    if (tools.mask === m && m.selectedTable === table) {
      m.meta = meta;
      m.metaKey = key;
    }
  } catch (err) {
    if (tools.mask === m && m.selectedTable === table) m.error = errorText(err);
  }
  m.loading = false;
  if (state.view === "tool" && state.tool === "mask") render();
}

function ruleLabel(rule) {
  switch (rule) {
    case "null":
      return t("maskRuleNull");
    case "fixed":
      return t("maskRuleFixed");
    case "mask":
      return t("maskRuleMask");
    case "random":
      return t("maskRuleRandom");
    case "email":
      return t("maskRuleEmail");
    default:
      return t("maskRuleNone");
  }
}

function renderMask() {
  const m = tools.mask;
  const tables = (state.source.tables || []).filter((tb) => tb.kind === "table");
  let body = '<div class="tool-scope">' + toolScopeCard("source", "toolSourceLabel") + "</div>";
  let options = "";
  for (const tb of tables) {
    options +=
      '<option value="' + esc(tb.name) + '"' + (tb.name === m.selectedTable ? " selected" : "") + ">" + esc(tb.name) + "</option>";
  }
  body +=
    '<div class="tool-panel"><div class="tool-panel-head"><span>' +
    esc(t("maskTable")) +
    '</span><span class="hint">' +
    esc(t("maskHint")) +
    '</span></div><div class="tool-toolbar"><select data-change="mask-table"' +
    (tables.length ? "" : " disabled") +
    ">" +
    (tables.length ? options : '<option value="">' + esc(t("toolNoTables")) + "</option>") +
    "</select>";
  const meta = m.meta;
  const hasPk = !!(meta && meta.primaryKey && meta.primaryKey.length);
  const rulesUsed = meta ? (meta.columns || []).filter((col) => m.rules[col.name] && m.rules[col.name].rule).length : 0;
  body +=
    '<span class="grow"></span><button class="btn primary" data-act="mask-run"' +
    (meta && hasPk && rulesUsed ? "" : " disabled") +
    ">" +
    toolIcon("mask") +
    esc(t("maskRun")) +
    "</button></div>";
  if (state.source.loadingTables || m.loading) {
    body += '<div class="hint tool-empty-line">' + esc(t("loading")) + "</div>";
  } else if (!tables.length) {
    body += '<div class="hint tool-empty-line">' + esc(t("toolNoTables")) + "</div>";
  } else if (!m.selectedTable) {
    body += '<div class="hint tool-empty-line">' + esc(t("maskSelectTable")) + "</div>";
  } else if (meta && !hasPk) {
    body +=
      '<div class="error-box tool-error">' +
      icon("warn") +
      "<span>" +
      esc(t("maskNoPk")) +
      "</span></div>";
  }
  if (meta && meta.columns) {
    const pkSet = new Set(meta.primaryKey || []);
    let rows = "";
    for (const col of meta.columns) {
      const current = m.rules[col.name] || { rule: "", value: "" };
      const rule = current.rule || "";
      const ruleOptions = ["", "null", "fixed", "mask", "random", "email"]
        .map(
          (value) =>
            '<option value="' +
            value +
            '"' +
            (value === rule ? " selected" : "") +
            ">" +
            esc(ruleLabel(value)) +
            "</option>",
        )
        .join("");
      rows +=
        '<tr><td><span class="mono">' +
        esc(col.name) +
        "</span>" +
        (pkSet.has(col.name) || col.primaryKey ? ' <span class="badge badge-pk">' + esc(t("maskPkBadge")) + "</span>" : "") +
        '</td><td class="mono">' +
        esc(col.dataType || col.data_type || "") +
        '</td><td><select data-change="mask-rule" data-column="' +
        esc(col.name) +
        '">' +
        ruleOptions +
        "</select>" +
        (rule === "fixed"
          ? ' <input type="text" class="input-fixed" value="' +
            esc(current.value || "") +
            '" placeholder="' +
            esc(t("maskFixedPlaceholder")) +
            '" data-input="mask-value" data-column="' +
            esc(col.name) +
            '">'
          : "") +
        "</td></tr>";
    }
    body +=
      '<div class="table-wrap tool-table-wrap"><table class="data-table mask-table"><thead><tr><th>' +
      esc(t("maskColColumn")) +
      "</th><th>" +
      esc(t("maskColType")) +
      "</th><th>" +
      esc(t("maskColRule")) +
      "</th></tr></thead><tbody>" +
      rows +
      "</tbody></table></div>";
  }
  body += "</div>" + toolErrorBox(m.error);
  if (m.result) {
    const entry = (m.result.tables || [])[0] || {};
    body +=
      '<div class="tool-panel ' +
      (entry.success ? "panel-ok" : "panel-err") +
      '"><div class="tool-panel-head"><span>' +
      esc(t("maskResultTitle")) +
      '</span><span class="badge ' +
      (entry.success ? "badge-ok" : "badge-err") +
      '">' +
      esc(entry.success ? t("histOk") : t("histError")) +
      "</span></div>" +
      '<div class="hint tool-result-meta">' +
      esc(t("maskResultMeta", { rows: entry.rows || 0, updated: entry.updated || 0, ms: entry.elapsedMs || 0 })) +
      "</div>" +
      (entry.error ? '<div class="error-box tool-error">' + icon("err") + "<span>" + esc(entry.error) + "</span></div>" : "") +
      "</div>";
  }
  return renderToolShell(body);
}

async function runMask() {
  const m = tools.mask;
  m.error = "";
  if (!m.selectedTable || !m.meta) {
    toast(t("maskSelectTable"), "error");
    return;
  }
  if (!(m.meta.primaryKey && m.meta.primaryKey.length)) {
    toast(t("maskNoPk"), "error");
    return;
  }
  const rules = Object.keys(m.rules)
    .filter((name) => m.rules[name] && m.rules[name].rule)
    .map((name) => {
      const item = { column: name, rule: m.rules[name].rule };
      if (m.rules[name].rule === "fixed") item.value = m.rules[name].value === undefined ? "" : String(m.rules[name].value);
      return item;
    });
  if (!rules.length) {
    toast(t("maskNoRules"), "error");
    return;
  }
  m.result = null;
  state.busy = { kind: "load", title: t("maskBusy"), detail: t("maskBusyDetail", { table: m.selectedTable }) };
  render();
  try {
    const resp = await rpc("mask/run", {
      scope: scopePayload("source"),
      tables: [{ table: m.selectedTable, rules }],
    });
    m.result = resp;
    const entry = (resp.tables || [])[0] || {};
    pushHistory({
      kind: "mask",
      connectionId: state.source.connectionId,
      sql: t("maskHistory", { table: m.selectedTable, cols: rules.map((item) => item.column + "=" + item.rule).join(", ") }),
      ok: !!entry.success,
      elapsedMs: entry.elapsedMs || 0,
      detail: t("maskResultMeta", { rows: entry.rows || 0, updated: entry.updated || 0, ms: entry.elapsedMs || 0 }),
    });
  } catch (err) {
    m.error = errorText(err);
  }
  state.busy = null;
  render();
}

// ---------------------------------------------------------------------------
// tool: data dictionary
// ---------------------------------------------------------------------------
async function loadDictionary(force) {
  const d = tools.dictionary;
  const cid = state.source.connectionId;
  const ns = state.source.namespace;
  if (!cid || !ns) {
    d.data = null;
    d.error = "";
    render();
    return;
  }
  const key = cid + "|" + ns;
  if (!force && d.data && d.key === key) {
    render();
    return;
  }
  d.busy = true;
  d.error = "";
  render();
  try {
    const data = await rpc("dictionary/data", { scope: scopePayload("source") });
    if (state.source.connectionId === cid && state.source.namespace === ns) {
      d.data = data;
      d.key = key;
    }
  } catch (err) {
    d.error = errorText(err);
    d.data = null;
  }
  d.busy = false;
  if (state.view === "tool" && state.tool === "dictionary") render();
}

function dictionaryMarkdown(data) {
  const lines = [];
  const conn = data.connection || {};
  lines.push("# " + t("dictMdTitle"));
  lines.push("");
  lines.push("- " + t("dictMdScope") + ": " + (conn.name || conn.id || "") + " (" + (conn.dialect || "") + ") / " + (data.namespace || ""));
  lines.push("- " + t("dictMdGenerated") + ": " + formatTime(Date.now()));
  lines.push("");
  for (const tb of data.tables || []) {
    lines.push("## " + tb.name + " (" + tb.kind + ")");
    lines.push("");
    if (tb.rowCount !== null && tb.rowCount !== undefined) lines.push("- " + t("dictMdRows") + ": " + tb.rowCount);
    if (tb.primaryKey && tb.primaryKey.length) lines.push("- " + t("dictMdColPk") + ": " + tb.primaryKey.join(", "));
    lines.push("");
    lines.push(
      "| " +
        [t("dictColOrder"), t("dictMdColColumn"), t("dictMdColType"), t("dictMdColNull"), t("dictMdColDefault"), t("dictMdColAuto"), t("dictMdColPk")].join(" | ") +
        " |",
    );
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    (tb.columns || []).forEach((col, index) => {
      const defaultValue = col.defaultValue === null || col.defaultValue === undefined ? "" : String(col.defaultValue);
      lines.push(
        "| " +
          [
            index + 1,
            col.name,
            col.dataType || "",
            col.nullable ? "yes" : "no",
            defaultValue.replace(/\|/g, "\\|").replace(/\r?\n/g, " "),
            col.autoIncrement ? "yes" : "no",
            col.primaryKey ? "yes" : "no",
          ].join(" | ") +
          " |",
      );
    });
    lines.push("");
    if (tb.indexes && tb.indexes.length) {
      lines.push(t("dictMdIndexes") + ":");
      for (const idx of tb.indexes) {
        lines.push("- `" + idx.name + "`" + (idx.unique ? " (UNIQUE)" : "") + ": " + (idx.columns || []).join(", "));
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}

async function copyDictionary() {
  const d = tools.dictionary;
  if (!d.data) return;
  try {
    await copyTextToClipboard(dictionaryMarkdown(d.data));
    toast(t("dictCopied"), "ok");
  } catch (err) {
    toast(t("copyFailed", { msg: errorText(err) }), "error");
  }
}

function renderDictionary() {
  const d = tools.dictionary;
  const data = d.data;
  const filter = (d.filter || "").trim().toLowerCase();
  let body =
    '<div class="tool-scope">' +
    toolScopeCard("source", "toolSourceLabel") +
    "</div>";
  body +=
    '<div class="tool-panel"><div class="tool-panel-head"><span>' +
    esc(t("toolDictionaryTitle")) +
    (data ? '<span class="hint"> · ' + esc(t("dictTableCount", { n: (data.tables || []).length })) + "</span>" : "") +
    '</span><span class="tool-panel-actions"><input type="text" class="input-filter" value="' +
    esc(d.filter) +
    '" placeholder="' +
    esc(t("dictFilter")) +
    '" data-input="dictionary-filter"><button class="btn small" data-act="dictionary-refresh">' +
    icon("refresh") +
    esc(t("dictRefresh")) +
    '</button><button class="btn small" data-act="dictionary-copy"' +
    (data ? "" : " disabled") +
    ">" +
    icon("copy") +
    esc(t("dictCopy")) +
    "</button></span></div>";
  if (data) {
    const conn = data.connection || {};
    body +=
      '<div class="tool-chips"><span class="tool-chip"><span class="tool-chip-label">' +
      esc(t("toolScopeConn")) +
      '</span><span class="tool-chip-value">' +
      esc(conn.name || conn.id || "—") +
      '</span></span><span class="tool-chip"><span class="tool-chip-label">' +
      esc(t("toolScopeNamespace")) +
      '</span><span class="tool-chip-value">' +
      esc(data.namespace || "—") +
      '</span></span><span class="tool-chip"><span class="tool-chip-label">' +
      esc(t("toolServerVersion")) +
      '</span><span class="tool-chip-value">' +
      esc((conn.serverVersion || "—") + " · " + dialectLabel(conn.dialect)) +
      "</span></span></div>";
  }
  body += "</div>" + toolErrorBox(d.error);
  if (d.busy && !data) {
    body += '<div class="tool-panel"><div class="hint tool-empty-line">' + esc(t("dictBusy")) + "</div></div>";
  } else if (data) {
    if (data.truncated) {
      body += '<div class="error-box tool-error">' + icon("warn") + "<span>" + esc(t("dictTableCount", { n: 200 })) + "</span></div>";
    }
    const tables = data.tables || [];
    if (!tables.length) {
      body += '<div class="tool-empty tool-empty-line">' + esc(t("dictNoData")) + "</div>";
    } else {
      let visibleCount = 0;
      body += tables
        .map((tb) => {
          const show = !filter || tb.name.toLowerCase().includes(filter);
          if (show) visibleCount += 1;
          const indexes = tb.indexes || [];
          const pk = tb.primaryKey || [];
          const cols = tb.columns || [];
          const rows = cols
            .map(
              (col, index) =>
                "<tr><td class=\"num-col\">" +
                (index + 1) +
                '</td><td><span class="mono">' +
                esc(col.name) +
                "</span></td><td class=\"mono\">" +
                esc(col.dataType || "") +
                "</td><td>" +
                esc(col.nullable ? t("dictYes") : t("dictNo")) +
                "</td><td class=\"mono\">" +
                esc(col.defaultValue === null || col.defaultValue === undefined ? "—" : String(col.defaultValue)) +
                "</td><td>" +
                esc(col.autoIncrement ? t("dictYes") : "—") +
                "</td><td>" +
                (col.primaryKey ? '<span class="badge badge-pk">' + esc(t("dictYes")) + "</span>" : "—") +
                "</td></tr>",
            )
            .join("");
          const indexHtml = indexes.length
            ? indexes
                .map(
                  (idx) =>
                    '<span class="dict-index"><code class="mono">' +
                    esc(idx.name) +
                    "</code>" +
                    (idx.unique ? '<span class="badge badge-pk">UNIQUE</span>' : "") +
                    " (" +
                    esc((idx.columns || []).join(", ")) +
                    ")</span>",
                )
                .join("")
            : '<span class="muted">' + esc(t("dictNoIndexes")) + "</span>";
          return (
            '<div class="tool-panel dict-table" data-dict-table="' +
            esc(tb.name) +
            '"' +
            (show ? "" : ' style="display:none"') +
            '><div class="dict-head"><span class="dict-name mono">' +
            esc(tb.name) +
            '</span><span class="badge badge-view">' +
            esc(tb.kind === "view" ? t("searchKindView") : t("searchKindTable")) +
            '</span><span class="badge badge-soft">' +
            esc(tb.rowCount === null || tb.rowCount === undefined ? t("dictRowsUnknown") : t("dictRows", { n: tb.rowCount })) +
            '</span><span class="badge badge-soft">' +
            esc(t("dictColumns")) +
            " · " +
            cols.length +
            '</span><span class="badge badge-pk">' +
            (pk.length ? esc(t("dictPkLabel") + ": " + pk.join(", ")) : esc(t("dictNoPk"))) +
            "</span></div>" +
            '<div class="table-wrap tool-table-wrap"><table class="data-table"><thead><tr><th class="num-col">' +
            esc(t("dictColOrder")) +
            "</th><th>" +
            esc(t("dictColName")) +
            "</th><th>" +
            esc(t("dictColType")) +
            "</th><th>" +
            esc(t("dictColNull")) +
            "</th><th>" +
            esc(t("dictColDefault")) +
            "</th><th>" +
            esc(t("dictColAuto")) +
            "</th><th>" +
            esc(t("dictColPk")) +
            "</th></tr></thead><tbody>" +
            rows +
            '</tbody></table></div><div class="dict-indexes"><span class="dict-indexes-label">' +
            esc(t("dictIndexes")) +
            ":</span>" +
            indexHtml +
            "</div></div>"
          );
        })
        .join("");
      body += '<div class="hint tool-empty-line" id="dict-filter-empty"' + (visibleCount ? ' style="display:none"' : "") + ">" + esc(t("dictEmpty")) + "</div>";
    }
  }
  return renderToolShell(body);
}

function applyDictFilterDom() {
  const filter = (tools.dictionary.filter || "").trim().toLowerCase();
  let visible = 0;
  document.querySelectorAll("[data-dict-table]").forEach((el) => {
    const name = el.dataset.dictTable || "";
    const show = !filter || name.toLowerCase().includes(filter);
    el.style.display = show ? "" : "none";
    if (show) visible += 1;
  });
  const empty = document.getElementById("dict-filter-empty");
  if (empty) empty.style.display = visible ? "none" : "";
}

// ---------------------------------------------------------------------------
// tool: server monitor
// ---------------------------------------------------------------------------
function metricLabel(metric) {
  const key = "monMetric_" + metric.key;
  const text = t(key);
  if (text !== key) return text;
  return metric.label || metric.key;
}

function formatMetric(metric) {
  const value = metric.value;
  if (value === null || value === undefined || value === "") return "—";
  const text = String(value);
  const numeric = Number(text);
  if (metric.key === "db_size" && isFinite(numeric)) return humanBytes(numeric);
  if ((metric.key === "Bytes_received" || metric.key === "Bytes_sent") && isFinite(numeric)) {
    return humanBytes(numeric) + " (" + text + ")";
  }
  return text;
}

async function loadMonitor(silent) {
  const m = tools.monitor;
  const cid = state.source.connectionId;
  if (!cid) {
    m.data = null;
    m.error = "";
    if (!silent) render();
    return;
  }
  if (m.busy && silent) return;
  m.busy = true;
  if (!silent) {
    m.error = "";
    render();
  }
  try {
    const data = await rpc("monitor/stats", { connectionId: cid });
    if (state.source.connectionId === cid) {
      m.data = data;
      m.error = "";
      m.updatedAt = Date.now();
    }
  } catch (err) {
    if (!silent) m.error = errorText(err);
  }
  m.busy = false;
  if (state.view === "tool" && state.tool === "monitor") render();
}

function renderMonitor() {
  const m = tools.monitor;
  const data = m.data;
  const conn = state.source.connectionId ? selectedConn(state.source.connectionId) : null;
  let body =
    '<div class="tool-scope">' +
    toolScopeCard("source", "toolScopeConn", { noNamespace: true }) +
    "</div>";
  body +=
    '<div class="tool-panel"><div class="tool-panel-head"><span>' +
    esc(t("monMetrics")) +
    (data
      ? '<span class="hint"> · ' +
        esc((data.connection && data.connection.name ? data.connection.name + " · " : "") + (data.serverVersion || data.dialect || "")) +
        "</span>"
      : "") +
    '</span><span class="tool-panel-actions"><label class="check"><input type="checkbox" data-change="monitor-auto"' +
    (m.auto ? " checked" : "") +
    ">" +
    esc(t("monAuto")) +
    '</label><button class="btn small" data-act="monitor-refresh"' +
    (conn ? "" : " disabled") +
    ">" +
    icon("refresh") +
    esc(t("monRefresh")) +
    "</button></span></div>";
  if (m.error) {
    body += toolErrorBox(m.error);
  } else if (!conn) {
    body += '<div class="hint tool-empty-line">' + esc(t("monEmpty")) + "</div>";
  } else if (!data) {
    body += '<div class="hint tool-empty-line">' + esc(t("monBusy")) + "</div>";
  } else {
    if (m.updatedAt) {
      body += '<div class="hint tool-hint">' + esc(t("monUpdated", { time: formatTime(m.updatedAt) })) + "</div>";
    }
    const metrics = data.metrics || [];
    if (!metrics.length) {
      body += '<div class="hint tool-empty-line">' + esc(t("monEmpty")) + "</div>";
    } else {
      body +=
        '<div class="metric-grid">' +
        metrics
          .map(
            (metric) =>
              '<div class="metric-card"><div class="metric-label">' +
              esc(metricLabel(metric)) +
              '</div><div class="metric-value" title="' +
              esc(String(metric.value === null || metric.value === undefined ? "" : metric.value)) +
              '">' +
              esc(formatMetric(metric)) +
              "</div></div>",
          )
          .join("") +
        "</div>";
    }
  }
  body += "</div>";
  return renderToolShell(body);
}

// ---------------------------------------------------------------------------
// tool: find in database / schema
// ---------------------------------------------------------------------------
function renderSearchResults() {
  const s = tools.search;
  if (s.error) return toolErrorBox(s.error);
  if (!s.searched || !s.data) return "";
  const results = s.data.results || [];
  if (!results.length) {
    return '<div class="tool-panel"><div class="hint tool-empty-line">' + esc(t("searchNoResults")) + "</div></div>";
  }
  const rows = results
    .map((item) => {
      const kindKey = item.objectType === "column" ? "searchKindColumn" : item.objectType === "view" ? "searchKindView" : "searchKindTable";
      return (
        '<tr><td><span class="badge badge-' +
        (item.objectType === "column" ? "pk" : "view") +
        '">' +
        esc(t(kindKey)) +
        '</span></td><td><span class="mono">' +
        esc(item.name) +
        '</span></td><td class="mono">' +
        esc(item.objectType === "column" ? item.table || "" : "—") +
        '</td><td class="mono">' +
        esc(item.objectType === "column" ? item.dataType || "" : "—") +
        "</td></tr>"
      );
    })
    .join("");
  return (
    '<div class="tool-panel"><div class="tool-panel-head"><span>' +
    esc(t("searchSummary", { keyword: s.data.keyword || s.keyword, total: s.data.total === undefined ? results.length : s.data.total })) +
    '</span></div><div class="table-wrap tool-table-wrap"><table class="data-table"><thead><tr><th>' +
    esc(t("searchColKind")) +
    "</th><th>" +
    esc(t("searchColName")) +
    "</th><th>" +
    esc(t("searchColTable")) +
    "</th><th>" +
    esc(t("searchColType")) +
    "</th></tr></thead><tbody>" +
    rows +
    "</tbody></table></div></div>"
  );
}

function renderSearch() {
  const s = tools.search;
  const conn = selectedConn(state.source.connectionId);
  let body =
    '<div class="tool-scope">' +
    toolScopeCard("source", "toolSourceLabel") +
    '<div class="tool-scope-item"><div class="tool-scope-label">' +
    esc(t("searchRun")) +
    '</div><div class="tool-scope-controls"><input type="text" class="input-search" value="' +
    esc(s.keyword) +
    '" placeholder="' +
    esc(t("searchKeywordPlaceholder")) +
    '" data-input="search-keyword"><button class="btn primary" data-act="search-run"' +
    (conn ? "" : " disabled") +
    ">" +
    toolIcon("search") +
    esc(t("searchRun")) +
    '</button></div><div class="tool-options-inline"><label class="check"><input type="checkbox" data-change="search-scope" data-scope="table"' +
    (s.scopes.table ? " checked" : "") +
    ">" +
    esc(t("searchScopeTables")) +
    '</label><label class="check"><input type="checkbox" data-change="search-scope" data-scope="view"' +
    (s.scopes.view ? " checked" : "") +
    ">" +
    esc(t("searchScopeViews")) +
    '</label><label class="check"><input type="checkbox" data-change="search-scope" data-scope="column"' +
    (s.scopes.column ? " checked" : "") +
    ">" +
    esc(t("searchScopeColumns")) +
    "</label></div></div></div>";
  body += renderSearchResults();
  return renderToolShell(body);
}

async function runSearch() {
  const s = tools.search;
  const keyword = (s.keyword || "").trim();
  if (!keyword) {
    toast(t("searchEmptyKeyword"), "error");
    return;
  }
  const scopes = ["table", "view", "column"].filter((key) => s.scopes[key]);
  if (!scopes.length) {
    toast(t("searchNoScopes"), "error");
    return;
  }
  if (!state.source.connectionId) {
    toast(t("toolNeedConn"), "error");
    return;
  }
  s.error = "";
  s.data = null;
  s.searched = false;
  state.busy = { kind: "load", title: t("searchBusy"), detail: t("progressWait") };
  render();
  try {
    s.data = await rpc("search/objects", { scope: scopePayload("source"), keyword, scopes });
    s.searched = true;
  } catch (err) {
    s.error = errorText(err);
  }
  state.busy = null;
  render();
}

// ---------------------------------------------------------------------------
// tool: history log
// ---------------------------------------------------------------------------
function historyKindLabel(kind) {
  switch (kind) {
    case "transfer":
      return t("histKindTransfer");
    case "generate":
      return t("histKindGenerate");
    case "mask":
      return t("histKindMask");
    default:
      return t("histKindSql");
  }
}

function renderHistory() {
  const filter = (tools.historyFilter || "").trim().toLowerCase();
  const items = tools.historyLog;
  let body = "";
  const matches = items.map((item) => {
    const haystack = [item.sql, item.detail, connectionName(item.connectionId), historyKindLabel(item.kind)].join(" ").toLowerCase();
    return { item, show: !filter || haystack.includes(filter) };
  });
  const visible = matches.filter((entry) => entry.show).length;
  const rows = matches
    .map(({ item, show }) => {
      return (
        '<tr data-hist-row' +
        (show ? "" : ' style="display:none"') +
        '><td class="nowrap">' +
        esc(formatTime(item.time)) +
        '</td><td><span class="badge badge-soft">' +
        esc(historyKindLabel(item.kind)) +
        '</span></td><td class="nowrap">' +
        esc(connectionName(item.connectionId)) +
        '</td><td><code class="mono hist-sql">' +
        esc(item.sql) +
        (item.detail ? '<span class="hist-detail"> — ' + esc(item.detail) + "</span>" : "") +
        '</code></td><td><span class="badge ' +
        (item.ok ? "badge-ok" : "badge-err") +
        '">' +
        esc(item.ok ? t("histOk") : t("histError")) +
        '</span></td><td class="num-col nowrap">' +
        esc((item.elapsedMs || 0) + " ms") +
        "</td></tr>"
      );
    })
    .join("");
  body +=
    '<div class="tool-panel"><div class="tool-panel-head"><span>' +
    esc(t("toolHistoryTitle")) +
    '</span><span class="tool-panel-actions"><input type="text" class="input-filter" value="' +
    esc(tools.historyFilter) +
    '" placeholder="' +
    esc(t("histFilter")) +
    '" data-input="history-filter"><button class="btn small" data-act="history-clear"' +
    (items.length ? "" : " disabled") +
    ">" +
    icon("trash") +
    esc(t("histClear")) +
    "</button></span></div>";
  if (!items.length) {
    body += '<div class="hint tool-empty-line">' + esc(t("histEmpty")) + "</div>";
  } else {
    body +=
      '<div class="table-wrap tool-table-wrap"><table class="data-table"><thead><tr><th>' +
      esc(t("histColTime")) +
      "</th><th>" +
      esc(t("histColKind")) +
      "</th><th>" +
      esc(t("histColConnection")) +
      "</th><th>" +
      esc(t("histColDetail")) +
      "</th><th>" +
      esc(t("histColStatus")) +
      "</th><th>" +
      esc(t("histColElapsed")) +
      "</th></tr></thead><tbody>" +
      rows +
      "</tbody></table></div>" +
      '<div class="hint tool-empty-line" id="hist-filter-empty"' +
      (visible ? ' style="display:none"' : "") +
      ">" +
      esc(t("histEmpty")) +
      "</div>";
  }
  body += "</div>";
  return renderToolShell(body);
}

function applyHistoryFilterDom() {
  const filter = (tools.historyFilter || "").trim().toLowerCase();
  let visible = 0;
  document.querySelectorAll("[data-hist-row]").forEach((el) => {
    const text = el.textContent.toLowerCase();
    const show = !filter || text.includes(filter);
    el.style.display = show ? "" : "none";
    if (show) visible += 1;
  });
  const empty = document.getElementById("hist-filter-empty");
  if (empty) empty.style.display = visible ? "none" : "";
}

// ---------------------------------------------------------------------------
// view renderer + event delegation
// ---------------------------------------------------------------------------
function renderToolView() {
  switch (state.tool) {
    case "console":
      return renderConsole();
    case "transfer":
      return renderTransfer();
    case "generate":
      return renderGenerate();
    case "mask":
      return renderMask();
    case "dictionary":
      return renderDictionary();
    case "monitor":
      return renderMonitor();
    case "search":
      return renderSearch();
    case "history":
      return renderHistory();
    default:
      return renderHome();
  }
}

async function handleToolAct(act, el, event) {
  switch (act) {
    case "open-tool":
      await openTool(el.dataset.tool);
      return true;
    case "console-run":
      await runConsole();
      return true;
    case "console-clear":
      tools.console.sql = "";
      tools.console.result = null;
      tools.console.error = "";
      render();
      return true;
    case "console-use-history": {
      const id = Number(el.dataset.id);
      const item = tools.historyLog.find((entry) => entry.id === id);
      if (item) {
        tools.console.sql = item.sql;
        render();
        const editor = document.getElementById("tool-sql-editor");
        if (editor) editor.focus();
      }
      return true;
    }
    case "transfer-select-all": {
      const on = el.dataset.on === "1";
      const tf = tools.transfer;
      (state.source.tables || []).forEach((tb) => {
        if (tb.kind === "table") tf.selected[tb.name] = on;
      });
      dropTransferPlan();
      tf.result = null;
      render();
      return true;
    }
    case "transfer-compare":
    case "transfer-recompare":
      await runTransferCompare();
      return true;
    case "transfer-execute":
      await runTransferExecute();
      return true;
    case "generate-select-all": {
      const on = el.dataset.on === "1";
      const g = tools.generate;
      (state.source.tables || []).forEach((tb) => {
        if (tb.kind === "table") g.selected[tb.name] = on;
      });
      g.result = null;
      render();
      return true;
    }
    case "generate-run":
      await runGenerate();
      return true;
    case "mask-run":
      await runMask();
      return true;
    case "dictionary-refresh":
      await loadDictionary(true);
      return true;
    case "dictionary-copy":
      await copyDictionary();
      return true;
    case "monitor-refresh":
      await loadMonitor(false);
      return true;
    case "search-run":
      await runSearch();
      return true;
    case "history-clear":
      tools.historyLog = [];
      render();
      return true;
    default:
      return false;
  }
}

async function handleToolChange(el, event) {
  const kind = el.dataset.change;
  switch (kind) {
    case "tool-conn":
      await onToolConnChange(el.dataset.side, el.value);
      return true;
    case "tool-ns":
      await onToolNsChange(el.dataset.side, el.value);
      return true;
    case "transfer-mode": {
      const tf = tools.transfer;
      tf.mode = el.value === "replace" ? "replace" : "append";
      dropTransferPlan();
      tf.result = null;
      tf.error = "";
      render();
      return true;
    }
    case "transfer-table": {
      const tf = tools.transfer;
      tf.selected[el.dataset.name] = !!el.checked;
      dropTransferPlan();
      tf.result = null;
      tf.error = "";
      render();
      return true;
    }
    case "generate-table": {
      const g = tools.generate;
      g.selected[el.dataset.name] = !!el.checked;
      g.result = null;
      render();
      return true;
    }
    case "generate-rows": {
      const g = tools.generate;
      g.rowsByTable[el.dataset.name] = clampRows(el.value);
      el.value = g.rowsByTable[el.dataset.name];
      return true;
    }
    case "gen-rows-all": {
      const g = tools.generate;
      g.rowsAll = clampRows(el.value);
      (state.source.tables || []).forEach((tb) => {
        if (tb.kind === "table") g.rowsByTable[tb.name] = g.rowsAll;
      });
      el.value = g.rowsAll;
      render();
      return true;
    }
    case "mask-table": {
      const m = tools.mask;
      m.selectedTable = el.value;
      await loadMaskMeta();
      return true;
    }
    case "mask-rule": {
      const m = tools.mask;
      const column = el.dataset.column;
      const previous = m.rules[column] || { rule: "", value: "" };
      m.rules[column] = { rule: el.value, value: previous.value || "" };
      m.result = null;
      render();
      return true;
    }
    case "monitor-auto": {
      tools.monitor.auto = !!el.checked;
      if (tools.monitor.auto) startMonitorTimer();
      else stopMonitorTimer();
      render();
      return true;
    }
    case "search-scope": {
      const s = tools.search;
      s.scopes[el.dataset.scope] = !!el.checked;
      return true;
    }
    default:
      return false;
  }
}

function handleToolInput(el) {
  const kind = el.dataset.input;
  if (kind === "console-sql") {
    tools.console.sql = el.value;
    return true;
  }
  if (kind === "gen-prefix") {
    tools.generate.prefix = el.value;
    return true;
  }
  if (kind === "mask-value") {
    const m = tools.mask;
    const column = el.dataset.column;
    const current = m.rules[column] || { rule: "", value: "" };
    current.value = el.value;
    m.rules[column] = current;
    return true;
  }
  if (kind === "search-keyword") {
    tools.search.keyword = el.value;
    return true;
  }
  if (kind === "dictionary-filter") {
    tools.dictionary.filter = el.value;
    applyDictFilterDom();
    return true;
  }
  if (kind === "history-filter") {
    tools.historyFilter = el.value;
    applyHistoryFilterDom();
    return true;
  }
  return false;
}

function onToolProgress(params) {
  if (!params || params.kind !== "transfer-execute") return false;
  const b = state.busy;
  if (!b || b.kind !== "execute") return true;
  b.done = params.done !== undefined ? params.done : b.done;
  b.total = params.total !== undefined ? params.total : b.total;
  if (params.table) b.table = params.table;
  patchBusy();
  return true;
}

document.addEventListener("keydown", (event) => {
  const el = event.target;
  if (!el || !el.dataset) return;
  if (el.dataset.input === "console-sql" && event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    if (!state.busy && state.view === "tool" && state.tool === "console") runConsole();
  } else if (el.dataset.input === "search-keyword" && event.key === "Enter") {
    event.preventDefault();
    if (!state.busy && state.view === "tool" && state.tool === "search") runSearch();
  }
});
