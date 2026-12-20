//! DBX Data Sync sidecar.
//!
//! The sidecar owns connections created through the plugin's connection
//! providers, inspects table metadata, compares table data and executes the
//! synchronization script inside a transaction.

mod dialect;
mod diff;
mod driver;
mod sqlgen;
mod structure;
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
use crate::diff::{compare, Action, ColumnPairInfo, CompareData, Counts, DiffResult};
use crate::driver::{ColumnMeta, ConnSpec, Session, TableMeta};
use crate::value::CompareRules;

const PLUGIN_ID: &str = "com.dbxsync.datasync";
const MAX_DIFFS: usize = 64;
const MAX_BATCHES: usize = 8;
const MAX_TABLES_PER_SYNC: usize = 20;
const MAX_STRUCT_ENTRIES: usize = 100;
const MAX_STRUCT_BATCHES: usize = 8;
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

/// Keeps the diff ids that belong to each multi-table comparison batch.
#[derive(Default)]
struct BatchStore {
    map: HashMap<String, Vec<String>>,
    order: VecDeque<String>,
}

impl BatchStore {
    /// Registers a batch and returns diff ids of evicted older batches so their
    /// memory can be released from the diff store as well.
    fn insert(&mut self, id: String, diff_ids: Vec<String>) -> Vec<String> {
        let mut evicted = Vec::new();
        while self.order.len() >= MAX_BATCHES {
            if let Some(oldest) = self.order.pop_front() {
                if let Some(ids) = self.map.remove(&oldest) {
                    evicted.extend(ids);
                }
            }
        }
        self.order.push_back(id.clone());
        self.map.insert(id, diff_ids);
        evicted
    }

    fn get(&self, id: &str) -> Option<Vec<String>> {
        self.map.get(id).cloned()
    }

    fn remove(&mut self, id: &str) -> Option<Vec<String>> {
        self.order.retain(|item| item != id);
        self.map.remove(id)
    }
}

struct StructureEntry {
    index: usize,
    requested_name: String,
    source_table: Option<Json>,
    target_table: Option<Json>,
    source_label: Option<String>,
    target_label: Option<String>,
    target_connection_id: String,
    error: Option<String>,
    selected: bool,
    executed: bool,
    elapsed_ms: u64,
    diff: Option<structure::StructureDiff>,
}

struct StructureBatch {
    entries: Vec<StructureEntry>,
}

/// Keeps structure comparison batches in memory (LRU eviction by batch count).
#[derive(Default)]
struct StructureBatchStore {
    map: HashMap<String, Arc<Mutex<StructureBatch>>>,
    order: VecDeque<String>,
}

