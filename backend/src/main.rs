//! DBX Data Sync sidecar.
//!
//! The sidecar owns connections created through the plugin's connection
//! providers, inspects table metadata, compares table data and executes the
//! synchronization script inside a transaction.

mod dialect;
mod diff;
mod driver;
mod sqlgen;
mod value;

use std::cell::Cell as StdCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use dbx_plugin_sdk::{PluginEmitter, PluginError, PluginHandler, PluginMetadata, PluginServer, RequestContext};
use serde_json::json;
use serde_json::Value as Json;

use crate::dialect::Dialect;
use crate::diff::{compare, Action, ColumnPairInfo, CompareData, DiffResult};
use crate::driver::{ColumnMeta, ConnSpec, Session, TableMeta};
use crate::value::CompareRules;

const PLUGIN_ID: &str = "com.dbxsync.datasync";
const MAX_DIFFS: usize = 8;
const DEFAULT_MAX_ROWS: usize = 100_000;
const HARD_MAX_ROWS: usize = 1_000_000;
const MAX_REPORTED_ERRORS: usize = 100;

#[derive(Default)]
struct DiffStore {
    map: HashMap<String, Arc<Mutex<DiffResult>>>,
    order: VecDeque<String>,
}

impl DiffStore {
    fn insert(&mut self, id: String, diff: DiffResult) {
        while self.order.len() >= MAX_DIFFS {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
        self.order.push_back(id.clone());
        self.map.insert(id, Arc::new(Mutex::new(diff)));
    }

    fn get(&self, id: &str) -> Option<Arc<Mutex<DiffResult>>> {
        self.map.get(id).cloned()
    }

    fn remove(&mut self, id: &str) {
        self.map.remove(id);
        self.order.retain(|item| item != id);
    }
}

#[derive(Default)]
struct Plugin {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    diffs: Mutex<DiffStore>,
    seq: AtomicU64,
}

fn bad_request(message: impl Into<String>) -> PluginError {
    PluginError::new(-32602, message)
}

fn failed(message: impl Into<String>) -> PluginError {
    PluginError::new(-32000, message)
}

fn required_str(params: &Json, key: &str) -> Result<String, PluginError> {
    params
        .get(key)
        .and_then(Json::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| bad_request(format!("'{key}' is required")))
}

struct TableRef {
    connection_id: String,
    namespace: String,
    table: String,
    filter: Option<String>,
}

fn parse_table_ref(value: Option<&Json>, label: &str) -> Result<TableRef, PluginError> {
    let object = value
        .and_then(Json::as_object)
        .ok_or_else(|| bad_request(format!("Missing '{label}' table reference")))?;
    let get = |key: &str| {
        object
            .get(key)
            .and_then(Json::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let connection_id = get("connectionId");
    if connection_id.is_empty() {
        return Err(bad_request(format!("{label}.connectionId is required")));
    }
    let table = get("table");
    if table.is_empty() {
        return Err(bad_request(format!("{label}.table is required")));
    }
    let filter = object
        .get("filter")
        .and_then(Json::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    Ok(TableRef { connection_id, namespace: get("namespace"), table, filter })
}

fn parse_pairs(value: Option<&Json>) -> Result<Option<Vec<(String, String)>>, PluginError> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let array = value
        .as_array()
        .ok_or_else(|| bad_request("Column pairs must be an array"))?;
    let mut pairs = Vec::with_capacity(array.len());
    for item in array {
        let source = item.get("source").and_then(Json::as_str).unwrap_or("").trim().to_string();
        let target = item.get("target").and_then(Json::as_str).unwrap_or("").trim().to_string();
        if source.is_empty() || target.is_empty() {
            return Err(bad_request("Each column pair needs both 'source' and 'target'"));
        }
        pairs.push((source, target));
    }
    Ok(Some(pairs))
}

fn parse_rules(options: Option<&Json>) -> CompareRules {
    let flag = |key: &str| {
        options
            .and_then(|value| value.get(key))
            .and_then(Json::as_bool)
            .unwrap_or(false)
    };
    CompareRules {
        trim_spaces: flag("trimSpaces"),
        ignore_case: flag("ignoreCase"),
        null_equals_empty: flag("nullEqualsEmpty"),
    }
}

/// Pair columns with the same name; exact matches win, then a unique case-insensitive match.
fn auto_map_pairs(source: &TableMeta, target: &TableMeta) -> Vec<(String, String)> {
    let mut used: HashSet<String> = HashSet::new();
    let mut pairs = Vec::new();
    for source_column in &source.columns {
        if let Some(target_column) = target
            .columns
            .iter()
            .find(|column| column.name == source_column.name && !used.contains(&column.name))
        {
            used.insert(target_column.name.clone());
            pairs.push((source_column.name.clone(), target_column.name.clone()));
        }
    }
    for source_column in &source.columns {
        if pairs.iter().any(|(source_name, _)| source_name == &source_column.name) {
            continue;
        }
        let matches: Vec<&ColumnMeta> = target
            .columns
            .iter()
            .filter(|column| {
                !used.contains(&column.name) && column.name.eq_ignore_ascii_case(&source_column.name)
            })
            .collect();
        if matches.len() == 1 {
            used.insert(matches[0].name.clone());
            pairs.push((source_column.name.clone(), matches[0].name.clone()));
        }
    }
    pairs.retain(|(source_name, target_name)| {
        source.columns.iter().any(|column| &column.name == source_name)
            && target.columns.iter().any(|column| &column.name == target_name)
    });
    pairs
}

fn parse_spec(params: &Json) -> Result<ConnSpec, String> {
    let connection = params
        .get("connection")
        .ok_or_else(|| "Missing connection payload".to_string())?;
    let provider = params.get("provider").cloned().unwrap_or(Json::Null);
    let runtime = params.get("runtime").cloned().unwrap_or(Json::Null);
    let provider_id = provider.get("id").and_then(Json::as_str).unwrap_or("").to_ascii_lowercase();
    let provider_type = provider
        .get("databaseType")
        .and_then(Json::as_str)
        .or_else(|| connection.get("plugin_connection_type").and_then(Json::as_str))
        .unwrap_or("")
        .to_string();
    let dialect = Dialect::parse(&provider_type).or_else(|| {
        if provider_id.contains("mysql") {
            Some(Dialect::MySql)
        } else if provider_id.contains("postgres") {
            Some(Dialect::Postgres)
        } else if provider_id.contains("sqlite") {
            Some(Dialect::Sqlite)
        } else {
            None
        }
    });
    let dialect = dialect.ok_or_else(|| format!("Unsupported connection provider: {provider_type}"))?;
    let conn_str = |key: &str| -> Option<String> {
        connection
            .get(key)
            .and_then(Json::as_str)
            .map(str::to_string)
            .filter(|value| !value.is_empty())
    };
    let secret_str = |key: &str| -> Option<String> {
        conn_str(key).or_else(|| {
            connection
                .get("connection_secrets")
                .and_then(|secrets| secrets.get(key))
                .and_then(Json::as_str)
                .map(str::to_string)
        })
    };
    let runtime_host = runtime
        .get("host")
        .and_then(Json::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let runtime_port = runtime
        .get("port")
        .and_then(Json::as_u64)
        .filter(|port| *port > 0)
        .map(|port| port as u16);
    let host = match dialect {
        Dialect::Sqlite => String::new(),
        _ => runtime_host
            .or_else(|| conn_str("host"))
            .unwrap_or_else(|| "127.0.0.1".to_string()),
    };
    let port = match dialect {
        Dialect::Sqlite => 0,
        _ => runtime_port
            .or_else(|| connection.get("port").and_then(Json::as_u64).map(|port| port as u16))
            .filter(|port| *port > 0)
            .unwrap_or_else(|| dialect.default_port()),
    };
    let database = match dialect {
        Dialect::Sqlite => conn_str("database")
            .or_else(|| conn_str("file"))
            .or_else(|| conn_str("path"))
            .unwrap_or_default(),
        Dialect::Postgres => conn_str("database").unwrap_or_else(|| "postgres".to_string()),
        Dialect::MySql => conn_str("database").unwrap_or_default(),
    };
    let external = connection.get("external_config");
    let ssl_mode = external
        .and_then(|value| value.get("ssl_mode").or_else(|| value.get("sslmode")))
        .and_then(Json::as_str)
        .unwrap_or("prefer")
        .to_ascii_lowercase();
    Ok(ConnSpec {
        id: conn_str("id").ok_or_else(|| "Missing connection id".to_string())?,
        name: conn_str("name").unwrap_or_else(|| "Connection".to_string()),
        dialect,
        host,
        port,
        username: conn_str("username").unwrap_or_default(),
        password: secret_str("password").unwrap_or_default(),
        database,
        ssl_mode,
    })
}

impl Plugin {
    fn require_session(&self, connection_id: &str) -> Result<Arc<Session>, PluginError> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| failed("Connection registry is poisoned"))?;
        sessions.get(connection_id).cloned().ok_or_else(|| {
            failed(format!(
                "Connection is not open: {connection_id}. Open the connection in DBX before syncing."
            ))
        })
    }

    fn require_diff(&self, diff_id: &str) -> Result<Arc<Mutex<DiffResult>>, PluginError> {
        let store = self.diffs.lock().map_err(|_| failed("Diff store is poisoned"))?;
        store
            .get(diff_id)
            .ok_or_else(|| failed("The comparison result has expired. Run the comparison again."))
    }

    fn handle_test(&self, params: &Json) -> Result<Json, PluginError> {
        let spec = parse_spec(params).map_err(bad_request)?;
        match Session::connect(&spec) {
            Ok(session) => {
                let info = session.server_info().unwrap_or_default();
                let message = if info.is_empty() {
                    "Connection successful".to_string()
                } else {
                    format!("Connection successful: {info}")
                };
                Ok(json!({ "success": true, "message": message }))
            }
            Err(error) => Ok(json!({ "success": false, "message": error })),
        }
    }

    fn handle_connect(&self, params: &Json) -> Result<Json, PluginError> {
        let spec = parse_spec(params).map_err(bad_request)?;
        let session = Session::connect(&spec).map_err(failed)?;
        let id = session.id.clone();
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| failed("Connection registry is poisoned"))?;
        sessions.insert(id, Arc::new(session));
        Ok(json!({ "success": true }))
    }

    fn handle_disconnect(&self, params: &Json) -> Result<Json, PluginError> {
        let connection_id = params
            .get("connection")
            .and_then(|connection| connection.get("id"))
            .and_then(Json::as_str)
            .ok_or_else(|| bad_request("Missing connection id"))?;
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| failed("Connection registry is poisoned"))?;
        sessions.remove(connection_id);
        Ok(json!({ "success": true }))
    }

