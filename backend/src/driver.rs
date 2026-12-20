//! Database drivers: connection lifecycle, metadata inspection, row fetching and
//! transactional statement execution for MySQL, PostgreSQL and SQLite.

use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value as Json};

use mysql::prelude::Queryable;
use rusqlite::OptionalExtension;

use crate::dialect::Dialect;
use crate::value::canon_date;

// Re-exported for handlers.
pub use crate::value::Cell;

#[derive(Debug, Clone)]
pub struct ColumnMeta {
    pub name: String,
    /// Normalized type name: MySQL DATA_TYPE, PostgreSQL udt_name or SQLite declared type.
    pub data_type: String,
    pub nullable: bool,
    pub primary_key: bool,
    pub auto_increment: bool,
    pub default_value: Option<String>,
    pub unsigned: bool,
}

impl ColumnMeta {
    pub fn to_json(&self) -> Json {
        json!({
            "name": self.name,
            "dataType": self.data_type,
            "nullable": self.nullable,
            "primaryKey": self.primary_key,
            "autoIncrement": self.auto_increment,
            "defaultValue": self.default_value,
        })
    }
}

#[derive(Debug, Clone)]
pub struct TableMeta {
    pub columns: Vec<ColumnMeta>,
    pub primary_key: Vec<String>,
}

impl TableMeta {
    pub fn to_json(&self) -> Json {
        json!({
            "columns": self.columns.iter().map(|column| column.to_json()).collect::<Vec<_>>(),
            "primaryKey": self.primary_key,
        })
    }
}

#[derive(Debug, Clone)]
pub struct TableItem {
    pub name: String,
    pub kind: String,
}

#[derive(Debug, Clone)]
pub struct Namespaces {
    pub kind: &'static str,
    pub items: Vec<String>,
    pub default: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ConnSpec {
    pub id: String,
    pub name: String,
    pub dialect: Dialect,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub database: String,
    pub ssl_mode: String,
}

pub enum Backend {
    MySql(mysql::Pool),
    Postgres(Mutex<postgres::Client>),
    Sqlite(Mutex<rusqlite::Connection>),
}

pub struct Session {
    pub id: String,
    pub name: String,
    pub dialect: Dialect,
    pub database: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub backend: Backend,
}

/// Full column definition used for structure comparison and DDL generation.
#[derive(Debug, Clone)]
pub struct StructureColumn {
    pub name: String,
    /// Dialect-specific full type, e.g. `varchar(32)`, `character varying(32)`.
    pub data_type: String,
    pub nullable: bool,
    /// Default value as returned by the catalog. MySQL returns the raw value
    /// without quotes; PostgreSQL/SQLite return a SQL expression.
    pub default_value: Option<String>,
    pub auto_increment: bool,
    pub primary_key: bool,
}

#[derive(Debug, Clone)]
pub struct StructureIndex {
    pub name: String,
    pub unique: bool,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct TableStructure {
    pub columns: Vec<StructureColumn>,
    pub primary_key: Vec<String>,
    /// Constraint name of the primary key when the dialect exposes one (PostgreSQL).
    pub primary_key_name: Option<String>,
    pub indexes: Vec<StructureIndex>,
}

#[derive(Debug, Clone, Default)]
pub struct ExecOutcome {
    pub executed: usize,
    pub failed: usize,
    pub rolled_back: bool,
    pub errors: Vec<StmtError>,
}

#[derive(Debug, Clone)]
pub struct StmtError {
    pub index: usize,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    Int,
    Float,
    Decimal,
    Bool,
    Text,
    Bytes,
    Date,
    Other,
}

fn class_of(dialect: Dialect, data_type: &str, unsigned: bool) -> Class {
    let dt = data_type.to_ascii_lowercase();
    match dialect {
        Dialect::MySql => match dt.as_str() {
            "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "year" => Class::Int,
            "decimal" | "numeric" => Class::Decimal,
            "float" | "double" | "real" => Class::Float,
            "date" | "datetime" | "timestamp" | "time" => Class::Date,
            "binary" | "varbinary" | "blob" | "tinyblob" | "mediumblob" | "longblob" | "bit" | "geometry"
            | "point" | "linestring" | "polygon" => Class::Bytes,
            _ => {
                if unsigned {
                    Class::Int
                } else {
                    Class::Text
                }
            }
        },
        Dialect::Postgres => match dt.as_str() {
            "int2" | "int4" | "int8" | "oid" => Class::Int,
            "float4" | "float8" => Class::Float,
            "numeric" | "money" => Class::Decimal,
            "bool" => Class::Bool,
            "bytea" => Class::Bytes,
            "date" | "time" | "timetz" | "timestamp" | "timestamptz" => Class::Date,
            "text" | "varchar" | "bpchar" | "name" | "char" => Class::Text,
            _ => Class::Other,
        },
        Dialect::Sqlite => match dt.as_str() {
            "integer" | "int" | "bigint" | "smallint" | "tinyint" => Class::Int,
            "real" | "double" | "float" => Class::Float,
            "numeric" | "decimal" => Class::Decimal,
            "blob" => Class::Bytes,
            _ => Class::Text,
        },
    }
}

// ---------------------------------------------------------------------------
// Connection creation
// ---------------------------------------------------------------------------

fn mysql_opts(spec: &ConnSpec, tls: bool) -> mysql::OptsBuilder {
    let mut builder = mysql::OptsBuilder::new()
        .ip_or_hostname(Some(spec.host.clone()))
        .tcp_port(spec.port)
        .user(Some(spec.username.clone()))
        .pass(Some(spec.password.clone()))
        .prefer_socket(false)
        .tcp_connect_timeout(Some(Duration::from_secs(10)));
    if !spec.database.is_empty() {
        builder = builder.db_name(Some(spec.database.clone()));
    }
    if tls {
        // Mirrors MySQL's PREFERRED/REQUIRED semantics: the channel is encrypted but the
        // server certificate is not verified (VERIFY_CA / VERIFY_IDENTITY are not offered yet).
        let ssl = mysql::SslOpts::default()
            .with_danger_skip_domain_validation(true)
            .with_danger_accept_invalid_certs(true);
        builder = builder.ssl_opts(Some(ssl));
    }
    builder
}

fn mysql_err(error: mysql::Error) -> String {
    format!("MySQL error: {error}")
}

fn connect_mysql(spec: &ConnSpec) -> Result<mysql::Pool, String> {
    let attempts: Vec<bool> = match spec.ssl_mode.as_str() {
        "disable" => vec![false],
        "require" => vec![true],
        _ => vec![true, false],
    };
    let mut last_error = String::from("MySQL connection failed");
    for tls in attempts {
        let pool = match mysql::Pool::new(mysql_opts(spec, tls)) {
            Ok(pool) => pool,
            Err(error) => {
                last_error = mysql_err(error);
                continue;
            }
        };
        match pool.get_conn() {
            Ok(_) => return Ok(pool),
            Err(error) => last_error = mysql_err(error),
        }
    }
    Err(last_error)
}

fn connect_postgres(spec: &ConnSpec) -> Result<postgres::Client, String> {
    let mut config = postgres::Config::new();
    config
        .host(&spec.host)
        .port(spec.port)
        .user(&spec.username)
        .password(&spec.password)
        .dbname(&spec.database)
        .application_name("dbx-datasync")
        .connect_timeout(Duration::from_secs(10));
    let result = match spec.ssl_mode.as_str() {
        "disable" => {
            config.ssl_mode(postgres::config::SslMode::Disable);
            config.connect(postgres::NoTls)
        }
        mode => {
            config.ssl_mode(if mode == "require" {
                postgres::config::SslMode::Require
            } else {
                postgres::config::SslMode::Prefer
            });
            // Same trade-off as MySQL: encrypted transport without certificate verification.
            let connector = native_tls::TlsConnector::builder()
                .danger_accept_invalid_certs(true)
                .danger_accept_invalid_hostnames(true)
                .build()
                .map_err(|error| format!("TLS init failed: {error}"))?;
            config.connect(postgres_native_tls::MakeTlsConnector::new(connector))
        }
    };
    result.map_err(|error| format!("PostgreSQL error: {error}"))
}

fn connect_sqlite(spec: &ConnSpec) -> Result<rusqlite::Connection, String> {
    let path = spec.database.trim();
    if path.is_empty() {
        return Err("SQLite database file path is empty".to_string());
    }
    if path != ":memory:" {
        let fs_path = std::path::Path::new(path);
        if !fs_path.exists() {
            return Err(format!("SQLite database file not found: {path}"));
        }
        if fs_path.is_dir() {
            return Err(format!("SQLite path is a directory: {path}"));
        }
    }
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = rusqlite::Connection::open_with_flags(path, flags).map_err(|error| format!("SQLite error: {error}"))?;
    conn.busy_timeout(Duration::from_secs(15))
        .map_err(|error| format!("SQLite error: {error}"))?;
    conn.query_row("SELECT 1", [], |_| Ok(()))
        .map_err(|error| format!("SQLite error: {error}"))?;
    Ok(conn)
}

impl Session {
    pub fn connect(spec: &ConnSpec) -> Result<Session, String> {
        let backend = match spec.dialect {
            Dialect::MySql => Backend::MySql(connect_mysql(spec)?),
            Dialect::Postgres => Backend::Postgres(Mutex::new(connect_postgres(spec)?)),
            Dialect::Sqlite => Backend::Sqlite(Mutex::new(connect_sqlite(spec)?)),
        };
        Ok(Session {
            id: spec.id.clone(),
            name: spec.name.clone(),
            dialect: spec.dialect,
            database: spec.database.clone(),
            host: spec.host.clone(),
            port: spec.port,
            username: spec.username.clone(),
            backend,
        })
    }