impl StructureBatchStore {
    fn insert(&mut self, id: String, batch: Arc<Mutex<StructureBatch>>) {
        while self.order.len() >= MAX_STRUCT_BATCHES {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
        self.order.push_back(id.clone());
        self.map.insert(id, batch);
    }

    fn get(&self, id: &str) -> Option<Arc<Mutex<StructureBatch>>> {
        self.map.get(id).cloned()
    }

    fn remove(&mut self, id: &str) -> Option<Arc<Mutex<StructureBatch>>> {
        self.order.retain(|item| item != id);
        self.map.remove(id)
    }
}

#[derive(Default)]
struct Plugin {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    diffs: Mutex<DiffStore>,
    batches: Mutex<BatchStore>,
    structure_batches: Mutex<StructureBatchStore>,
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

fn parse_scope(value: Option<&Json>, label: &str) -> Result<(String, String), PluginError> {
    let object = value
        .and_then(Json::as_object)
        .ok_or_else(|| bad_request(format!("Missing '{label}' selection")))?;
    let connection_id = object
        .get("connectionId")
        .and_then(Json::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| bad_request(format!("{label}.connectionId is required")))?;
    let namespace = object
        .get("namespace")
        .and_then(Json::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    Ok((connection_id.to_string(), namespace))
}

fn structure_entry_json(entry: &StructureEntry) -> Json {
    let diff = entry.diff.as_ref();
    json!({
        "index": entry.index,
        "name": entry.requested_name.clone(),
        "status": if diff.is_some() { "ok" } else { "error" },
        "error": entry.error.clone(),
        "sourceTable": entry.source_table.clone(),
        "targetTable": entry.target_table.clone(),
        "sourceLabel": entry.source_label.clone(),
        "targetLabel": entry.target_label.clone(),
        "dialect": diff.map(|item| item.dialect.as_str()),
        "selected": entry.selected,
        "executed": entry.executed,
        "elapsedMs": entry.elapsed_ms,
        "counts": diff.map(|item| item.counts.to_json()),
        "hasChanges": diff.map(|item| item.counts.changes() > 0).unwrap_or(false),
        "changes": diff
            .map(|item| item.changes.iter().map(|change| change.to_json()).collect::<Vec<_>>())
            .unwrap_or_default(),
        "statements": diff
            .map(|item| item.statements.iter().map(|statement| statement.to_json()).collect::<Vec<_>>())
            .unwrap_or_default(),
        "sourceStructure": diff.and_then(|item| item.source.as_ref().map(structure::structure_json)),
        "targetStructure": diff.and_then(|item| item.target.as_ref().map(structure::structure_json)),
        "warnings": diff.map(|item| item.warnings.clone()).unwrap_or_default(),
    })
}

struct BatchWork {
    diff_id: String,
    target_connection_id: String,
    source_table: Json,
    target_table: Json,
    statements: Vec<sqlgen::Statement>,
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

    fn batch_diff_ids(&self, batch_id: &str) -> Result<Vec<String>, PluginError> {
        let batches = self.batches.lock().map_err(|_| failed("Batch store is poisoned"))?;
        batches
            .get(batch_id)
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

    fn compare_table(
        &self,
        source_ref: &TableRef,
        target_ref: &TableRef,
        pairs_param: Option<&Json>,
        key_param: Option<&Json>,
        rules: CompareRules,
        max_rows: usize,
    ) -> Result<DiffResult, PluginError> {
        let started = Instant::now();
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
        let requested_pairs = parse_pairs(pairs_param)?;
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
        let requested_keys = parse_pairs(key_param)?;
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
        Ok(DiffResult {
            id: diff_id,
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
        })
    }

    fn handle_compare(&self, params: &Json) -> Result<Json, PluginError> {
        let source_ref = parse_table_ref(params.get("source"), "source")?;
        let target_ref = parse_table_ref(params.get("target"), "target")?;
        let rules = parse_rules(params.get("options"));
        let max_rows = params
            .get("options")
            .and_then(|options| options.get("maxRows"))
            .and_then(Json::as_u64)
            .unwrap_or(DEFAULT_MAX_ROWS as u64)
            .clamp(1, HARD_MAX_ROWS as u64) as usize;
        let result = self.compare_table(
            &source_ref,
            &target_ref,
            params.get("pairs"),
            params.get("keyPairs"),
            rules,
            max_rows,
        )?;
        let summary = result.summary_json();
        let diff_id = result.id.clone();
        let mut store = self.diffs.lock().map_err(|_| failed("Diff store is poisoned"))?;
        store.insert(diff_id, result);
        Ok(summary)
    }

    fn handle_compare_tables(&self, params: &Json, emitter: &PluginEmitter) -> Result<Json, PluginError> {
        let started = Instant::now();
        let tables = params
            .get("tables")
            .and_then(Json::as_array)
            .ok_or_else(|| bad_request("'tables' must be an array of table pairs"))?;
        if tables.is_empty() {
            return Err(bad_request("Select at least one table to compare"));
        }
        if tables.len() > MAX_TABLES_PER_SYNC {
            return Err(bad_request(format!(
                "At most {MAX_TABLES_PER_SYNC} tables can be compared and synchronized at once"
            )));
        }
        let rules = parse_rules(params.get("options"));
        let max_rows = params
            .get("options")
            .and_then(|options| options.get("maxRows"))
            .and_then(Json::as_u64)
            .unwrap_or(DEFAULT_MAX_ROWS as u64)
            .clamp(1, HARD_MAX_ROWS as u64) as usize;

        let batch_seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let batch_id = format!("batch-{batch_seq}");
        let total = tables.len();
        let mut results: Vec<Json> = Vec::with_capacity(total);
        let mut diff_ids: Vec<String> = Vec::new();
        let mut totals = Counts::default();
        let mut selected_total = 0usize;
        let mut compared = 0usize;
        let mut failed_tables = 0usize;

        for (index, item) in tables.iter().enumerate() {
            let source_ref = parse_table_ref(item.get("source"), "source")?;
            let target_ref = parse_table_ref(item.get("target"), "target")?;
            let fallback_source =
                json!({ "namespace": source_ref.namespace, "table": source_ref.table });
            let fallback_target =
                json!({ "namespace": target_ref.namespace, "table": target_ref.table });
            match self.compare_table(
                &source_ref,
                &target_ref,
                item.get("pairs"),
                item.get("keyPairs"),
                rules,
                max_rows,
            ) {
                Ok(result) => {
                    let mut summary = result.summary_json();
                    if let Some(object) = summary.as_object_mut() {
                        object.insert("status".to_string(), json!("ok"));
                        object
                            .insert("sourceConnectionId".to_string(), json!(source_ref.connection_id));
                        object
                            .insert("targetConnectionId".to_string(), json!(target_ref.connection_id));
                    }
                    totals.insert += result.counts.insert;
                    totals.update += result.counts.update;
                    totals.delete += result.counts.delete;
                    totals.same += result.counts.same;
                    selected_total += result.selected_changes();
                    let diff_id = result.id.clone();
                    {
                        let mut store =
                            self.diffs.lock().map_err(|_| failed("Diff store is poisoned"))?;
                        store.insert(diff_id.clone(), result);
                    }
                    diff_ids.push(diff_id);
                    compared += 1;
                    results.push(summary);
                }
                Err(error) => {
                    failed_tables += 1;
                    results.push(json!({
                        "status": "error",
                        "error": error.message,
                        "sourceConnectionId": source_ref.connection_id,
                        "targetConnectionId": target_ref.connection_id,
                        "sourceTable": fallback_source,
                        "targetTable": fallback_target,
                    }));
                }
            }
            let _ = emitter.event(
                "datasync/progress",
                json!({
                    "kind": "compare",
                    "batchId": batch_id,
                    "done": index + 1,
                    "total": total,
                    "sourceTable": { "namespace": source_ref.namespace, "table": source_ref.table },
                    "targetTable": { "namespace": target_ref.namespace, "table": target_ref.table },
                }),
            );
        }

        // Quarantine the batch only after all diffs were stored so evicted older
        // batches can be cleaned up without racing with this one.
        {
            let mut batches = self.batches.lock().map_err(|_| failed("Batch store is poisoned"))?;
            let evicted = batches.insert(batch_id.clone(), diff_ids);
            drop(batches);
            if !evicted.is_empty() {
                if let Ok(mut store) = self.diffs.lock() {
                    for id in evicted {
                        store.remove(&id);
                    }
                }
            }
        }

        Ok(json!({
            "batchId": batch_id,
            "results": results,
            "summary": {
                "tables": total,
                "compared": compared,
                "failed": failed_tables,
                "counts": totals.to_json(),
                "selectedCount": selected_total,
                "elapsedMs": started.elapsed().as_millis() as u64,
            },
        }))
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

    fn handle_preview_batch(&self, params: &Json) -> Result<Json, PluginError> {
        let batch_id = required_str(params, "batchId")?;
        let diff_ids = self.batch_diff_ids(&batch_id)?;
        let max_statements = params
            .get("maxStatements")
            .and_then(Json::as_u64)
            .unwrap_or(2000)
            .clamp(1, 5000) as usize;
        let mut remaining = max_statements;
        let mut sections: Vec<Json> = Vec::new();
        let mut combined = String::new();
        let mut total_all = 0usize;
        let mut returned_all = 0usize;
        let mut dialects: HashSet<String> = HashSet::new();

        for diff_id in &diff_ids {
            let diff = self.require_diff(diff_id)?;
            let guard = diff.lock().map_err(|_| failed("Diff result lock is poisoned"))?;
            let selected = guard.selected_changes();
            if selected == 0 {
                continue;
            }
            let statements = if remaining > 0 {
                sqlgen::selected_statements(&guard, Some(remaining))
            } else {
                Vec::new()
            };
            let sqls: Vec<String> = statements.iter().map(|statement| statement.sql.clone()).collect();
            let returned = statements.len();
            let sql = sqls.join("\n");
            let src_label = guard
                .target_dialect
                .qualified(guard.source_namespace.as_deref(), &guard.source_table);
            let tgt_label = guard
                .target_dialect
                .qualified(guard.target_namespace.as_deref(), &guard.target_table);
            if returned > 0 {
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(&format!(
                    "-- {src_label} -> {tgt_label} ({selected} statement(s))\n"
                ));
                combined.push_str(&sql);
            }
            if remaining >= returned {
                remaining -= returned;
            } else {
                remaining = 0;
            }
            total_all += selected;
            returned_all += returned;
            dialects.insert(guard.target_dialect.as_str().to_string());
            sections.push(json!({
                "diffId": guard.id,
                "table": tgt_label,
                "sourceTable": { "namespace": guard.source_namespace, "table": guard.source_table },
                "targetTable": { "namespace": guard.target_namespace, "table": guard.target_table },
                "dialect": guard.target_dialect.as_str(),
                "statements": sqls,
                "sql": sql,
                "totalStatements": selected,
                "returned": returned,
                "truncated": selected > returned,
                "selectedByAction": guard.selected_by_action(),
            }));
        }

        let dialect = if dialects.len() == 1 {
            Json::String(dialects.into_iter().next().unwrap_or_default())
        } else if dialects.len() > 1 {
            Json::String("mixed".to_string())
        } else {
            Json::Null
        };
        Ok(json!({
            "batchId": batch_id,
            "tables": sections,
            "sql": combined,
            "totalStatements": total_all,
            "returned": returned_all,
            "truncated": total_all > returned_all,
            "dialect": dialect,
        }))
    }

    fn handle_execute_batch(&self, params: &Json, emitter: &PluginEmitter) -> Result<Json, PluginError> {
        let batch_id = required_str(params, "batchId")?;
        let diff_ids = self.batch_diff_ids(&batch_id)?;
        let continue_on_error = params
            .get("continueOnError")
            .and_then(Json::as_bool)
            .unwrap_or(false);
        let started = Instant::now();

        let mut work: Vec<BatchWork> = Vec::new();
        for diff_id in diff_ids {
            let diff = self.require_diff(&diff_id)?;
            let guard = diff.lock().map_err(|_| failed("Diff result lock is poisoned"))?;
            let statements = sqlgen::selected_statements(&guard, None);
            if statements.is_empty() {
                continue;
            }
            work.push(BatchWork {
                diff_id: guard.id.clone(),
                target_connection_id: guard.target_connection_id.clone(),
                source_table: json!({
                    "namespace": guard.source_namespace,
                    "table": guard.source_table,
                }),
                target_table: json!({
                    "namespace": guard.target_namespace,
                    "table": guard.target_table,
                }),
                statements,
            });
        }
        let overall_total: usize = work.iter().map(|item| item.statements.len()).sum();
        if overall_total == 0 {
            return Ok(json!({
                "success": true,
                "total": 0,
                "executed": 0,
                "failed": 0,
                "rolledBack": false,
                "continueOnError": continue_on_error,
                "elapsedMs": 0,
                "tables": [],
            }));
        }

        let mut reports: Vec<Json> = Vec::with_capacity(work.len());
        let mut executed_total = 0usize;
        let mut failed_total = 0usize;
        let mut rolled_back_any = false;
        let mut all_success = true;
        let mut done_before = 0usize;

        for item in &work {
            let table_total = item.statements.len();
            let table_started = Instant::now();
            let source_label = item
                .source_table
                .get("table")
                .and_then(Json::as_str)
                .unwrap_or("");
            let target_label = item
                .target_table
                .get("table")
                .and_then(Json::as_str)
                .unwrap_or("");
            let session = match self.require_session(&item.target_connection_id) {
                Ok(session) => session,
                Err(error) => {
                    all_success = false;
                    rolled_back_any = true;
                    failed_total += table_total;
                    reports.push(json!({
                        "diffId": item.diff_id,
                        "sourceTable": item.source_table,
                        "targetTable": item.target_table,
                        "success": false,
                        "total": table_total,
                        "executed": 0,
                        "failed": table_total,
                        "rolledBack": true,
                        "elapsedMs": table_started.elapsed().as_millis() as u64,
                        "errors": [],
                        "errorsTruncated": false,
                        "error": error.message,
                    }));
                    done_before += table_total;
                    continue;
                }
            };
            let sqls: Vec<String> = item.statements.iter().map(|statement| statement.sql.clone()).collect();
            let last_reported = StdCell::new(0usize);
            let event_batch = batch_id.clone();
            let event_diff = item.diff_id.clone();
            let event_table = format!("{source_label} → {target_label}");
            let overall_total_cap = overall_total;
            let progress = |done: usize, total: usize| {
                if done == total || done - last_reported.get() >= 25 {
                    last_reported.set(done);
                    let _ = emitter.event(
                        "datasync/progress",
                        json!({
                            "kind": "execute",
                            "batchId": event_batch,
                            "diffId": event_diff,
                            "table": event_table,
                            "done": done,
                            "total": total,
                            "overallDone": done_before + done,
                            "overallTotal": overall_total_cap,
                        }),
                    );
                }
            };
            match session.execute_statements(&sqls, continue_on_error, &progress) {
                Ok(outcome) => {
                    let errors: Vec<Json> = outcome
                        .errors
                        .iter()
                        .take(MAX_REPORTED_ERRORS)
                        .map(|error| {
                            let statement = &item.statements[error.index];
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
                    if outcome.failed > 0 {
                        all_success = false;
                    }
                    if outcome.rolled_back {
                        rolled_back_any = true;
                    }
                    executed_total += outcome.executed;
                    failed_total += outcome.failed;
                    reports.push(json!({
                        "diffId": item.diff_id,
                        "sourceTable": item.source_table,
                        "targetTable": item.target_table,
                        "success": outcome.failed == 0,
                        "total": table_total,
                        "executed": outcome.executed,
                        "failed": outcome.failed,
                        "rolledBack": outcome.rolled_back,
                        "elapsedMs": table_started.elapsed().as_millis() as u64,
                        "errors": errors,
                        "errorsTruncated": outcome.failed > MAX_REPORTED_ERRORS,
                    }));
                }
                Err(error) => {
                    all_success = false;
                    rolled_back_any = true;
                    failed_total += table_total;
                    reports.push(json!({
                        "diffId": item.diff_id,
                        "sourceTable": item.source_table,
                        "targetTable": item.target_table,
                        "success": false,
                        "total": table_total,
                        "executed": 0,
                        "failed": table_total,
                        "rolledBack": true,
                        "elapsedMs": table_started.elapsed().as_millis() as u64,
                        "errors": [],
                        "errorsTruncated": false,
                        "error": error,
                    }));
                }
            }
            done_before += table_total;
        }

        Ok(json!({
            "success": all_success,
            "total": overall_total,
            "executed": executed_total,
            "failed": failed_total,
            "rolledBack": rolled_back_any,
            "continueOnError": continue_on_error,
            "elapsedMs": started.elapsed().as_millis() as u64,
            "tables": reports,
        }))
    }

    fn handle_discard_batch(&self, params: &Json) -> Result<Json, PluginError> {
        let batch_id = required_str(params, "batchId")?;
        let removed = {
            let mut batches = self.batches.lock().map_err(|_| failed("Batch store is poisoned"))?;
            batches.remove(&batch_id)
        };
        if let Some(ids) = removed {
            let mut store = self.diffs.lock().map_err(|_| failed("Diff store is poisoned"))?;
            for id in ids {
                store.remove(&id);
            }
        }
        Ok(json!({ "discarded": true }))
    }

    fn structure_batch(&self, batch_id: &str) -> Result<Arc<Mutex<StructureBatch>>, PluginError> {
        let batches = self
            .structure_batches
            .lock()
            .map_err(|_| failed("Structure batch store is poisoned"))?;
        batches
            .get(batch_id)
            .ok_or_else(|| failed("The structure comparison has expired. Please compare the tables again."))
    }

    fn handle_connection_info(&self, params: &Json) -> Result<Json, PluginError> {
        let connection_id = required_str(params, "connectionId")?;
        let session = self.require_session(&connection_id)?;
        let mut value = session.to_json();
        let version = session.server_info().unwrap_or_default();
        if let Some(object) = value.as_object_mut() {
            object.insert("serverVersion".to_string(), json!(version));
        }
        Ok(value)
    }

    fn handle_structure_compare(
        &self,
        params: &Json,
        emitter: &PluginEmitter,
    ) -> Result<Json, PluginError> {
        let started = Instant::now();
        let (source_conn, source_ns_param) = parse_scope(params.get("source"), "source")?;
        let (target_conn, target_ns_param) = parse_scope(params.get("target"), "target")?;
        let tables = params
            .get("tables")
            .and_then(Json::as_array)
            .ok_or_else(|| bad_request("'tables' must be an array of table names"))?;
        if tables.is_empty() {
            return Err(bad_request("Select at least one table to compare"));
        }
        if tables.len() > MAX_STRUCT_ENTRIES {
            return Err(bad_request(format!(
                "At most {MAX_STRUCT_ENTRIES} tables can be compared at once"
            )));
        }
        let mut names: Vec<String> = Vec::with_capacity(tables.len());
        for item in tables {
            let name = item
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| bad_request("Each table name must be a non-empty string"))?
                .to_string();
            if names.iter().any(|existing| existing.eq_ignore_ascii_case(&name)) {
                return Err(bad_request(format!(
                    "Duplicate table in structure comparison: {name}"
                )));
            }
            names.push(name);
        }
        let source_session = self.require_session(&source_conn)?;
        let target_session = self.require_session(&target_conn)?;
        let source_ns = source_session
            .effective_namespace(&source_ns_param)
            .map_err(failed)?;
        let target_ns = target_session
            .effective_namespace(&target_ns_param)
            .map_err(failed)?;
        let source_dialect = source_session.dialect;
        let target_dialect = target_session.dialect;
        let source_kinds: HashMap<String, (String, String)> = source_session
            .list_tables(&source_ns)
            .map_err(failed)?
            .into_iter()
            .map(|item| (item.name.to_lowercase(), (item.name, item.kind)))
            .collect();
        let target_kinds: HashMap<String, (String, String)> = target_session
            .list_tables(&target_ns)
            .map_err(failed)?
            .into_iter()
            .map(|item| (item.name.to_lowercase(), (item.name, item.kind)))
            .collect();
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let batch_id = format!("struct-{seq}");
        let total = names.len();
        let mut entries: Vec<StructureEntry> = Vec::with_capacity(total);
        for (index, requested) in names.iter().enumerate() {
            let entry_started = Instant::now();
            let key = requested.to_lowercase();
            let source_found = source_kinds.get(&key).cloned();
            let target_found = target_kinds.get(&key).cloned();
            let source_ref_json = source_found.as_ref().map(|(name, _)| {
                json!({
                    "connectionId": source_conn.clone(),
                    "namespace": source_ns.clone(),
                    "table": name,
                })
            });
            let target_ref_json = target_found.as_ref().map(|(name, _)| {
                json!({
                    "connectionId": target_conn.clone(),
                    "namespace": target_ns.clone(),
                    "table": name,
                })
            });
            let source_label = source_found
                .as_ref()
                .map(|(name, _)| format!("{source_ns}.{name}"));
            let mut target_label = target_found
                .as_ref()
                .map(|(name, _)| format!("{target_ns}.{name}"));

            let mut error: Option<String> = None;
            let mut diff: Option<structure::StructureDiff> = None;
            let source_is_view = source_found
                .as_ref()
                .map(|(_, kind)| kind == "view")
                .unwrap_or(false);
            let target_is_view = target_found
                .as_ref()
                .map(|(_, kind)| kind == "view")
                .unwrap_or(false);
            if source_found.is_none() && target_found.is_none() {
                error = Some(format!("表在源库与目标库中都不存在：{requested}"));
            } else if source_is_view || target_is_view {
                error = Some(format!("仅支持普通表的结构同步，视图不受支持：{requested}"));
            } else {
                let source_structure = match &source_found {
                    Some((name, _)) => match source_session.table_structure(&source_ns, name) {
                        Ok(structure) => Some(structure),
                        Err(message) => {
                            error = Some(message);
                            None
                        }
                    },
                    None => None,
                };
                let target_structure = if error.is_none() {
                    match &target_found {
                        Some((name, _)) => match target_session.table_structure(&target_ns, name) {
                            Ok(structure) => Some(structure),
                            Err(message) => {
                                error = Some(message);
                                None
                            }
                        },
                        None => None,
                    }
                } else {
                    None
                };
                if error.is_none() {
                    let ddl_table = match &target_found {
                        Some((name, _)) => name.clone(),
                        None => source_found
                            .as_ref()
                            .map(|(name, _)| name.clone())
                            .unwrap_or_else(|| requested.clone()),
                    };
                    if target_label.is_none() {
                        target_label = Some(format!("{target_ns}.{ddl_table}"));
                    }
                    match structure::compare(
                        target_dialect,
                        &target_ns,
                        &ddl_table,
                        source_structure.as_ref(),
                        target_structure.as_ref(),
                    ) {
                        Ok(mut computed) => {
                            if source_found.is_some()
                                && target_found.is_some()
                                && source_dialect != target_dialect
                            {
                                computed.warnings.insert(
                                    0,
                                    "源与目标数据库类型不同：DDL 按目标方言生成，列类型沿用源定义，请仔细核对脚本"
                                        .to_string(),
                                );
                            }
                            diff = Some(computed);
                        }
                        Err(message) => error = Some(message),
                    }
                }
            }
            let selected = diff
                .as_ref()
                .map(|item| item.counts.changes() > 0)
                .unwrap_or(false);
            entries.push(StructureEntry {
                index,
                requested_name: requested.clone(),
                source_table: source_ref_json,
                target_table: target_ref_json,
                source_label,
                target_label,
                target_connection_id: target_conn.clone(),
                error,
                selected,
                executed: false,
                elapsed_ms: entry_started.elapsed().as_millis() as u64,
                diff,
            });
            let _ = emitter.event(
                "datasync/progress",
                json!({
                    "kind": "struct-compare",
                    "batchId": batch_id,
                    "done": index + 1,
                    "total": total,
                    "table": requested,
                }),
            );
        }

        let mut summary_counts = structure::StructCounts::default();
        let mut compared = 0usize;
        let mut failed_tables = 0usize;
        let mut changed_tables = 0usize;
        let entry_json: Vec<Json> = entries.iter().map(structure_entry_json).collect();
        for entry in &entries {
            match &entry.diff {
                Some(diff) => {
                    compared += 1;
                    if diff.counts.changes() > 0 {
                        changed_tables += 1;
                    }
                    summary_counts.create += diff.counts.create;
                    summary_counts.drop += diff.counts.drop;
                    summary_counts.modify += diff.counts.modify;
                    summary_counts.same += diff.counts.same;
                }
                None => failed_tables += 1,
            }
        }
        let batch = Arc::new(Mutex::new(StructureBatch { entries }));
        {
            let mut store = self
                .structure_batches
                .lock()
                .map_err(|_| failed("Structure batch store is poisoned"))?;
            store.insert(batch_id.clone(), batch);
        }
        Ok(json!({
            "batchId": batch_id,
            "entries": entry_json,
            "summary": {
                "tables": total,
                "compared": compared,
                "failed": failed_tables,
                "changedTables": changed_tables,
                "counts": summary_counts.to_json(),
                "elapsedMs": started.elapsed().as_millis() as u64,
            },
        }))
    }

    fn handle_structure_select(&self, params: &Json) -> Result<Json, PluginError> {
        let batch_id = required_str(params, "batchId")?;
        let index = params
            .get("index")
            .and_then(Json::as_u64)
            .ok_or_else(|| bad_request("'index' is required"))? as usize;
        let selected = params
            .get("selected")
            .and_then(Json::as_bool)
            .unwrap_or(true);
        let batch = self.structure_batch(&batch_id)?;
        let mut guard = batch
            .lock()
            .map_err(|_| failed("Structure batch lock is poisoned"))?;
        let entry = guard
            .entries
            .get_mut(index)
            .ok_or_else(|| bad_request(format!("Unknown table entry: {index}")))?;
        let can_select = entry
            .diff
            .as_ref()
            .map(|diff| diff.counts.changes() > 0)
            .unwrap_or(false)
            && !entry.executed;
        entry.selected = selected && can_select;
        Ok(json!({ "index": index, "selected": entry.selected }))
    }

    fn handle_structure_preview(&self, params: &Json) -> Result<Json, PluginError> {
        let batch_id = required_str(params, "batchId")?;
        let batch = self.structure_batch(&batch_id)?;
        let guard = batch
            .lock()
            .map_err(|_| failed("Structure batch lock is poisoned"))?;
        let mut sections: Vec<Json> = Vec::new();
        let mut combined = String::new();
        let mut total_statements = 0usize;
        let mut dialects: HashSet<String> = HashSet::new();
        for entry in &guard.entries {
            if !entry.selected {
                continue;
            }
            let Some(diff) = entry.diff.as_ref() else { continue };
            let statements: Vec<String> = diff
                .statements
                .iter()
                .map(|statement| statement.sql.clone())
                .collect();
            if statements.is_empty() {
                continue;
            }
            let count = statements.len();
            let sql = statements.join("\n");
            let label = entry
                .target_label
                .clone()
                .or_else(|| entry.source_label.clone())
                .unwrap_or_else(|| entry.requested_name.clone());
            if !combined.is_empty() {
                combined.push('\n');
            }
            combined.push_str(&format!("-- {label} ({count} statement(s))\n"));
            combined.push_str(&sql);
            total_statements += count;
            dialects.insert(diff.dialect.as_str().to_string());
            sections.push(json!({
                "index": entry.index,
                "sourceTable": entry.source_table.clone(),
                "targetTable": entry.target_table.clone(),
                "table": label,
                "sourceLabel": entry.source_label.clone(),
                "targetLabel": entry.target_label.clone(),
                "dialect": diff.dialect.as_str(),
                "statements": statements,
                "sql": sql,
                "totalStatements": count,
                "executed": entry.executed,
                "counts": diff.counts.to_json(),
                "changes": diff.changes.iter().map(|change| change.to_json()).collect::<Vec<_>>(),
            }));
        }
        let dialect = if dialects.len() == 1 {
            Json::String(dialects.into_iter().next().unwrap_or_default())
        } else if dialects.len() > 1 {
            Json::String("mixed".to_string())
        } else {
            Json::Null
        };
        Ok(json!({
            "batchId": batch_id,
            "sections": sections,
            "sql": combined,
            "totalStatements": total_statements,
            "dialect": dialect,
        }))
    }

    fn handle_structure_execute(
        &self,
        params: &Json,
        emitter: &PluginEmitter,
    ) -> Result<Json, PluginError> {
        struct WorkItem {
            index: usize,
            target_connection_id: String,
            source_table: Option<Json>,
            target_table: Option<Json>,
            table: String,
            dialect: Dialect,
            statements: Vec<String>,
        }
        let batch_id = required_str(params, "batchId")?;
        let continue_on_error = params
            .get("continueOnError")
            .and_then(Json::as_bool)
            .unwrap_or(false);
        let batch = self.structure_batch(&batch_id)?;
        let started = Instant::now();
        let mut work: Vec<WorkItem> = Vec::new();
        let mut overall_total = 0usize;
        {
            let mut guard = batch
                .lock()
                .map_err(|_| failed("Structure batch lock is poisoned"))?;
            for entry in guard.entries.iter_mut() {
                if !entry.selected || entry.executed {
                    continue;
                }
                let Some(diff) = entry.diff.as_ref() else { continue };
                if diff.statements.is_empty() {
                    continue;
                }
                let statements: Vec<String> = diff
                    .statements
                    .iter()
                    .map(|statement| statement.sql.clone())
                    .collect();
                overall_total += statements.len();
                entry.executed = true;
                work.push(WorkItem {
                    index: entry.index,
                    target_connection_id: entry.target_connection_id.clone(),
                    source_table: entry.source_table.clone(),
                    target_table: entry.target_table.clone(),
                    table: entry
                        .target_label
                        .clone()
                        .or_else(|| entry.source_label.clone())
                        .unwrap_or_else(|| entry.requested_name.clone()),
                    dialect: diff.dialect,
                    statements,
                });
            }
        }
        if overall_total == 0 {
            return Ok(json!({
                "success": true,
                "total": 0,
                "executed": 0,
                "failed": 0,
                "rolledBack": false,
                "continueOnError": continue_on_error,
                "elapsedMs": 0,
                "tables": [],
            }));
        }
        let mut reports: Vec<Json> = Vec::new();
        let mut executed_total = 0usize;
        let mut failed_total = 0usize;
        let mut rolled_back_any = false;
        let mut all_success = true;
        let mut done_before = 0usize;
        for item in &work {
            let table_total = item.statements.len();
            let table_started = Instant::now();
            let session = match self.require_session(&item.target_connection_id) {
                Ok(session) => session,
                Err(error) => {
                    all_success = false;
                    failed_total += table_total;
                    reports.push(json!({
                        "index": item.index,
                        "sourceTable": item.source_table.clone(),
                        "targetTable": item.target_table.clone(),
                        "table": item.table,
                        "dialect": item.dialect.as_str(),
                        "success": false,
                        "total": table_total,
                        "executed": 0,
                        "failed": table_total,
                        "rolledBack": false,
                        "elapsedMs": table_started.elapsed().as_millis() as u64,
                        "errors": [],
                        "errorsTruncated": false,
                        "error": error.message,
                    }));
                    done_before += table_total;
                    continue;
                }
            };
            let last_reported = StdCell::new(0usize);
            let event_batch = batch_id.clone();
            let event_table = item.table.clone();
            let event_index = item.index;
            let overall_cap = overall_total;
            let progress = |done: usize, total: usize| {
                if done == total || done - last_reported.get() >= 25 {
                    last_reported.set(done);
                    let _ = emitter.event(
                        "datasync/progress",
                        json!({
                            "kind": "struct-execute",
                            "batchId": event_batch,
                            "index": event_index,
                            "table": event_table,
                            "done": done,
                            "total": total,
                            "overallDone": done_before + done,
                            "overallTotal": overall_cap,
                        }),
                    );
                }
            };
            match session.execute_statements(&item.statements, continue_on_error, &progress) {
                Ok(outcome) => {
                    if outcome.failed > 0 {
                        all_success = false;
                    }
                    if outcome.rolled_back && item.dialect != Dialect::MySql {
                        rolled_back_any = true;
                    }
                    executed_total += outcome.executed;
                    failed_total += outcome.failed;
                    let errors: Vec<Json> = outcome
                        .errors
                        .iter()
                        .take(MAX_REPORTED_ERRORS)
                        .map(|error| {
                            let sql: String = item
                                .statements
                                .get(error.index)
                                .map(|statement| statement.chars().take(4000).collect())
                                .unwrap_or_default();
                            json!({ "index": error.index, "message": error.message, "sql": sql })
                        })
                        .collect();
                    reports.push(json!({
                        "index": item.index,
                        "sourceTable": item.source_table.clone(),
                        "targetTable": item.target_table.clone(),
                        "table": item.table,
                        "dialect": item.dialect.as_str(),
                        "transactional": item.dialect != Dialect::MySql,
                        "success": outcome.failed == 0,
                        "total": table_total,
                        "executed": outcome.executed,
                        "failed": outcome.failed,
                        "rolledBack": outcome.rolled_back && item.dialect != Dialect::MySql,
                        "elapsedMs": table_started.elapsed().as_millis() as u64,
                        "errors": errors,
                        "errorsTruncated": outcome.failed > MAX_REPORTED_ERRORS,
                    }));
                }
                Err(error) => {
                    all_success = false;
                    if item.dialect != Dialect::MySql {
                        rolled_back_any = true;
                    }
                    failed_total += table_total;
                    reports.push(json!({
                        "index": item.index,
                        "sourceTable": item.source_table.clone(),
                        "targetTable": item.target_table.clone(),
                        "table": item.table,
                        "dialect": item.dialect.as_str(),
                        "transactional": item.dialect != Dialect::MySql,
                        "success": false,
                        "total": table_total,
                        "executed": 0,
                        "failed": table_total,
                        "rolledBack": item.dialect != Dialect::MySql,
                        "elapsedMs": table_started.elapsed().as_millis() as u64,
                        "errors": [],
                        "errorsTruncated": false,
                        "error": error,
                    }));
                }
            }
            done_before += table_total;
        }
        Ok(json!({
            "success": all_success,
            "total": overall_total,
            "executed": executed_total,
            "failed": failed_total,
            "rolledBack": rolled_back_any,
            "continueOnError": continue_on_error,
            "elapsedMs": started.elapsed().as_millis() as u64,
            "tables": reports,
        }))
    }

    fn handle_structure_discard(&self, params: &Json) -> Result<Json, PluginError> {
        let batch_id = required_str(params, "batchId")?;
        let mut store = self
            .structure_batches
            .lock()
            .map_err(|_| failed("Structure batch store is poisoned"))?;
        store.remove(&batch_id);
        Ok(json!({ "discarded": true }))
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
            "sync/compare_tables" => self.handle_compare_tables(&params, emitter),
            "sync/page" => self.handle_page(&params),
            "sync/select" => self.handle_select(&params),
            "sync/preview_sql" => self.handle_preview_sql(&params),
            "sync/preview_batch" => self.handle_preview_batch(&params),
            "sync/execute" => self.handle_execute(&params, emitter),
            "sync/execute_batch" => self.handle_execute_batch(&params, emitter),
            "sync/discard" => self.handle_discard(&params),
            "sync/discard_batch" => self.handle_discard_batch(&params),
            "sync/connection_info" => self.handle_connection_info(&params),
            "structure/compare" => self.handle_structure_compare(&params, emitter),
            "structure/select" => self.handle_structure_select(&params),
            "structure/preview" => self.handle_structure_preview(&params),
            "structure/execute" => self.handle_structure_execute(&params, emitter),
            "structure/discard" => self.handle_structure_discard(&params),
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