    fn handle_connections(&self) -> Result<Json, PluginError> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| failed("Connection registry is poisoned"))?;
        let mut list: Vec<Json> = sessions.values().map(|session| session.to_json()).collect();
        list.sort_by(|a, b| {
            let key = |value: &Json| {
                (
                    value.get("dialect").and_then(Json::as_str).unwrap_or("").to_string(),
                    value.get("name").and_then(Json::as_str).unwrap_or("").to_lowercase(),
                )
            };
            key(a).cmp(&key(b))
        });
        Ok(json!({ "connections": list }))
    }

    fn handle_namespaces(&self, params: &Json) -> Result<Json, PluginError> {
        let connection_id = required_str(params, "connectionId")?;
        let session = self.require_session(&connection_id)?;
        let namespaces = session.list_namespaces().map_err(failed)?;
        Ok(json!({
            "kind": namespaces.kind,
            "items": namespaces.items,
            "default": namespaces.default,
        }))
    }

    fn handle_tables(&self, params: &Json) -> Result<Json, PluginError> {
        let connection_id = required_str(params, "connectionId")?;
        let namespace = params.get("namespace").and_then(Json::as_str).unwrap_or("");
        let session = self.require_session(&connection_id)?;
        let tables = session.list_tables(namespace).map_err(failed)?;
        let items: Vec<Json> = tables
            .into_iter()
            .map(|table| json!({ "name": table.name, "kind": table.kind }))
            .collect();
        Ok(json!({ "tables": items }))
    }

    fn handle_table_meta(&self, params: &Json) -> Result<Json, PluginError> {
        let connection_id = required_str(params, "connectionId")?;
        let table = required_str(params, "table")?;
        let namespace = params.get("namespace").and_then(Json::as_str).unwrap_or("");
        let session = self.require_session(&connection_id)?;
        let meta = session.table_meta(namespace, &table).map_err(failed)?;
        Ok(meta.to_json())
    }

    fn handle_compare(&self, params: &Json) -> Result<Json, PluginError> {
        let started = Instant::now();
        let source_ref = parse_table_ref(params.get("source"), "source")?;
        let target_ref = parse_table_ref(params.get("target"), "target")?;
        let rules = parse_rules(params.get("options"));
        let max_rows = params
            .get("options")
            .and_then(|options| options.get("maxRows"))
            .and_then(Json::as_u64)
            .unwrap_or(DEFAULT_MAX_ROWS as u64)
            .clamp(1, HARD_MAX_ROWS as u64) as usize;

        let source_session = self.require_session(&source_ref.connection_id)?;
        let target_session = self.require_session(&target_ref.connection_id)?;
        let source_ns = source_session
            .effective_namespace(&source_ref.namespace)
            .map_err(failed)?;
        let target_ns = target_session
            .effective_namespace(&target_ref.namespace)
            .map_err(failed)?;
        let source_meta = source_session
            .table_meta(&source_ns, &source_ref.table)
            .map_err(failed)?;
        let target_meta = target_session
            .table_meta(&target_ns, &target_ref.table)
            .map_err(failed)?;

        // --- column mapping ---
        let requested_pairs = parse_pairs(params.get("pairs"))?;
        let pairs: Vec<(String, String)> = match requested_pairs {
            Some(list) if !list.is_empty() => {
                let mut seen_source = HashSet::new();
                let mut seen_target = HashSet::new();
                for (source_name, target_name) in &list {
                    if !source_meta.columns.iter().any(|column| &column.name == source_name) {
                        return Err(bad_request(format!("Source column not found: {source_name}")));
                    }
                    if !target_meta.columns.iter().any(|column| &column.name == target_name) {
                        return Err(bad_request(format!("Target column not found: {target_name}")));
                    }
                    if !seen_source.insert(source_name.clone()) {
                        return Err(bad_request(format!(
                            "Source column is mapped more than once: {source_name}"
                        )));
                    }
                    if !seen_target.insert(target_name.clone()) {
                        return Err(bad_request(format!(
                            "Target column is mapped more than once: {target_name}"
                        )));
                    }
                }
                list
            }
            _ => auto_map_pairs(&source_meta, &target_meta),
        };
        if pairs.is_empty() {
            return Err(bad_request(
                "No columns could be mapped between the source and target tables",
            ));
        }

        // --- match key ---
        let requested_keys = parse_pairs(params.get("keyPairs"))?;
        let key_indexes: Vec<usize> = match requested_keys {
            Some(list) if !list.is_empty() => {
                let mut indexes: Vec<usize> = Vec::new();
                for (source_name, target_name) in &list {
                    let index = pairs
                        .iter()
                        .position(|(source, target)| source == source_name && target == target_name)
                        .ok_or_else(|| {
                            bad_request(format!(
                                "Key column pair {source_name} → {target_name} must also be part of the column mapping"
                            ))
                        })?;
                    if indexes.contains(&index) {
                        return Err(bad_request(format!(
                            "Key column is used more than once: {source_name}"
                        )));
                    }
                    indexes.push(index);
                }
                indexes
            }
            _ => {
                if source_meta.primary_key.is_empty() {
                    return Err(bad_request(
                        "The source table has no primary key. Choose the match key columns manually.",
                    ));
                }
                let mut indexes = Vec::new();
                for primary in &source_meta.primary_key {
                    let index = pairs
                        .iter()
                        .position(|(source, _)| source == primary)
                        .ok_or_else(|| {
                            bad_request(format!(
                                "Primary key column '{primary}' is not mapped to a target column"
                            ))
                        })?;
                    indexes.push(index);
                }
                indexes
            }
        };
        if key_indexes.is_empty() {
            return Err(bad_request("At least one match key column is required"));
        }

        // --- diagnostics ---
        let mut warnings: Vec<String> = Vec::new();
        let key_target_names: HashSet<&str> = key_indexes
            .iter()
            .map(|index| pairs[*index].1.as_str())
            .collect();
        let target_pk: HashSet<&str> = target_meta.primary_key.iter().map(String::as_str).collect();
        if key_target_names != target_pk {
            warnings.push(
                "The match key is not the target table's primary key. Make sure it is unique in both tables."
                    .to_string(),
            );
        }
        let unmapped: Vec<&str> = source_meta
            .columns
            .iter()
            .filter(|column| !pairs.iter().any(|(source, _)| source == &column.name))
            .map(|column| column.name.as_str())
            .collect();
        if !unmapped.is_empty() {
            let preview = unmapped.iter().take(8).cloned().collect::<Vec<_>>().join(", ");
            let suffix = if unmapped.len() > 8 { ", …" } else { "" };
            warnings.push(format!(
                "{} source column(s) are not mapped and will be ignored: {preview}{suffix}",
                unmapped.len()
            ));
        }

        // --- fetch ---
        let source_columns: Vec<ColumnMeta> = pairs
            .iter()
            .map(|(source, _)| {
                source_meta
                    .columns
                    .iter()
                    .find(|column| &column.name == source)
                    .cloned()
                    .expect("validated column")
            })
            .collect();
        let target_columns: Vec<ColumnMeta> = pairs
            .iter()
            .map(|(_, target)| {
                target_meta
                    .columns
                    .iter()
                    .find(|column| &column.name == target)
                    .cloned()
                    .expect("validated column")
            })
            .collect();

        let source_rows = source_session
            .fetch_rows(
                &source_ns,
                &source_ref.table,
                &source_columns,
                source_ref.filter.as_deref(),
                max_rows.saturating_add(1),
            )
            .map_err(failed)?;
        if source_rows.len() > max_rows {
            return Err(failed(format!(
                "The source table returned more than {max_rows} rows. Add a filter or raise the row limit."
            )));
        }
        let target_rows = target_session
            .fetch_rows(
                &target_ns,
                &target_ref.table,
                &target_columns,
                target_ref.filter.as_deref(),
                max_rows.saturating_add(1),
            )
            .map_err(failed)?;
        if target_rows.len() > max_rows {
            return Err(failed(format!(
                "The target table returned more than {max_rows} rows. Add a filter or raise the row limit."
            )));
        }

        let pair_infos: Vec<ColumnPairInfo> = pairs
            .iter()
            .enumerate()
            .map(|(index, (source, target))| ColumnPairInfo {
                source: source.clone(),
                target: target.clone(),
                source_type: source_columns[index].data_type.clone(),
                target_type: target_columns[index].data_type.clone(),
            })
            .collect();

        let source_row_count = source_rows.len();
        let target_row_count = target_rows.len();
        let output = compare(CompareData {
            pairs: pair_infos.clone(),
            keys: key_indexes.clone(),
            rules,
            source_rows,
            target_rows,
        })
        .map_err(bad_request)?;

        let diff_id = format!("diff-{}", self.seq.fetch_add(1, Ordering::Relaxed) + 1);
        let result = DiffResult {
            id: diff_id.clone(),
            target_connection_id: target_ref.connection_id.clone(),
            target_dialect: target_session.dialect,
            source_namespace: Some(source_ns),
            source_table: source_ref.table.clone(),
            target_namespace: Some(target_ns),
            target_table: target_ref.table.clone(),
            pairs: pair_infos,
            keys: key_indexes,
            rows: output.rows,
            counts: output.counts,
            source_rows: source_row_count,
            target_rows: target_row_count,
            elapsed_ms: started.elapsed().as_millis() as u64,
            warnings,
        };
        let summary = result.summary_json();
        let mut store = self.diffs.lock().map_err(|_| failed("Diff store is poisoned"))?;
        store.insert(diff_id, result);
        Ok(summary)
    }

    fn handle_page(&self, params: &Json) -> Result<Json, PluginError> {
        let diff_id = required_str(params, "diffId")?;
        let diff = self.require_diff(&diff_id)?;
        let guard = diff.lock().map_err(|_| failed("Diff result lock is poisoned"))?;
        let filter = params.get("filter").and_then(Json::as_str).unwrap_or("all");
        let offset = params.get("offset").and_then(Json::as_u64).unwrap_or(0) as usize;
        let limit = params
            .get("limit")
            .and_then(Json::as_u64)
            .unwrap_or(100)
            .clamp(1, 500) as usize;
        let (rows, total) = guard.page(filter, offset, limit);
        Ok(json!({
            "diffId": guard.id,
            "total": total,
            "offset": offset,
            "limit": limit,
            "rows": rows,
            "counts": guard.counts.to_json(),
            "selectedCount": guard.selected_changes(),
            "selectedByAction": guard.selected_by_action(),
        }))
    }

    fn handle_select(&self, params: &Json) -> Result<Json, PluginError> {
        let diff_id = required_str(params, "diffId")?;
        let diff = self.require_diff(&diff_id)?;
        let mut guard = diff.lock().map_err(|_| failed("Diff result lock is poisoned"))?;
        let value = params.get("value").and_then(Json::as_bool).unwrap_or(true);
        let ids: Option<HashSet<usize>> = params.get("ids").and_then(Json::as_array).map(|array| {
            array
                .iter()
                .filter_map(|item| item.as_u64().map(|id| id as usize))
                .collect()
        });
        let actions: Option<Vec<Action>> = params.get("actions").and_then(Json::as_array).map(|array| {
            array
                .iter()
                .filter_map(|item| item.as_str().and_then(Action::parse))
                .collect()
        });
        match (ids, actions) {
            (Some(ids), _) => {
                for row in guard.rows.iter_mut() {
                    if ids.contains(&row.id) {
                        row.selected = if value { row.action.is_change() } else { false };
                    }
                }
            }
            (None, Some(actions)) => {
                for row in guard.rows.iter_mut() {
                    if actions.contains(&row.action) {
                        row.selected = if value { row.action.is_change() } else { false };
                    }
                }
            }
            (None, None) => {
                for row in guard.rows.iter_mut() {
                    row.selected = if value { row.action.is_change() } else { false };
                }
            }
        }
        Ok(json!({
            "selectedCount": guard.selected_changes(),
            "selectedByAction": guard.selected_by_action(),
            "counts": guard.counts.to_json(),
        }))
    }

    fn handle_preview_sql(&self, params: &Json) -> Result<Json, PluginError> {
        let diff_id = required_str(params, "diffId")?;
        let diff = self.require_diff(&diff_id)?;
        let guard = diff.lock().map_err(|_| failed("Diff result lock is poisoned"))?;
        let max_statements = params
            .get("maxStatements")
            .and_then(Json::as_u64)
            .unwrap_or(2000)
            .clamp(1, 5000) as usize;
        let total = guard.selected_changes();
        let statements = sqlgen::selected_statements(&guard, Some(max_statements));
        let sqls: Vec<String> = statements.iter().map(|statement| statement.sql.clone()).collect();
        let sql = sqls.join("\n");
        Ok(json!({
            "statements": sqls,
            "sql": sql,
            "totalStatements": total,
            "returned": statements.len(),
            "truncated": total > statements.len(),
            "dialect": guard.target_dialect.as_str(),
            "selectedByAction": guard.selected_by_action(),
            "table": guard
                .target_dialect
                .qualified(guard.target_namespace.as_deref(), &guard.target_table),
        }))
    }

    fn handle_execute(&self, params: &Json, emitter: &PluginEmitter) -> Result<Json, PluginError> {
        let diff_id = required_str(params, "diffId")?;
        let diff = self.require_diff(&diff_id)?;
        let (target_connection_id, statements) = {
            let guard = diff.lock().map_err(|_| failed("Diff result lock is poisoned"))?;
            (guard.target_connection_id.clone(), sqlgen::selected_statements(&guard, None))
        };
        let continue_on_error = params
            .get("continueOnError")
            .and_then(Json::as_bool)
            .unwrap_or(false);
        let total = statements.len();
        if total == 0 {
            return Ok(json!({
                "success": true,
                "total": 0,
                "executed": 0,
                "failed": 0,
                "rolledBack": false,
                "continueOnError": continue_on_error,
                "elapsedMs": 0,
                "errors": [],
            }));
        }
        let session = self.require_session(&target_connection_id)?;
        let started = Instant::now();
        let sqls: Vec<String> = statements.iter().map(|statement| statement.sql.clone()).collect();
        let last_reported = StdCell::new(0usize);
        let event_diff_id = diff_id.clone();
        let progress = |done: usize, total: usize| {
            if done == total || done - last_reported.get() >= 25 {
                last_reported.set(done);
                let _ = emitter.event(
                    "datasync/progress",
                    json!({ "kind": "execute", "diffId": event_diff_id, "done": done, "total": total }),
                );
            }
        };
        let outcome = session
            .execute_statements(&sqls, continue_on_error, &progress)
            .map_err(failed)?;
        let errors: Vec<Json> = outcome
            .errors
            .iter()
            .take(MAX_REPORTED_ERRORS)
            .map(|error| {
                let statement = &statements[error.index];
                let sql_preview: String = statement.sql.chars().take(2000).collect();
                json!({
                    "index": error.index,
                    "rowId": statement.row_id,
                    "action": statement.action.as_str(),
                    "key": statement.key_text,
                    "message": error.message,
                    "sql": sql_preview,
                })
            })
            .collect();
        Ok(json!({
            "success": outcome.failed == 0,
            "total": total,
            "executed": outcome.executed,
            "failed": outcome.failed,
            "rolledBack": outcome.rolled_back,
            "continueOnError": continue_on_error,
            "elapsedMs": started.elapsed().as_millis() as u64,
            "errors": errors,
            "errorsTruncated": outcome.failed > MAX_REPORTED_ERRORS,
        }))
    }

    fn handle_discard(&self, params: &Json) -> Result<Json, PluginError> {
        let diff_id = required_str(params, "diffId")?;
        let mut store = self.diffs.lock().map_err(|_| failed("Diff store is poisoned"))?;
        store.remove(&diff_id);
        Ok(json!({ "discarded": true }))
    }
}