    pub fn to_json(&self) -> Json {
        json!({
            "id": self.id,
            "name": self.name,
            "dialect": self.dialect.as_str(),
            "database": self.database,
            "host": self.host,
            "port": self.port,
            "username": self.username,
        })
    }

    pub fn server_info(&self) -> Result<String, String> {
        match &self.backend {
            Backend::MySql(pool) => {
                let mut conn = pool.get_conn().map_err(mysql_err)?;
                let value: Option<String> = conn
                    .query_first("SELECT VERSION()")
                    .map_err(mysql_err)?;
                Ok(format!("MySQL {}", value.unwrap_or_default()))
            }
            Backend::Postgres(client) => {
                let mut guard = client.lock().map_err(|_| "PostgreSQL connection lock poisoned".to_string())?;
                let row = guard.query_one("SELECT version()", &[]).map_err(pg_err)?;
                let version: String = row.get(0);
                let short = version.split(" on ").next().unwrap_or(&version).to_string();
                Ok(short)
            }
            Backend::Sqlite(conn) => {
                let guard = conn.lock().map_err(|_| "SQLite connection lock poisoned".to_string())?;
                let version: String = guard
                    .query_row("SELECT sqlite_version()", [], |row| row.get(0))
                    .map_err(sqlite_err)?;
                Ok(format!("SQLite {version}"))
            }
        }
    }

    /// Resolve an empty namespace to the connection's default database/schema.
    pub fn effective_namespace(&self, namespace: &str) -> Result<String, String> {
        let trimmed = namespace.trim();
        match self.dialect {
            Dialect::MySql => {
                let ns = if trimmed.is_empty() { self.database.clone() } else { trimmed.to_string() };
                if ns.is_empty() {
                    Err("No database selected for this MySQL connection".to_string())
                } else {
                    Ok(ns)
                }
            }
            Dialect::Postgres => Ok(if trimmed.is_empty() { "public".to_string() } else { trimmed.to_string() }),
            Dialect::Sqlite => Ok(if trimmed.is_empty() { "main".to_string() } else { trimmed.to_string() }),
        }
    }

    pub fn list_namespaces(&self) -> Result<Namespaces, String> {
        match &self.backend {
            Backend::MySql(pool) => {
                let (_, rows) = mysql_raw(pool, "SELECT schema_name FROM information_schema.schemata ORDER BY schema_name")?;
                let items: Vec<String> = rows.iter().filter_map(|row| mv_string(&row[0])).collect();
                let default = if !self.database.is_empty() && items.iter().any(|item| item == &self.database) {
                    Some(self.database.clone())
                } else {
                    items
                        .iter()
                        .find(|item| !is_mysql_system_schema(item))
                        .cloned()
                        .or_else(|| items.first().cloned())
                };
                Ok(Namespaces { kind: "database", items, default })
            }
            Backend::Postgres(client) => {
                let mut guard = client.lock().map_err(|_| "PostgreSQL connection lock poisoned".to_string())?;
                let rows = guard
                    .query(
                        "SELECT nspname FROM pg_namespace WHERE nspname <> 'information_schema' AND nspname NOT LIKE 'pg\\_%' ORDER BY nspname",
                        &[],
                    )
                    .map_err(pg_err)?;
                let items: Vec<String> = rows.iter().map(|row| row.get::<usize, String>(0)).collect();
                let default = if items.iter().any(|item| item == "public") {
                    Some("public".to_string())
                } else {
                    items.first().cloned()
                };
                Ok(Namespaces { kind: "schema", items, default })
            }
            Backend::Sqlite(conn) => {
                let guard = conn.lock().map_err(|_| "SQLite connection lock poisoned".to_string())?;
                let mut stmt = guard.prepare("PRAGMA database_list").map_err(sqlite_err)?;
                let rows = stmt
                    .query_map([], |row| row.get::<usize, String>(1))
                    .map_err(sqlite_err)?;
                let mut items = Vec::new();
                for name in rows {
                    items.push(name.map_err(sqlite_err)?);
                }
                let default = if items.iter().any(|item| item == "main") {
                    Some("main".to_string())
                } else {
                    items.first().cloned()
                };
                Ok(Namespaces { kind: "database", items, default })
            }
        }
    }

    pub fn list_tables(&self, namespace: &str) -> Result<Vec<TableItem>, String> {
        let ns = self.effective_namespace(namespace)?;
        match &self.backend {
            Backend::MySql(pool) => {
                let dialect = Dialect::MySql;
                let sql = format!(
                    "SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.tables WHERE table_schema = {} ORDER BY TABLE_NAME",
                    dialect.quote_string(&ns)
                );
                let (_, rows) = mysql_raw(pool, &sql)?;
                Ok(rows
                    .iter()
                    .filter_map(|row| {
                        let name = mv_string(&row[0])?;
                        let table_type = mv_string(&row[1]).unwrap_or_default().to_ascii_uppercase();
                        let kind = if table_type.contains("VIEW") { "view" } else { "table" };
                        Some(TableItem { name, kind: kind.to_string() })
                    })
                    .collect())
            }
            Backend::Postgres(client) => {
                let dialect = Dialect::Postgres;
                let sql = format!(
                    "SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = {} ORDER BY table_name",
                    dialect.quote_string(&ns)
                );
                let mut guard = client.lock().map_err(|_| "PostgreSQL connection lock poisoned".to_string())?;
                let rows = guard.query(sql.as_str(), &[]).map_err(pg_err)?;
                Ok(rows
                    .iter()
                    .map(|row| {
                        let name: String = row.get(0);
                        let table_type: String = row.get(1);
                        let kind = if table_type.to_ascii_uppercase().contains("VIEW") { "view" } else { "table" };
                        TableItem { name, kind: kind.to_string() }
                    })
                    .collect())
            }
            Backend::Sqlite(conn) => {
                let dialect = Dialect::Sqlite;
                let guard = conn.lock().map_err(|_| "SQLite connection lock poisoned".to_string())?;
                let sql = format!(
                    "SELECT name, type FROM {}.sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
                    dialect.quote_ident(&ns)
                );
                let mut stmt = guard.prepare(&sql).map_err(sqlite_err)?;
                let rows = stmt
                    .query_map([], |row| {
                        Ok(TableItem { name: row.get(0)?, kind: row.get(1)? })
                    })
                    .map_err(sqlite_err)?;
                let mut tables = Vec::new();
                for item in rows {
                    tables.push(item.map_err(sqlite_err)?);
                }
                Ok(tables)
            }
        }
    }

    pub fn table_meta(&self, namespace: &str, table: &str) -> Result<TableMeta, String> {
        let ns = self.effective_namespace(namespace)?;
        match &self.backend {
            Backend::MySql(pool) => {
                let dialect = Dialect::MySql;
                let sql = format!(
                    "SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, EXTRA, COLUMN_DEFAULT \
                     FROM information_schema.columns WHERE table_schema = {} AND table_name = {} ORDER BY ORDINAL_POSITION",
                    dialect.quote_string(&ns),
                    dialect.quote_string(table)
                );
                let (_, rows) = mysql_raw(pool, &sql)?;
                if rows.is_empty() {
                    return Err(format!("Table not found: {ns}.{table}"));
                }
                let mut columns = Vec::with_capacity(rows.len());
                for row in &rows {
                    let name = mv_string(&row[0]).unwrap_or_default();
                    let data_type = mv_string(&row[1]).unwrap_or_default().to_ascii_lowercase();
                    let column_type = mv_string(&row[2]).unwrap_or_default().to_ascii_lowercase();
                    let nullable = mv_string(&row[3]).map(|value| value.eq_ignore_ascii_case("YES")).unwrap_or(false);
                    let extra = mv_string(&row[4]).unwrap_or_default().to_ascii_lowercase();
                    let default_value = mv_string(&row[5]);
                    columns.push(ColumnMeta {
                        name,
                        data_type,
                        nullable,
                        primary_key: false,
                        auto_increment: extra.contains("auto_increment"),
                        default_value,
                        unsigned: column_type.contains("unsigned"),
                    });
                }
                let pk_sql = format!(
                    "SELECT COLUMN_NAME FROM information_schema.key_column_usage WHERE table_schema = {} AND table_name = {} AND constraint_name = 'PRIMARY' ORDER BY ORDINAL_POSITION",
                    dialect.quote_string(&ns),
                    dialect.quote_string(table)
                );
                let (_, pk_rows) = mysql_raw(pool, &pk_sql)?;
                let primary_key: Vec<String> = pk_rows.iter().filter_map(|row| mv_string(&row[0])).collect();
                for column in &mut columns {
                    column.primary_key = primary_key.iter().any(|name| name == &column.name);
                }
                Ok(TableMeta { columns, primary_key })
            }
            Backend::Postgres(client) => {
                let dialect = Dialect::Postgres;
                let sql = format!(
                    "SELECT column_name, udt_name, is_nullable, column_default, is_identity \
                     FROM information_schema.columns WHERE table_schema = {} AND table_name = {} ORDER BY ordinal_position",
                    dialect.quote_string(&ns),
                    dialect.quote_string(table)
                );
                let mut guard = client.lock().map_err(|_| "PostgreSQL connection lock poisoned".to_string())?;
                let rows = guard.query(sql.as_str(), &[]).map_err(pg_err)?;
                if rows.is_empty() {
                    return Err(format!("Table not found: {ns}.{table}"));
                }
                let mut columns = Vec::with_capacity(rows.len());
                for row in &rows {
                    let name: String = row.get(0);
                    let udt: String = row.get(1);
                    let nullable: String = row.get(2);
                    let default_value: Option<String> = row.get(3);
                    let identity: String = row.get(4);
                    let auto_increment = identity == "YES"
                        || default_value.as_deref().map(|value| value.starts_with("nextval(")).unwrap_or(false);
                    columns.push(ColumnMeta {
                        name,
                        data_type: udt,
                        nullable: nullable == "YES",
                        primary_key: false,
                        auto_increment,
                        default_value,
                        unsigned: false,
                    });
                }
                let pk_sql = format!(
                    "SELECT kcu.column_name FROM information_schema.table_constraints tc \
                     JOIN information_schema.key_column_usage kcu \
                       ON tc.constraint_name = kcu.constraint_name AND tc.constraint_schema = kcu.constraint_schema AND tc.table_name = kcu.table_name \
                     WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = {} AND tc.table_name = {} \
                     ORDER BY kcu.ordinal_position",
                    dialect.quote_string(&ns),
                    dialect.quote_string(table)
                );
                let pk_rows = guard.query(pk_sql.as_str(), &[]).map_err(pg_err)?;
                let primary_key: Vec<String> = pk_rows.iter().map(|row| row.get::<usize, String>(0)).collect();
                for column in &mut columns {
                    column.primary_key = primary_key.iter().any(|name| name == &column.name);
                }
                Ok(TableMeta { columns, primary_key })
            }
            Backend::Sqlite(conn) => {
                let dialect = Dialect::Sqlite;
                let guard = conn.lock().map_err(|_| "SQLite connection lock poisoned".to_string())?;
                let sql = format!(
                    "PRAGMA {}.table_info({})",
                    dialect.quote_ident(&ns),
                    dialect.quote_ident(table)
                );
                let mut stmt = guard.prepare(&sql).map_err(sqlite_err)?;
                struct RawColumn {
                    name: String,
                    data_type: String,
                    notnull: i64,
                    default_value: Option<String>,
                    pk: i64,
                }
                let mapped = stmt
                    .query_map([], |row| {
                        Ok(RawColumn {
                            name: row.get(1)?,
                            data_type: row.get::<usize, Option<String>>(2)?.unwrap_or_default(),
                            notnull: row.get(3)?,
                            default_value: row.get(4)?,
                            pk: row.get(5)?,
                        })
                    })
                    .map_err(sqlite_err)?;
                let mut raw_columns = Vec::new();
                for item in mapped {
                    raw_columns.push(item.map_err(sqlite_err)?);
                }
                if raw_columns.is_empty() {
                    return Err(format!("Table not found: {ns}.{table}"));
                }
                let mut pk_columns: Vec<(i64, String)> = raw_columns
                    .iter()
                    .filter(|column| column.pk > 0)
                    .map(|column| (column.pk, column.name.clone()))
                    .collect();
                pk_columns.sort_by_key(|(position, _)| *position);
                let primary_key: Vec<String> = pk_columns.into_iter().map(|(_, name)| name).collect();
                let columns = raw_columns
                    .into_iter()
                    .map(|column| ColumnMeta {
                        primary_key: column.pk > 0,
                        data_type: column.data_type.to_ascii_lowercase(),
                        nullable: column.notnull == 0,
                        default_value: column.default_value,
                        auto_increment: false,
                        unsigned: false,
                        name: column.name,
                    })
                    .collect();
                Ok(TableMeta { columns, primary_key })
            }
        }
    }