impl PluginHandler for Plugin {
    fn handle(
        &self,
        _context: RequestContext,
        method: &str,
        params: Json,
        emitter: &PluginEmitter,
    ) -> Result<Json, PluginError> {
        match method {
            "connection/test" => self.handle_test(&params),
            "connection/connect" => {
                let result = self.handle_connect(&params);
                if result.is_ok() {
                    let _ = emitter.event("datasync/connections-changed", json!({}));
                }
                result
            }
            "connection/disconnect" => {
                let result = self.handle_disconnect(&params);
                if result.is_ok() {
                    let _ = emitter.event("datasync/connections-changed", json!({}));
                }
                result
            }
            "sync/connections" => self.handle_connections(),
            "sync/namespaces" => self.handle_namespaces(&params),
            "sync/tables" => self.handle_tables(&params),
            "sync/table_meta" => self.handle_table_meta(&params),
            "sync/compare" => self.handle_compare(&params),
            "sync/page" => self.handle_page(&params),
            "sync/select" => self.handle_select(&params),
            "sync/preview_sql" => self.handle_preview_sql(&params),
            "sync/execute" => self.handle_execute(&params, emitter),
            "sync/discard" => self.handle_discard(&params),
            _ => Err(PluginError::method_not_found(method)),
        }
    }
}

fn main() -> std::io::Result<()> {
    let metadata = PluginMetadata::new(PLUGIN_ID, env!("CARGO_PKG_VERSION"))
        .with_capability("connections")
        .with_capability("events");
    PluginServer::new(metadata, Plugin::default()).serve()
}