    /// Inspect the full column, primary key and index definition of a base table.
    /// Returns an error if the object does not exist or is a view.
    pub fn table_structure(&self, namespace: &str, table: &str) -> Result<TableStructure, String> {
        let ns = self.effective_namespace(namespace)?;
        match &self.backend {
            Backend::MySql(pool) => {
                let dialect = Dialect::MySql;
                let sql = format!(
                    "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA \
                     FROM information_schema.columns WHERE table_schema = {} AND table_name = {} \
                     ORDER BY ORDINAL_POSITION",
                    dialect.quote_string(&ns),
                    dialect.quote_string(table)
                );
                let (_, rows) = mysql_raw(pool, &sql)?;
                if rows.is_empty() {
                    return Err(format!("Table not found: {ns}.{table}"));
                }
                let mut columns = Vec::with_capacity(rows.len());
                for row in &rows {
                    let extra = mv_string(&row[4]).unwrap_or_default().to_ascii_lowercase();
                    columns.push(StructureColumn {
                        name: mv_string(&row[0]).unwrap_or_default(),
                        data_type: mv_string(&row[1]).unwrap_or_default().to_ascii_lowercase(),
                        nullable: mv_string(&row[2])
                            .map(|value| value.eq_ignore_ascii_case("YES"))
                            .unwrap_or(false),
                        default_value: mv_string(&row[3]),
                        auto_increment: extra.contains("auto_increment"),
                        primary_key: false,
                    });
                }
                let pk_sql = format!(
                    "SELECT COLUMN_NAME FROM information_schema.key_column_usage \
                     WHERE table_schema = {} AND table_name = {} AND constraint_name = 'PRIMARY' \
                     ORDER BY ORDINAL_POSITION",
                    dialect.quote_string(&ns),
                    dialect.quote_string(table)
                );
                let (_, pk_rows) = mysql_raw(pool, &pk_sql)?;
                let primary_key: Vec<String> = pk_rows.iter().filter_map(|row| mv_string(&row[0])).collect();
                for column in &mut columns {
                    column.primary_key = primary_key.iter().any(|name| name.eq_ignore_ascii_case(&column.name));
                }
                let idx_sql = format!(
                    "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME FROM information_schema.statistics \
                     WHERE table_schema = {} AND table_name = {} AND INDEX_NAME <> 'PRIMARY' \
                     ORDER BY INDEX_NAME, SEQ_IN_INDEX",
                    dialect.quote_string(&ns),
                    dialect.quote_string(table)
                );
                let (_, idx_rows) = mysql_raw(pool, &idx_sql)?;
                let mut indexes: Vec<StructureIndex> = Vec::new();
                for row in &idx_rows {
                    let name = mv_string(&row[0]).unwrap_or_default();
                    let unique = mv_string(&row[1]).map(|value| value == "0").unwrap_or(false);
                    let Some(column) = mv_string(&row[2]) else { continue };
                    match indexes.iter_mut().find(|index| index.name.eq_ignore_ascii_case(&name)) {
                        Some(index) => {
                            if !index.columns.iter().any(|item| item.eq_ignore_ascii_case(&column)) {
                                index.columns.push(column);
                            }
                        }
                        None => indexes.push(StructureIndex { name, unique, columns: vec![column] }),
                    }
                }
                Ok(TableStructure { columns, primary_key, primary_key_name: None, indexes })
            }
            Backend::Postgres(client) => {
                let dialect = Dialect::Postgres;
                let qualified = dialect.qualified(Some(&ns), table);
                let table_param = table.to_string();
                let params: [&(dyn postgres::types::ToSql + Sync); 2] = [&ns, &table_param];
                let mut guard = client
                    .lock()
                    .map_err(|_| "PostgreSQL connection lock poisoned".to_string())?;
                let exists: Option<String> = guard
                    .query_opt(
                        "SELECT c.relname::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')",
                        &params,
                    )
                    .map_err(pg_err)?
                    .map(|row| row.get(0));
                if exists.is_none() {
                    return Err(format!("Table not found: {ns}.{table}"));
                }
                let col_sql = "SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, \
                                      pg_get_expr(ad.adbin, ad.adrelid), a.attidentity::text \
                               FROM pg_attribute a \
                               JOIN pg_class c ON c.oid = a.attrelid \
                               JOIN pg_namespace n ON n.oid = c.relnamespace \
                               LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
                               WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
                               ORDER BY a.attnum";
                let col_rows = guard.query(col_sql, &params).map_err(pg_err)?;
                let mut columns = Vec::with_capacity(col_rows.len());
                for row in &col_rows {
                    let name: String = row.get(0);
                    let data_type: String = row.get(1);
                    let not_null: bool = row.get(2);
                    let mut default_value: Option<String> = row.get(3);
                    let identity: String = row.get::<usize, Option<String>>(4).unwrap_or_default();
                    let auto_increment = !identity.is_empty()
                        || default_value.as_deref().map(|value| value.trim_start().starts_with("nextval(")).unwrap_or(false);
                    if auto_increment {
                        default_value = None;
                    }
                    columns.push(StructureColumn {
                        name,
                        data_type,
                        nullable: !not_null,
                        default_value,
                        auto_increment,
                        primary_key: false,
                    });
                }
                let pk_name: Option<String> = guard
                    .query_opt(
                        "SELECT con.conname::text FROM pg_constraint con \
                         JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE n.nspname = $1 AND c.relname = $2 AND con.contype = 'p'",
                        &params,
                    )
                    .map_err(pg_err)?
                    .map(|row| row.get(0));
                let pk_sql = "SELECT a.attname FROM pg_index i \
                              JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true \
                              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum \
                              WHERE i.indrelid = $1::regclass AND i.indisprimary ORDER BY k.ord";
                let pk_rows = guard.query(pk_sql, &[&qualified]).map_err(pg_err)?;
                let primary_key: Vec<String> = pk_rows.iter().map(|row| row.get::<usize, String>(0)).collect();
                for column in &mut columns {
                    column.primary_key = primary_key.iter().any(|name| name.eq_ignore_ascii_case(&column.name));
                }
                let idx_sql = "SELECT ic.relname::text, ix.indisunique, a.attname \
                               FROM pg_index ix \
                               JOIN pg_class ic ON ic.oid = ix.indexrelid \
                               JOIN pg_class tc ON tc.oid = ix.indrelid \
                               JOIN pg_namespace n ON n.oid = tc.relnamespace \
                               JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true \
                               LEFT JOIN pg_attribute a ON a.attrelid = tc.oid AND a.attnum = k.attnum \
                               WHERE n.nspname = $1 AND tc.relname = $2 AND NOT ix.indisprimary \
                               ORDER BY ic.relname, k.ord";
                let idx_rows = guard.query(idx_sql, &params).map_err(pg_err)?;
                let mut indexes: Vec<StructureIndex> = Vec::new();
                let mut index_unusable: Vec<String> = Vec::new();
                for row in &idx_rows {
                    let name: String = row.get(0);
                    let unique: bool = row.get(1);
                    let column: Option<String> = row.get(2);
                    if index_unusable.iter().any(|item| item.eq_ignore_ascii_case(&name)) {
                        continue;
                    }
                    let Some(column) = column else {
                        index_unusable.push(name.clone());
                        indexes.retain(|index| !index.name.eq_ignore_ascii_case(&name));
                        continue;
                    };
                    match indexes.iter_mut().find(|index| index.name.eq_ignore_ascii_case(&name)) {
                        Some(index) => index.columns.push(column),
                        None => indexes.push(StructureIndex { name, unique, columns: vec![column] }),
                    }
                }
                Ok(TableStructure { columns, primary_key, primary_key_name: pk_name, indexes })
            }
            Backend::Sqlite(conn) => {
                let dialect = Dialect::Sqlite;
                let guard = conn.lock().map_err(|_| "SQLite connection lock poisoned".to_string())?;
                let ns_ident = dialect.quote_ident(&ns);
                let master = format!("{ns_ident}.sqlite_master");
                let object_type: Option<String> = guard
                    .query_row(
                        &format!("SELECT type FROM {master} WHERE name = ?1 LIMIT 1"),
                        [table],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(sqlite_err)?;
                match object_type.as_deref() {
                    Some("table") => {}
                    Some("view") => {
                        return Err(format!("{ns}.{table} is a view; structure sync only supports tables"))
                    }
                    _ => return Err(format!("Table not found: {ns}.{table}")),
                }
                let create_sql: Option<String> = guard
                    .query_row(
                        &format!("SELECT sql FROM {master} WHERE type = 'table' AND name = ?1"),
                        [table],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(sqlite_err)?;
                let has_autoinc = create_sql
                    .as_deref()
                    .map(|sql| sql.to_ascii_uppercase().contains("AUTOINCREMENT"))
                    .unwrap_or(false);
                let mut stmt = guard
                    .prepare(&format!("PRAGMA {ns_ident}.table_info({})", dialect.quote_ident(table)))
                    .map_err(sqlite_err)?;
                let mapped = stmt
                    .query_map([], |row| {
                        Ok((
                            row.get::<usize, String>(1)?,
                            row.get::<usize, Option<String>>(2)?.unwrap_or_default(),
                            row.get::<usize, i64>(3)?,
                            row.get::<usize, Option<String>>(4)?,
                            row.get::<usize, i64>(5)?,
                        ))
                    })
                    .map_err(sqlite_err)?;
                let mut raw_columns = Vec::new();
                for item in mapped {
                    raw_columns.push(item.map_err(sqlite_err)?);
                }
                if raw_columns.is_empty() {
                    return Err(format!("Table not found: {ns}.{table}"));
                }
                let mut pk_columns: Vec<(i64, String)> = raw_columns
                    .iter()
                    .filter(|column| column.4 > 0)
                    .map(|column| (column.4, column.0.clone()))
                    .collect();
                pk_columns.sort_by_key(|(position, _)| *position);
                let primary_key: Vec<String> = pk_columns.into_iter().map(|(_, name)| name).collect();
                let single_integer_pk = primary_key.len() == 1
                    && raw_columns
                        .iter()
                        .find(|column| column.0.eq_ignore_ascii_case(&primary_key[0]))
                        .map(|column| column.1.trim().eq_ignore_ascii_case("integer"))
                        .unwrap_or(false);
                let columns = raw_columns
                    .into_iter()
                    .map(|(name, data_type, notnull, default_value, pk)| {
                        let is_pk = pk > 0;
                        let auto_increment = has_autoinc && single_integer_pk && is_pk;
                        StructureColumn {
                            name,
                            data_type,
                            nullable: notnull == 0,
                            default_value,
                            auto_increment,
                            primary_key: is_pk,
                        }
                    })
                    .collect();
                let mut raw_indexes: Vec<(String, bool, bool)> = Vec::new();
                {
                    let mut list_stmt = guard
                        .prepare(&format!("PRAGMA {ns_ident}.index_list({})", dialect.quote_ident(table)))
                        .map_err(sqlite_err)?;
                    let listed = list_stmt
                        .query_map([], |row| {
                            Ok((
                                row.get::<usize, String>(1)?,
                                row.get::<usize, i64>(2)? != 0,
                                row.get::<usize, String>(3)?,
                                row.get::<usize, i64>(4).unwrap_or(0) != 0,
                            ))
                        })
                        .map_err(sqlite_err)?;
                    for item in listed {
                        let (name, unique, origin, partial) = item.map_err(sqlite_err)?;
                        if origin != "c" || partial {
                            continue;
                        }
                        raw_indexes.push((name, unique, partial));
                    }
                }
                let mut indexes = Vec::new();
                for (name, unique, _) in raw_indexes {
                    let mut info_stmt = guard
                        .prepare(&format!("PRAGMA {ns_ident}.index_info({})", dialect.quote_ident(&name)))
                        .map_err(sqlite_err)?;
                    let infos = info_stmt
                        .query_map([], |row| row.get::<usize, Option<String>>(2))
                        .map_err(sqlite_err)?;
                    let mut index_columns: Vec<String> = Vec::new();
                    let mut usable = true;
                    for item in infos {
                        match item.map_err(sqlite_err)? {
                            Some(column) => index_columns.push(column),
                            None => {
                                usable = false;
                                break;
                            }
                        }
                    }
                    if usable && !index_columns.is_empty() {
                        indexes.push(StructureIndex { name, unique, columns: index_columns });
                    }
                }
                Ok(TableStructure { columns, primary_key, primary_key_name: None, indexes })
            }
        }
    }

    /// Fetch `columns` from `table`, applying an optional raw SQL WHERE fragment.
    /// Returns at most `limit` rows.
    pub fn fetch_rows(
        &self,
        namespace: &str,
        table: &str,
        columns: &[ColumnMeta],
        filter: Option<&str>,
        limit: usize,
    ) -> Result<Vec<Vec<Cell>>, String> {
        let ns = self.effective_namespace(namespace)?;
        let filter = filter.map(str::trim).filter(|value| !value.is_empty());
        let dialect = self.dialect;
        match &self.backend {
            Backend::MySql(pool) => {
                let select_list: Vec<String> = columns.iter().map(|column| dialect.quote_ident(&column.name)).collect();
                let mut sql = format!(
                    "SELECT {} FROM {}",
                    select_list.join(", "),
                    dialect.qualified(Some(&ns), table)
                );
                if let Some(condition) = filter {
                    sql.push_str(&format!(" WHERE ({condition})"));
                }
                sql.push_str(&format!(" LIMIT {limit}"));
                let (result_columns, raw_rows) = mysql_raw(pool, &sql)?;
                let mut rows = Vec::with_capacity(raw_rows.len());
                for raw in raw_rows {
                    let mut cells = Vec::with_capacity(result_columns.len());
                    for (index, value) in raw.iter().enumerate() {
                        let column = result_columns.get(index);
                        let class = columns.get(index).map(|meta| class_of(dialect, &meta.data_type, meta.unsigned)).unwrap_or(Class::Text);
                        cells.push(parse_mysql_cell(value, column, class));
                    }
                    rows.push(cells);
                }
                Ok(rows)
            }
            Backend::Postgres(client) => {
                let mut select_list = Vec::with_capacity(columns.len());
                let mut native: Vec<Option<&'static str>> = Vec::with_capacity(columns.len());
                for column in columns {
                    let udt = column.data_type.to_ascii_lowercase();
                    let kind = match udt.as_str() {
                        "int2" => Some("int2"),
                        "int4" => Some("int4"),
                        "int8" => Some("int8"),
                        "float4" => Some("float4"),
                        "float8" => Some("float8"),
                        "bool" => Some("bool"),
                        "text" | "varchar" | "bpchar" | "name" => Some("text"),
                        "bytea" => Some("bytea"),
                        _ => None,
                    };
                    let quoted = dialect.quote_ident(&column.name);
                    match kind {
                        Some(_) => select_list.push(quoted),
                        // Cast everything else (numeric, timestamps, json, uuid, arrays, enums, …) to text
                        // so one code path can decode it without driver-specific type plugins.
                        None => select_list.push(format!("{quoted}::text")),
                    }
                    native.push(kind);
                }
                let mut sql = format!(
                    "SELECT {} FROM {}",
                    select_list.join(", "),
                    dialect.qualified(Some(&ns), table)
                );
                if let Some(condition) = filter {
                    sql.push_str(&format!(" WHERE ({condition})"));
                }
                sql.push_str(&format!(" LIMIT {limit}"));
                let mut guard = client.lock().map_err(|_| "PostgreSQL connection lock poisoned".to_string())?;
                let pg_rows = guard.query(sql.as_str(), &[]).map_err(pg_err)?;
                let mut rows = Vec::with_capacity(pg_rows.len());
                for row in &pg_rows {
                    let mut cells = Vec::with_capacity(columns.len());
                    for (index, column) in columns.iter().enumerate() {
                        let cell = match native[index] {
                            Some("int2") => pg_get::<i16>(row, index)?.map(|value| Cell::Int(value as i64)),
                            Some("int4") => pg_get::<i32>(row, index)?.map(|value| Cell::Int(value as i64)),
                            Some("int8") => pg_get::<i64>(row, index)?.map(Cell::Int),
                            Some("float4") => pg_get::<f32>(row, index)?.map(|value| Cell::Float(value as f64)),
                            Some("float8") => pg_get::<f64>(row, index)?.map(Cell::Float),
                            Some("bool") => pg_get::<bool>(row, index)?.map(Cell::Bool),
                            Some("text") => pg_get::<String>(row, index)?.map(Cell::Text),
                            Some("bytea") => pg_get::<Vec<u8>>(row, index)?.map(Cell::Bytes),
                            _ => Some(match pg_get::<String>(row, index)? {
                                None => Cell::Null,
                                Some(text) => match class_of(Dialect::Postgres, &column.data_type, false) {
                                    Class::Decimal => Cell::Dec(text),
                                    Class::Date => Cell::Date(canon_date(&text)),
                                    _ => Cell::Text(text),
                                },
                            }),
                        };
                        cells.push(cell.unwrap_or(Cell::Null));
                    }
                    rows.push(cells);
                }
                Ok(rows)
            }
            Backend::Sqlite(conn) => {
                let guard = conn.lock().map_err(|_| "SQLite connection lock poisoned".to_string())?;
                let select_list: Vec<String> = columns.iter().map(|column| dialect.quote_ident(&column.name)).collect();
                let mut sql = format!(
                    "SELECT {} FROM {}",
                    select_list.join(", "),
                    dialect.qualified(Some(&ns), table)
                );
                if let Some(condition) = filter {
                    sql.push_str(&format!(" WHERE ({condition})"));
                }
                sql.push_str(&format!(" LIMIT {limit}"));
                let mut stmt = guard.prepare(&sql).map_err(sqlite_err)?;
                let column_count = stmt.column_count();
                let mut cursor = stmt.query([]).map_err(sqlite_err)?;
                let mut rows = Vec::new();
                while let Some(row) = cursor.next().map_err(sqlite_err)? {
                    let mut cells = Vec::with_capacity(column_count);
                    for index in 0..column_count {
                        let value = row.get_ref(index).map_err(sqlite_err)?;
                        let cell = match value {
                            rusqlite::types::ValueRef::Null => Cell::Null,
                            rusqlite::types::ValueRef::Integer(number) => Cell::Int(number),
                            rusqlite::types::ValueRef::Real(number) => Cell::Float(number),
                            rusqlite::types::ValueRef::Text(bytes) => Cell::Text(String::from_utf8_lossy(bytes).into_owned()),
                            rusqlite::types::ValueRef::Blob(bytes) => Cell::Bytes(bytes.to_vec()),
                        };
                        cells.push(cell);
                    }
                    rows.push(cells);
                }
                Ok(rows)
            }
        }
    }

    /// Execute statements inside one transaction. With `continue_on_error` every
    /// statement runs under its own savepoint so successful statements still commit.
    pub fn execute_statements(
        &self,
        statements: &[String],
        continue_on_error: bool,
        progress: &dyn Fn(usize, usize),
    ) -> Result<ExecOutcome, String> {
        match &self.backend {
            Backend::MySql(pool) => mysql_exec(pool, statements, continue_on_error, progress),
            Backend::Postgres(client) => {
                let mut guard = client.lock().map_err(|_| "PostgreSQL connection lock poisoned".to_string())?;
                pg_exec(&mut guard, statements, continue_on_error, progress)
            }
            Backend::Sqlite(conn) => {
                let guard = conn.lock().map_err(|_| "SQLite connection lock poisoned".to_string())?;
                sqlite_exec(&guard, statements, continue_on_error, progress)
            }
        }
    }

    /// Run an arbitrary SQL statement/query (used by the SQL console, data
    /// generation, masking and monitoring tools). Rows are capped at `max_rows`.
    pub fn run_query(&self, sql: &str, max_rows: usize) -> Result<QueryResult, String> {
        let limit = max_rows.clamp(1, 10_000);
        match &self.backend {
            Backend::MySql(pool) => {
                let mut conn = pool.get_conn().map_err(mysql_err)?;
                let mut result = conn.query_iter(sql).map_err(mysql_err)?;
                let columns: Vec<String> = result.columns().as_ref().iter().map(|c| c.name_str().to_string()).collect();
                let mut rows: Vec<Vec<Cell>> = Vec::new();
                if !columns.is_empty() {
                    for row in result.by_ref() {
                        if rows.len() >= limit {
                            break;
                        }
                        let mut row = row.map_err(mysql_err)?;
                        let mut cells = Vec::with_capacity(columns.len());
                        for index in 0..columns.len() {
                            let value: mysql::Value = row.take(index).unwrap_or(mysql::Value::NULL);
                            cells.push(mysql_value_to_cell(&value));
                        }
                        rows.push(cells);
                    }
                }
                let affected = if columns.is_empty() { result.affected_rows() } else { rows.len() as u64 };
                Ok(QueryResult { columns, rows, affected })
            }
            Backend::Postgres(client) => {
                let mut guard = client.lock().map_err(|_| "PostgreSQL connection lock poisoned".to_string())?;
                let messages = guard.simple_query(sql).map_err(pg_err)?;
                let mut columns: Vec<String> = Vec::new();
                let mut rows: Vec<Vec<Cell>> = Vec::new();
                let mut affected = 0u64;
                for message in messages {
                    match message {
                        postgres::SimpleQueryMessage::Row(row) => {
                            if columns.is_empty() {
                                columns = row.columns().iter().map(|column| column.name().to_string()).collect();
                            }
                            if rows.len() < limit {
                                let cells = (0..columns.len())
                                    .map(|index| match row.get(index) {
                                        Some(text) => Cell::Text(text.to_string()),
                                        None => Cell::Null,
                                    })
                                    .collect();
                                rows.push(cells);
                            }
                        }
                        postgres::SimpleQueryMessage::CommandComplete(count) => {
                            affected = affected.saturating_add(count);
                        }
                        _ => {}
                    }
                }
                let affected = if columns.is_empty() { affected } else { rows.len() as u64 };
                Ok(QueryResult { columns, rows, affected })
            }
            Backend::Sqlite(conn) => {
                let guard = conn.lock().map_err(|_| "SQLite connection lock poisoned".to_string())?;
                let mut stmt = guard.prepare(sql).map_err(sqlite_err)?;
                let column_count = stmt.column_count();
                if column_count > 0 {
                    let columns: Vec<String> = stmt.column_names().into_iter().map(|name| name.to_string()).collect();
                    let mut rows: Vec<Vec<Cell>> = Vec::new();
                    let mut cursor = stmt.query([]).map_err(sqlite_err)?;
                    while rows.len() < limit {
                        let Some(row) = cursor.next().map_err(sqlite_err)? else { break };
                        let mut cells = Vec::with_capacity(column_count);
                        for index in 0..column_count {
                            let value = row.get_ref(index).map_err(sqlite_err)?;
                            cells.push(match value {
                                rusqlite::types::ValueRef::Null => Cell::Null,
                                rusqlite::types::ValueRef::Integer(number) => Cell::Int(number),
                                rusqlite::types::ValueRef::Real(number) => Cell::Float(number),
                                rusqlite::types::ValueRef::Text(bytes) => {
                                    Cell::Text(String::from_utf8_lossy(bytes).into_owned())
                                }
                                rusqlite::types::ValueRef::Blob(bytes) => Cell::Bytes(bytes.to_vec()),
                            });
                        }
                        rows.push(cells);
                    }
                    Ok(QueryResult { columns, rows, affected: 0 })
                } else {
                    drop(stmt);
                    let affected = guard.execute(sql, []).map_err(sqlite_err)? as u64;
                    Ok(QueryResult { columns: Vec::new(), rows: Vec::new(), affected })
                }
            }
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Cell>>,
    pub affected: u64,
}

fn mysql_value_to_cell(value: &mysql::Value) -> Cell {
    use mysql::Value as V;
    match value {
        V::NULL => Cell::Null,
        V::Int(number) => Cell::Int(*number),
        V::UInt(number) => Cell::UInt(*number),
        V::Float(number) => Cell::Float(*number as f64),
        V::Double(number) => Cell::Float(*number),
        V::Date(year, month, day, hour, minute, second, micros) => {
            Cell::Date(format_mysql_datetime(*year, *month, *day, *hour, *minute, *second, *micros))
        }
        V::Time(negative, days, hours, minutes, seconds, micros) => {
            Cell::Date(format_mysql_time(*negative, *days, *hours, *minutes, *seconds, *micros))
        }
        V::Bytes(bytes) => Cell::Text(String::from_utf8_lossy(bytes).into_owned()),
    }
}

fn is_mysql_system_schema(name: &str) -> bool {
    matches!(name, "information_schema" | "mysql" | "performance_schema" | "sys" | "ndbinfo")
}

// ---------------------------------------------------------------------------
// MySQL helpers
// ---------------------------------------------------------------------------

fn mysql_raw(pool: &mysql::Pool, sql: &str) -> Result<(Vec<mysql::Column>, Vec<Vec<mysql::Value>>), String> {
    let mut conn = pool.get_conn().map_err(mysql_err)?;
    let mut result = conn.query_iter(sql).map_err(mysql_err)?;
    let columns: Vec<mysql::Column> = result.columns().as_ref().to_vec();
    let mut rows = Vec::new();
    for row in result.by_ref() {
        let mut row = row.map_err(mysql_err)?;
        let mut values = Vec::with_capacity(columns.len());
        for index in 0..columns.len() {
            let value: mysql::Value = row.take(index).unwrap_or(mysql::Value::NULL);
            values.push(value);
        }
        rows.push(values);
    }
    Ok((columns, rows))
}

fn mv_string(value: &mysql::Value) -> Option<String> {
    use mysql::Value as V;
    match value {
        V::NULL => None,
        V::Bytes(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
        V::Int(number) => Some(number.to_string()),
        V::UInt(number) => Some(number.to_string()),
        V::Float(number) => Some(crate::value::float_to_string(*number as f64)),
        V::Double(number) => Some(crate::value::float_to_string(*number)),
        _ => None,
    }
}

fn format_mysql_datetime(year: u16, month: u8, day: u8, hour: u8, minute: u8, second: u8, micros: u32) -> String {
    let mut out = format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02}");
    if micros > 0 {
        out.push_str(&format!(".{micros:06}"));
    }
    canon_date(&out)
}

fn format_mysql_time(negative: bool, days: u32, hours: u8, minutes: u8, seconds: u8, micros: u32) -> String {
    let total_hours = days * 24 + hours as u32;
    let mut out = format!("{}{total_hours:02}:{minutes:02}:{seconds:02}", if negative { "-" } else { "" });
    if micros > 0 {
        out.push_str(&format!(".{micros:06}"));
    }
    canon_date(&out)
}

fn parse_mysql_cell(value: &mysql::Value, column: Option<&mysql::Column>, class: Class) -> Cell {
    use mysql::Value as V;
    let type_code = column.map(|col| col.column_type() as u8).unwrap_or(253);
    let unsigned = column
        .map(|col| col.flags().contains(mysql::consts::ColumnFlags::UNSIGNED_FLAG))
        .unwrap_or(false);
    let binary_charset = column.map(|col| col.character_set() == 63).unwrap_or(false);
    match value {
        V::NULL => Cell::Null,
        V::Int(number) => Cell::Int(*number),
        V::UInt(number) => Cell::UInt(*number),
        V::Float(number) => Cell::Float(*number as f64),
        V::Double(number) => Cell::Float(*number),
        V::Date(year, month, day, hour, minute, second, micros) => {
            Cell::Date(format_mysql_datetime(*year, *month, *day, *hour, *minute, *second, *micros))
        }
        V::Time(negative, days, hours, minutes, seconds, micros) => {
            Cell::Date(format_mysql_time(*negative, *days, *hours, *minutes, *seconds, *micros))
        }
        V::Bytes(bytes) => {
            let text = String::from_utf8_lossy(bytes).into_owned();
            match type_code {
                // Integer family in the text protocol.
                1 | 2 | 3 | 8 | 9 | 13 => {
                    let parsed = if unsigned {
                        text.parse::<u64>().ok().map(Cell::UInt)
                    } else {
                        text.parse::<i64>().ok().map(Cell::Int)
                    };
                    parsed.unwrap_or(Cell::Text(text))
                }
                // FLOAT / DOUBLE.
                4 | 5 => text.parse::<f64>().map(Cell::Float).unwrap_or(Cell::Text(text)),
                // DECIMAL / NEWDECIMAL.
                0 | 246 => Cell::Dec(text),
                // DATE / DATETIME / TIMESTAMP (and their binary-protocol twins).
                7 | 10 | 12 | 14 | 17 | 18 => Cell::Date(canon_date(&text)),
                // TIME / TIME2.
                11 | 19 => Cell::Date(canon_date(&text)),
                // String family: VARCHAR, VAR_STRING, STRING, ENUM, SET, JSON.
                15 | 245 | 247 | 248 | 253 | 254 => {
                    if binary_charset {
                        match class {
                            Class::Decimal => Cell::Dec(text),
                            Class::Date => Cell::Date(canon_date(&text)),
                            _ => Cell::Bytes(bytes.clone()),
                        }
                    } else {
                        match class {
                            Class::Decimal => Cell::Dec(text),
                            Class::Date => Cell::Date(canon_date(&text)),
                            Class::Bytes => Cell::Bytes(bytes.clone()),
                            _ => Cell::Text(text),
                        }
                    }
                }
                // BLOBs, BIT and GEOMETRY types.
                _ => match class {
                    Class::Decimal => Cell::Dec(text),
                    Class::Date => Cell::Date(canon_date(&text)),
                    Class::Bytes => Cell::Bytes(bytes.clone()),
                    _ if binary_charset => Cell::Bytes(bytes.clone()),
                    _ => Cell::Text(text),
                },
            }
        }
    }
}

fn mysql_exec(
    pool: &mysql::Pool,
    statements: &[String],
    continue_on_error: bool,
    progress: &dyn Fn(usize, usize),
) -> Result<ExecOutcome, String> {
    let mut conn = pool.get_conn().map_err(mysql_err)?;
    conn.query_drop("START TRANSACTION").map_err(mysql_err)?;
    let total = statements.len();
    let mut outcome = ExecOutcome::default();
    for (index, sql) in statements.iter().enumerate() {
        let result: Result<(), String> = if continue_on_error {
            let savepoint = format!("dbxsync_sp_{index}");
            match conn.query_drop(format!("SAVEPOINT {savepoint}")) {
                Err(error) => Err(mysql_err(error)),
                Ok(()) => match conn.query_drop(sql.as_str()) {
                    Ok(()) => {
                        let _ = conn.query_drop(format!("RELEASE SAVEPOINT {savepoint}"));
                        Ok(())
                    }
                    Err(error) => {
                        let _ = conn.query_drop(format!("ROLLBACK TO SAVEPOINT {savepoint}"));
                        let _ = conn.query_drop(format!("RELEASE SAVEPOINT {savepoint}"));
                        Err(mysql_err(error))
                    }
                },
            }
        } else {
            conn.query_drop(sql.as_str()).map_err(mysql_err)
        };
        match result {
            Ok(()) => outcome.executed += 1,
            Err(message) => {
                outcome.failed += 1;
                outcome.errors.push(StmtError { index, message });
                if !continue_on_error {
                    let _ = conn.query_drop("ROLLBACK");
                    outcome.executed = 0;
                    outcome.rolled_back = true;
                    return Ok(outcome);
                }
            }
        }
        progress(index + 1, total);
    }
    if let Err(error) = conn.query_drop("COMMIT") {
        let _ = conn.query_drop("ROLLBACK");
        return Err(format!("Commit failed: {}", mysql_err(error)));
    }
    Ok(outcome)
}

// ---------------------------------------------------------------------------
// PostgreSQL helpers
// ---------------------------------------------------------------------------

fn pg_err(error: postgres::Error) -> String {
    match error.as_db_error() {
        Some(db) => format!("PostgreSQL error ({}): {}", db.code().code(), db.message()),
        None => format!("PostgreSQL error: {error}"),
    }
}

fn pg_get<'a, T>(row: &'a postgres::Row, index: usize) -> Result<Option<T>, String>
where
    T: postgres::types::FromSql<'a>,
{
    row.try_get::<usize, Option<T>>(index)
        .map_err(|error| format!("PostgreSQL column {index}: {error}"))
}

fn pg_exec(
    client: &mut postgres::Client,
    statements: &[String],
    continue_on_error: bool,
    progress: &dyn Fn(usize, usize),
) -> Result<ExecOutcome, String> {
    client.batch_execute("BEGIN").map_err(pg_err)?;
    let total = statements.len();
    let mut outcome = ExecOutcome::default();
    for (index, sql) in statements.iter().enumerate() {
        let result: Result<(), String> = if continue_on_error {
            let savepoint = format!("dbxsync_sp_{index}");
            match client.batch_execute(&format!("SAVEPOINT {savepoint}")) {
                Err(error) => Err(pg_err(error)),
                Ok(()) => match client.batch_execute(sql.as_str()) {
                    Ok(()) => {
                        let _ = client.batch_execute(&format!("RELEASE SAVEPOINT {savepoint}"));
                        Ok(())
                    }
                    Err(error) => {
                        let _ = client.batch_execute(&format!("ROLLBACK TO SAVEPOINT {savepoint}"));
                        let _ = client.batch_execute(&format!("RELEASE SAVEPOINT {savepoint}"));
                        Err(pg_err(error))
                    }
                },
            }
        } else {
            client.batch_execute(sql.as_str()).map_err(pg_err)
        };
        match result {
            Ok(()) => outcome.executed += 1,
            Err(message) => {
                outcome.failed += 1;
                outcome.errors.push(StmtError { index, message });
                if !continue_on_error {
                    let _ = client.batch_execute("ROLLBACK");
                    outcome.executed = 0;
                    outcome.rolled_back = true;
                    return Ok(outcome);
                }
            }
        }
        progress(index + 1, total);
    }
    if let Err(error) = client.batch_execute("COMMIT") {
        let _ = client.batch_execute("ROLLBACK");
        return Err(format!("Commit failed: {}", pg_err(error)));
    }
    Ok(outcome)
}

// ---------------------------------------------------------------------------
// SQLite helpers
// ---------------------------------------------------------------------------

fn sqlite_err(error: rusqlite::Error) -> String {
    format!("SQLite error: {error}")
}

fn sqlite_exec(
    conn: &rusqlite::Connection,
    statements: &[String],
    continue_on_error: bool,
    progress: &dyn Fn(usize, usize),
) -> Result<ExecOutcome, String> {
    conn.execute_batch("BEGIN IMMEDIATE").map_err(sqlite_err)?;
    let total = statements.len();
    let mut outcome = ExecOutcome::default();
    for (index, sql) in statements.iter().enumerate() {
        let result: Result<(), String> = if continue_on_error {
            let savepoint = format!("dbxsync_sp_{index}");
            match conn.execute_batch(&format!("SAVEPOINT {savepoint}")) {
                Err(error) => Err(sqlite_err(error)),
                Ok(()) => match conn.execute_batch(sql.as_str()) {
                    Ok(()) => {
                        let _ = conn.execute_batch(&format!("RELEASE SAVEPOINT {savepoint}"));
                        Ok(())
                    }
                    Err(error) => {
                        let _ = conn.execute_batch(&format!("ROLLBACK TO SAVEPOINT {savepoint}"));
                        let _ = conn.execute_batch(&format!("RELEASE SAVEPOINT {savepoint}"));
                        Err(sqlite_err(error))
                    }
                },
            }
        } else {
            conn.execute_batch(sql.as_str()).map_err(sqlite_err)
        };
        match result {
            Ok(()) => outcome.executed += 1,
            Err(message) => {
                outcome.failed += 1;
                outcome.errors.push(StmtError { index, message });
                if !continue_on_error {
                    let _ = conn.execute_batch("ROLLBACK");
                    outcome.executed = 0;
                    outcome.rolled_back = true;
                    return Ok(outcome);
                }
            }
        }
        progress(index + 1, total);
    }
    if let Err(error) = conn.execute_batch("COMMIT") {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(format!("Commit failed: {}", sqlite_err(error)));
    }
    Ok(outcome)
}
