//! Structural comparison of tables and DDL generation for the target dialect.
//!
//! Scope: table existence, columns (type, nullability, default, auto-increment),
//! primary key and secondary indexes. Triggers, foreign keys, comments, table
//! options (engine / charset / collation) and partitioning are not compared.

use serde_json::{json, Value as Json};

use crate::dialect::Dialect;
use crate::driver::{StructureColumn, StructureIndex, TableStructure};

#[derive(Debug, Clone, Default)]
pub struct StructCounts {
    pub create: usize,
    pub drop: usize,
    pub modify: usize,
    pub same: usize,
}

impl StructCounts {
    pub fn to_json(&self) -> Json {
        json!({
            "create": self.create,
            "drop": self.drop,
            "modify": self.modify,
            "same": self.same,
        })
    }

    pub fn changes(&self) -> usize {
        self.create + self.drop + self.modify
    }
}

#[derive(Debug, Clone)]
pub struct StructChange {
    /// add / drop / modify
    pub action: &'static str,
    /// table / column / primaryKey / index
    pub object: &'static str,
    pub name: String,
    pub detail: String,
}

impl StructChange {
    pub fn to_json(&self) -> Json {
        json!({
            "action": self.action,
            "object": self.object,
            "name": self.name,
            "detail": self.detail,
        })
    }
}

#[derive(Debug, Clone)]
pub struct StructStatement {
    pub action: &'static str,
    pub object: &'static str,
    pub name: String,
    pub sql: String,
}

impl StructStatement {
    pub fn to_json(&self) -> Json {
        json!({
            "action": self.action,
            "object": self.object,
            "name": self.name,
            "sql": self.sql,
        })
    }
}

#[derive(Debug, Clone)]
pub struct StructureDiff {
    /// Target dialect used for generated DDL.
    pub dialect: Dialect,
    pub source: Option<TableStructure>,
    pub target: Option<TableStructure>,
    pub counts: StructCounts,
    pub changes: Vec<StructChange>,
    pub statements: Vec<StructStatement>,
    pub warnings: Vec<String>,
}

pub fn structure_json(structure: &TableStructure) -> Json {
    json!({
        "columns": structure
            .columns
            .iter()
            .map(|column| json!({
                "name": column.name,
                "dataType": column.data_type,
                "nullable": column.nullable,
                "defaultValue": column.default_value,
                "autoIncrement": column.auto_increment,
                "primaryKey": column.primary_key,
            }))
            .collect::<Vec<_>>(),
        "primaryKey": structure.primary_key,
        "indexes": structure
            .indexes
            .iter()
            .map(|index| json!({
                "name": index.name,
                "unique": index.unique,
                "columns": index.columns,
            }))
            .collect::<Vec<_>>(),
    })
}

fn collapse(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn norm_type(value: &str) -> String {
    collapse(&value.to_ascii_lowercase())
}

fn norm_default(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|text| !text.is_empty() && !text.eq_ignore_ascii_case("NULL"))
        .map(collapse)
}

fn same_names(left: &[String], right: &[String]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right.iter())
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
}

fn column_changed(source: &StructureColumn, target: &StructureColumn) -> bool {
    norm_type(&source.data_type) != norm_type(&target.data_type)
        || source.nullable != target.nullable
        || norm_default(source.default_value.as_deref()) != norm_default(target.default_value.as_deref())
        || source.auto_increment != target.auto_increment
}

fn index_changed(source: &StructureIndex, target: &StructureIndex) -> bool {
    source.unique != target.unique || !same_names(&source.columns, &target.columns)
}

fn find_column<'a>(structure: &'a TableStructure, name: &str) -> Option<&'a StructureColumn> {
    structure
        .columns
        .iter()
        .find(|column| column.name.eq_ignore_ascii_case(name))
}

fn is_numeric_type(data_type: &str) -> bool {
    let lower = data_type.to_ascii_lowercase();
    let base = lower.split('(').next().unwrap_or(&lower).split_whitespace().next().unwrap_or(&lower);
    matches!(
        base,
        "tinyint"
            | "smallint"
            | "mediumint"
            | "int"
            | "integer"
            | "bigint"
            | "decimal"
            | "numeric"
            | "float"
            | "double"
            | "real"
            | "bit"
            | "year"
            | "bool"
            | "boolean"
    )
}

fn mysql_default(data_type: &str, raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('\'')
        || trimmed.starts_with('"')
        || trimmed.starts_with('(')
        || trimmed.starts_with("b'")
        || trimmed.starts_with("0x")
        || trimmed.eq_ignore_ascii_case("CURRENT_TIMESTAMP")
        || trimmed.to_ascii_uppercase().starts_with("CURRENT_TIMESTAMP(")
        || trimmed.eq_ignore_ascii_case("CURRENT_DATE")
        || trimmed.eq_ignore_ascii_case("CURRENT_TIME")
        || trimmed.eq_ignore_ascii_case("NOW()")
        || trimmed.eq_ignore_ascii_case("TRUE")
        || trimmed.eq_ignore_ascii_case("FALSE")
        || is_numeric_type(data_type)
        || trimmed.parse::<f64>().is_ok()
    {
        trimmed.to_string()
    } else {
        Dialect::MySql.quote_string(trimmed)
    }
}

fn mysql_column_def(column: &StructureColumn) -> String {
    let mut out = format!(
        "{} {}",
        Dialect::MySql.quote_ident(&column.name),
        column.data_type
    );
    out.push_str(if column.nullable { " NULL" } else { " NOT NULL" });
    if column.auto_increment {
        out.push_str(" AUTO_INCREMENT");
    } else if let Some(default) = column.default_value.as_deref() {
        if !default.eq_ignore_ascii_case("NULL") {
            out.push_str(" DEFAULT ");
            out.push_str(&mysql_default(&column.data_type, default));
        }
    }
    out
}

fn pg_column_def(column: &StructureColumn) -> String {
    let mut out = format!(
        "{} {}",
        Dialect::Postgres.quote_ident(&column.name),
        column.data_type
    );
    if !column.nullable {
        out.push_str(" NOT NULL");
    }
    if column.auto_increment {
        out.push_str(" GENERATED BY DEFAULT AS IDENTITY");
    } else if let Some(default) = column.default_value.as_deref() {
        let normalized = norm_default(Some(default));
        if let Some(default) = normalized {
            out.push_str(" DEFAULT ");
            out.push_str(&default);
        }
    }
    out
}

fn sqlite_column_def(column: &StructureColumn, inline_pk: bool) -> String {
    let mut out = Dialect::Sqlite.quote_ident(&column.name);
    if !column.data_type.trim().is_empty() {
        out.push(' ');
        out.push_str(column.data_type.trim());
    }
    if !column.nullable {
        out.push_str(" NOT NULL");
    }
    if column.auto_increment && inline_pk {
        out.push_str(" PRIMARY KEY AUTOINCREMENT");
        return out;
    }
    if let Some(default) = column.default_value.as_deref() {
        let trimmed = default.trim();
        if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("NULL") {
            out.push_str(" DEFAULT ");
            out.push_str(trimmed);
        }
    }
    out
}

/// Build a CREATE TABLE statement for this structure using `dialect`.
/// Indexes are emitted separately (see [`add_index_sql`]).
pub fn create_table_sql(dialect: Dialect, ns: &str, table: &str, structure: &TableStructure) -> String {
    let qualified = dialect.qualified(Some(ns), table);
    let mut parts: Vec<String> = Vec::new();
    let single_pk = structure.primary_key.len() == 1;
    let inline_autoinc = dialect == Dialect::Sqlite
        && single_pk
        && structure
            .columns
            .iter()
            .find(|column| column.name.eq_ignore_ascii_case(&structure.primary_key[0]))
            .map(|column| column.auto_increment)
            .unwrap_or(false);
    for column in &structure.columns {
        let inline = inline_autoinc && column.name.eq_ignore_ascii_case(&structure.primary_key[0]);
        let def = match dialect {
            Dialect::MySql => mysql_column_def(column),
            Dialect::Postgres => pg_column_def(column),
            Dialect::Sqlite => sqlite_column_def(column, inline),
        };
        parts.push(def);
    }
    if !structure.primary_key.is_empty() && !inline_autoinc {
        let columns: Vec<String> = structure
            .primary_key
            .iter()
            .map(|name| dialect.quote_ident(name))
            .collect();
        parts.push(format!("PRIMARY KEY ({})", columns.join(", ")));
    }
    format!("CREATE TABLE {} (\n  {}\n);", qualified, parts.join(",\n  "))
}

fn add_column_sql(dialect: Dialect, ns: &str, table: &str, column: &StructureColumn) -> String {
    let qualified = dialect.qualified(Some(ns), table);
    let def = match dialect {
        Dialect::MySql => mysql_column_def(column),
        Dialect::Postgres => pg_column_def(column),
        Dialect::Sqlite => sqlite_column_def(column, false),
    };
    format!("ALTER TABLE {qualified} ADD COLUMN {def};")
}

fn drop_column_sql(dialect: Dialect, ns: &str, table: &str, column: &str) -> String {
    format!(
        "ALTER TABLE {} DROP COLUMN {};",
        dialect.qualified(Some(ns), table),
        dialect.quote_ident(column)
    )
}

fn modify_column_sql(
    dialect: Dialect,
    ns: &str,
    table: &str,
    source: &StructureColumn,
    target: &StructureColumn,
) -> Vec<String> {
    let qualified = dialect.qualified(Some(ns), table);
    let column = dialect.quote_ident(&source.name);
    match dialect {
        Dialect::MySql => vec![format!(
            "ALTER TABLE {qualified} MODIFY COLUMN {};",
            mysql_column_def(source)
        )],
        Dialect::Postgres => {
            let mut statements = Vec::new();
            if target.auto_increment && !source.auto_increment {
                statements.push(format!(
                    "ALTER TABLE {qualified} ALTER COLUMN {column} DROP IDENTITY IF EXISTS;"
                ));
            }
            if norm_type(&source.data_type) != norm_type(&target.data_type) {
                statements.push(format!(
                    "ALTER TABLE {qualified} ALTER COLUMN {column} TYPE {};",
                    source.data_type
                ));
            }
            if source.nullable != target.nullable {
                statements.push(format!(
                    "ALTER TABLE {qualified} ALTER COLUMN {column} {};",
                    if source.nullable { "DROP NOT NULL" } else { "SET NOT NULL" }
                ));
            }
            if source.auto_increment && !target.auto_increment {
                statements.push(format!(
                    "ALTER TABLE {qualified} ALTER COLUMN {column} ADD GENERATED BY DEFAULT AS IDENTITY;"
                ));
            }
            let source_default = if source.auto_increment {
                None
            } else {
                norm_default(source.default_value.as_deref())
            };
            let target_default = if target.auto_increment {
                None
            } else {
                norm_default(target.default_value.as_deref())
            };
            if source_default != target_default {
                match source_default {
                    Some(default) => statements.push(format!(
                        "ALTER TABLE {qualified} ALTER COLUMN {column} SET DEFAULT {default};"
                    )),
                    None => statements.push(format!(
                        "ALTER TABLE {qualified} ALTER COLUMN {column} DROP DEFAULT;"
                    )),
                }
            }
            statements
        }
        // SQLite column modifications require a table rebuild and never reach this
        // function; fall through to a rebuild-free best effort.
        Dialect::Sqlite => Vec::new(),
    }
}

fn drop_pk_sql(dialect: Dialect, ns: &str, table: &str, target: &TableStructure) -> Option<String> {
    let qualified = dialect.qualified(Some(ns), table);
    match dialect {
        Dialect::MySql => Some(format!("ALTER TABLE {qualified} DROP PRIMARY KEY;")),
        Dialect::Postgres => {
            let name = target
                .primary_key_name
                .clone()
                .unwrap_or_else(|| format!("{table}_pkey"));
            Some(format!(
                "ALTER TABLE {qualified} DROP CONSTRAINT {};",
                Dialect::Postgres.quote_ident(&name)
            ))
        }
        Dialect::Sqlite => None,
    }
}

fn add_pk_sql(dialect: Dialect, ns: &str, table: &str, primary_key: &[String]) -> String {
    let columns: Vec<String> = primary_key
        .iter()
        .map(|name| dialect.quote_ident(name))
        .collect();
    format!(
        "ALTER TABLE {} ADD PRIMARY KEY ({});",
        dialect.qualified(Some(ns), table),
        columns.join(", ")
    )
}

fn drop_index_sql(dialect: Dialect, ns: &str, table: &str, index: &StructureIndex) -> String {
    match dialect {
        Dialect::MySql => format!(
            "ALTER TABLE {} DROP INDEX {};",
            dialect.qualified(Some(ns), table),
            dialect.quote_ident(&index.name)
        ),
        Dialect::Postgres => format!(
            "DROP INDEX {};",
            dialect.qualified(Some(ns), &index.name)
        ),
        Dialect::Sqlite => format!(
            "DROP INDEX {};",
            dialect.qualified(Some(ns), &index.name)
        ),
    }
}

pub fn add_index_sql(dialect: Dialect, ns: &str, table: &str, index: &StructureIndex) -> String {
    let columns: Vec<String> = index
        .columns
        .iter()
        .map(|name| dialect.quote_ident(name))
        .collect();
    let unique = if index.unique { "UNIQUE " } else { "" };
    match dialect {
        Dialect::MySql => format!(
            "ALTER TABLE {} ADD {unique}INDEX {} ({});",
            dialect.qualified(Some(ns), table),
            dialect.quote_ident(&index.name),
            columns.join(", ")
        ),
        Dialect::Postgres => format!(
            "CREATE {unique}INDEX {} ON {} ({});",
            dialect.qualified(Some(ns), &index.name),
            dialect.qualified(Some(ns), table),
            columns.join(", ")
        ),
        // SQLite: the index may be schema-qualified but the table name must not be.
        Dialect::Sqlite => format!(
            "CREATE {unique}INDEX {} ON {} ({});",
            dialect.qualified(Some(ns), &index.name),
            dialect.quote_ident(table),
            columns.join(", ")
        ),
    }
}

fn sqlite_rebuild_statements(
    ns: &str,
    table: &str,
    source: &TableStructure,
    target: &StructureDiffSource<'_>,
) -> Vec<StructStatement> {
    let dialect = Dialect::Sqlite;
    let temp = format!("{table}__dbxsync_new");
    let temp_qualified = dialect.qualified(Some(ns), &temp);
    let mut statements: Vec<StructStatement> = Vec::new();
    statements.push(StructStatement {
        action: "modify",
        object: "table",
        name: table.to_string(),
        sql: format!("DROP TABLE IF EXISTS {temp_qualified};"),
    });
    statements.push(StructStatement {
        action: "modify",
        object: "table",
        name: table.to_string(),
        sql: create_table_sql(dialect, ns, &temp, source),
    });
    let shared: Vec<&StructureColumn> = source
        .columns
        .iter()
        .filter(|column| find_column(target.structure, &column.name).is_some())
        .collect();
    if !shared.is_empty() {
        let columns: Vec<String> = shared
            .iter()
            .map(|column| dialect.quote_ident(&column.name))
            .collect();
        let list = columns.join(", ");
        statements.push(StructStatement {
            action: "modify",
            object: "table",
            name: table.to_string(),
            sql: format!(
                "INSERT INTO {temp_qualified} ({list}) SELECT {list} FROM {};",
                dialect.qualified(Some(ns), table)
            ),
        });
    }
    statements.push(StructStatement {
        action: "modify",
        object: "table",
        name: table.to_string(),
        sql: format!("DROP TABLE {};", dialect.qualified(Some(ns), table)),
    });
    statements.push(StructStatement {
        action: "modify",
        object: "table",
        name: table.to_string(),
        sql: format!(
            "ALTER TABLE {temp_qualified} RENAME TO {};",
            dialect.quote_ident(table)
        ),
    });
    for index in &source.indexes {
        statements.push(StructStatement {
            action: "add",
            object: "index",
            name: index.name.clone(),
            sql: add_index_sql(dialect, ns, table, index),
        });
    }
    statements
}

struct StructureDiffSource<'a> {
    structure: &'a TableStructure,
}

fn compare_existing(
    dialect: Dialect,
    ns: &str,
    table: &str,
    source: &TableStructure,
    target: &TableStructure,
    counts: &mut StructCounts,
    changes: &mut Vec<StructChange>,
) -> Vec<StructStatement> {
    let mut drop_columns: Vec<StructureColumn> = Vec::new();
    let mut add_columns: Vec<StructureColumn> = Vec::new();
    let mut modify_columns: Vec<(StructureColumn, StructureColumn)> = Vec::new();
    for source_column in &source.columns {
        match find_column(target, &source_column.name) {
            Some(target_column) => {
                if column_changed(source_column, target_column) {
                    counts.modify += 1;
                    let detail = column_change_detail(source_column, target_column);
                    changes.push(StructChange {
                        action: "modify",
                        object: "column",
                        name: source_column.name.clone(),
                        detail,
                    });
                    modify_columns.push((source_column.clone(), target_column.clone()));
                } else {
                    counts.same += 1;
                }
            }
            None => {
                counts.create += 1;
                changes.push(StructChange {
                    action: "add",
                    object: "column",
                    name: source_column.name.clone(),
                    detail: format!("新增列 {}", column_summary(dialect, source_column)),
                });
                add_columns.push(source_column.clone());
            }
        }
    }
    for target_column in &target.columns {
        if find_column(source, &target_column.name).is_none() {
            counts.drop += 1;
            changes.push(StructChange {
                action: "drop",
                object: "column",
                name: target_column.name.clone(),
                detail: format!("删除列 {}", column_summary(dialect, target_column)),
            });
            drop_columns.push(target_column.clone());
        }
    }

    let pk_changed = !names_equal(&source.primary_key, &target.primary_key);
    if pk_changed {
        counts.modify += 1;
        changes.push(StructChange {
            action: "modify",
            object: "primaryKey",
            name: "PRIMARY".to_string(),
            detail: format!(
                "主键：({}) → ({})",
                target.primary_key.join(", "),
                source.primary_key.join(", ")
            ),
        });
    } else if !source.primary_key.is_empty() {
        counts.same += 1;
    }

    let mut removed_indexes: Vec<&StructureIndex> = Vec::new();
    let mut added_indexes: Vec<&StructureIndex> = Vec::new();
    let mut changed_indexes: Vec<(&StructureIndex, &StructureIndex)> = Vec::new();
    for target_index in &target.indexes {
        match source
            .indexes
            .iter()
            .find(|index| index.name.eq_ignore_ascii_case(&target_index.name))
        {
            None => {
                counts.drop += 1;
                removed_indexes.push(target_index);
                changes.push(StructChange {
                    action: "drop",
                    object: "index",
                    name: target_index.name.clone(),
                    detail: format!("删除索引 {}", index_summary(target_index)),
                });
            }
            Some(source_index) => {
                if index_changed(source_index, target_index) {
                    counts.modify += 1;
                    changed_indexes.push((source_index, target_index));
                    changes.push(StructChange {
                        action: "modify",
                        object: "index",
                        name: source_index.name.clone(),
                        detail: format!(
                            "索引：{} → {}",
                            index_summary(target_index),
                            index_summary(source_index)
                        ),
                    });
                } else {
                    counts.same += 1;
                }
            }
        }
    }
    for source_index in &source.indexes {
        if target
            .indexes
            .iter()
            .any(|index| index.name.eq_ignore_ascii_case(&source_index.name))
        {
            continue;
        }
        counts.create += 1;
        added_indexes.push(source_index);
        changes.push(StructChange {
            action: "add",
            object: "index",
            name: source_index.name.clone(),
            detail: format!("新增索引 {}", index_summary(source_index)),
        });
    }

    if dialect == Dialect::Sqlite {
        let sqlite_rebuild = !modify_columns.is_empty()
            || pk_changed
            || add_columns
                .iter()
                .any(|column| source.primary_key.iter().any(|name| name.eq_ignore_ascii_case(&column.name)));
        if sqlite_rebuild {
            let helper = StructureDiffSource { structure: target };
            return sqlite_rebuild_statements(ns, table, source, &helper);
        }
        let mut statements = Vec::new();
        for index in &removed_indexes {
            statements.push(StructStatement {
                action: "drop",
                object: "index",
                name: index.name.clone(),
                sql: drop_index_sql(dialect, ns, table, index),
            });
        }
        for (_, target_index) in &changed_indexes {
            statements.push(StructStatement {
                action: "drop",
                object: "index",
                name: target_index.name.clone(),
                sql: drop_index_sql(dialect, ns, table, target_index),
            });
        }
        for column in &drop_columns {
            statements.push(StructStatement {
                action: "drop",
                object: "column",
                name: column.name.clone(),
                sql: drop_column_sql(dialect, ns, table, &column.name),
            });
        }
        for column in &add_columns {
            statements.push(StructStatement {
                action: "add",
                object: "column",
                name: column.name.clone(),
                sql: add_column_sql(dialect, ns, table, column),
            });
        }
        for (source_index, target_index) in &changed_indexes {
            let _ = target_index;
            statements.push(StructStatement {
                action: "modify",
                object: "index",
                name: source_index.name.clone(),
                sql: add_index_sql(dialect, ns, table, source_index),
            });
        }
        for index in &added_indexes {
            statements.push(StructStatement {
                action: "add",
                object: "index",
                name: index.name.clone(),
                sql: add_index_sql(dialect, ns, table, index),
            });
        }
        return statements;
    }

    // MySQL / PostgreSQL: sequential ALTER / DROP / CREATE statements.
    let mut statements = Vec::new();
    for index in &removed_indexes {
        statements.push(StructStatement {
            action: "drop",
            object: "index",
            name: index.name.clone(),
            sql: drop_index_sql(dialect, ns, table, index),
        });
    }
    for (_, target_index) in &changed_indexes {
        statements.push(StructStatement {
            action: "drop",
            object: "index",
            name: target_index.name.clone(),
            sql: drop_index_sql(dialect, ns, table, target_index),
        });
    }
    if pk_changed && !target.primary_key.is_empty() {
        if let Some(sql) = drop_pk_sql(dialect, ns, table, target) {
            statements.push(StructStatement {
                action: "modify",
                object: "primaryKey",
                name: "PRIMARY".to_string(),
                sql,
            });
        }
    }
    for column in &drop_columns {
        statements.push(StructStatement {
            action: "drop",
            object: "column",
            name: column.name.clone(),
            sql: drop_column_sql(dialect, ns, table, &column.name),
        });
    }
    for column in &add_columns {
        statements.push(StructStatement {
            action: "add",
            object: "column",
            name: column.name.clone(),
            sql: add_column_sql(dialect, ns, table, column),
        });
    }
    for (source_column, target_column) in &modify_columns {
        for sql in modify_column_sql(dialect, ns, table, source_column, target_column) {
            statements.push(StructStatement {
                action: "modify",
                object: "column",
                name: source_column.name.clone(),
                sql,
            });
        }
    }
    if pk_changed && !source.primary_key.is_empty() {
        statements.push(StructStatement {
            action: "modify",
            object: "primaryKey",
            name: "PRIMARY".to_string(),
            sql: add_pk_sql(dialect, ns, table, &source.primary_key),
        });
    }
    for (source_index, _) in &changed_indexes {
        statements.push(StructStatement {
            action: "modify",
            object: "index",
            name: source_index.name.clone(),
            sql: add_index_sql(dialect, ns, table, source_index),
        });
    }
    for index in &added_indexes {
        statements.push(StructStatement {
            action: "add",
            object: "index",
            name: index.name.clone(),
            sql: add_index_sql(dialect, ns, table, index),
        });
    }
    statements
}

fn names_equal(left: &[String], right: &[String]) -> bool {
    same_names(left, right)
}

fn column_summary(_dialect: Dialect, column: &StructureColumn) -> String {
    let mut out = format!("{} {}", column.name, column.data_type);
    if !column.nullable {
        out.push_str(" NOT NULL");
    }
    if column.auto_increment {
        out.push_str(" AUTO_INCREMENT");
    }
    if let Some(default) = column.default_value.as_deref() {
        if let Some(default) = norm_default(Some(default)) {
            out.push_str(&format!(" DEFAULT {default}"));
        }
    }
    if _dialect == Dialect::Sqlite && column.primary_key {
        out.push_str(" [PK]");
    }
    out
}

fn index_summary(index: &StructureIndex) -> String {
    format!(
        "{} ({}) ({})",
        index.name,
        if index.unique { "UNIQUE" } else { "NON-UNIQUE" },
        index.columns.join(", ")
    )
}

fn column_change_detail(
    source: &StructureColumn,
    target: &StructureColumn,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if norm_type(&source.data_type) != norm_type(&target.data_type) {
        parts.push(format!("类型 {} → {}", target.data_type, source.data_type));
    }
    if source.nullable != target.nullable {
        parts.push(if source.nullable {
            "改为允许 NULL".to_string()
        } else {
            "改为 NOT NULL".to_string()
        });
    }
    let source_default = norm_default(source.default_value.as_deref());
    let target_default = norm_default(target.default_value.as_deref());
    if source_default != target_default && !(source.auto_increment || target.auto_increment) {
        parts.push(format!(
            "默认值 {} → {}",
            target_default.unwrap_or_else(|| "(无)".to_string()),
            source_default.unwrap_or_else(|| "(无)".to_string())
        ));
    }
    if source.auto_increment != target.auto_increment {
        parts.push(if source.auto_increment {
            "启用自增".to_string()
        } else {
            "取消自增".to_string()
        });
    }
    if parts.is_empty() {
        parts.push("列定义变化".to_string());
    }
    format!("{}：{}", source.name, parts.join("，"))
}

/// Compare a source table structure against the target structure (both are the
/// same table name inside target namespace `ns`). `None` means the table does
/// not exist on that side.
pub fn compare(
    dialect: Dialect,
    ns: &str,
    table: &str,
    source: Option<&TableStructure>,
    target: Option<&TableStructure>,
) -> Result<StructureDiff, String> {
    match (source, target) {
        (None, None) => Err(format!("Table not found: {ns}.{table}")),
        (Some(source), None) => {
            let counts = StructCounts { create: 1, drop: 0, modify: 0, same: 0 };
            let changes = vec![StructChange {
                action: "add",
                object: "table",
                name: table.to_string(),
                detail: format!(
                    "新建表（{} 列，{} 个索引）",
                    source.columns.len(),
                    source.indexes.len()
                ),
            }];
            let mut statements = vec![StructStatement {
                action: "add",
                object: "table",
                name: table.to_string(),
                sql: create_table_sql(dialect, ns, table, source),
            }];
            for index in &source.indexes {
                statements.push(StructStatement {
                    action: "add",
                    object: "index",
                    name: index.name.clone(),
                    sql: add_index_sql(dialect, ns, table, index),
                });
            }
            let mut warnings = default_warnings(dialect);
            if source
                .columns
                .iter()
                .any(|column| column.auto_increment && !column.data_type.to_ascii_lowercase().contains("int"))
            {
                warnings.push("自增列使用了非整数类型，请确认目标数据库支持".to_string());
            }
            Ok(StructureDiff {
                dialect,
                source: Some(source.clone()),
                target: None,
                counts,
                changes,
                statements,
                warnings,
            })
        }
        (None, Some(target)) => {
            let counts = StructCounts { create: 0, drop: 1, modify: 0, same: 0 };
            let changes = vec![StructChange {
                action: "drop",
                object: "table",
                name: table.to_string(),
                detail: "删除目标表（源库中不存在该表）".to_string(),
            }];
            let statements = vec![StructStatement {
                action: "drop",
                object: "table",
                name: table.to_string(),
                sql: format!("DROP TABLE {};", dialect.qualified(Some(ns), table)),
            }];
            Ok(StructureDiff {
                dialect,
                source: None,
                target: Some(target.clone()),
                counts,
                changes,
                statements,
                warnings: default_warnings(dialect),
            })
        }
        (Some(source), Some(target)) => {
            let mut counts = StructCounts::default();
            let mut changes = Vec::new();
            let statements =
                compare_existing(dialect, ns, table, source, target, &mut counts, &mut changes);
            let mut warnings = default_warnings(dialect);
            if dialect == Dialect::Sqlite
                && statements
                    .iter()
                    .any(|statement| statement.sql.starts_with("DROP TABLE IF EXISTS"))
            {
                warnings.push(
                    "SQLite 修改列定义或主键需要重建表：脚本会创建临时表、复制数据、删除旧表并重命名，请先备份目标数据".to_string(),
                );
            }
            if dialect == Dialect::Sqlite
                && statements.iter().any(|statement| {
                    statement.sql.starts_with("ALTER TABLE")
                        && statement.sql.contains("ADD COLUMN")
                        && statement.sql.contains("NOT NULL")
                        && !statement.sql.contains("DEFAULT")
                })
            {
                warnings.push(
                    "SQLite 要求新增 NOT NULL 列必须提供默认值，否则执行会失败".to_string(),
                );
            }
            Ok(StructureDiff {
                dialect,
                source: Some(source.clone()),
                target: Some(target.clone()),
                counts,
                changes,
                statements,
                warnings,
            })
        }
    }
}

fn default_warnings(dialect: Dialect) -> Vec<String> {
    match dialect {
        Dialect::MySql => vec![
            "结构同步仅比较列、主键与索引；不比较外键、触发器、注释、存储引擎、字符集与排序规则".to_string(),
        ],
        Dialect::Postgres => vec![
            "结构同步仅比较列、主键与索引；不比较外键、触发器、注释、权限与分区".to_string(),
        ],
        Dialect::Sqlite => vec![
            "结构同步仅比较列、主键与普通索引；不比较外键、触发器、视图、CHECK 约束与部分索引".to_string(),
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, data_type: &str, nullable: bool, default: Option<&str>) -> StructureColumn {
        StructureColumn {
            name: name.to_string(),
            data_type: data_type.to_string(),
            nullable,
            default_value: default.map(str::to_string),
            auto_increment: false,
            primary_key: false,
        }
    }

    fn idx(name: &str, unique: bool, columns: &[&str]) -> StructureIndex {
        StructureIndex {
            name: name.to_string(),
            unique,
            columns: columns.iter().map(|column| column.to_string()).collect(),
        }
    }

    fn users(pk: &[&str]) -> TableStructure {
        let mut columns = vec![
            col("id", "INTEGER", false, None),
            col("name", "TEXT", true, None),
            col("email", "TEXT", false, None),
        ];
        for column in &mut columns {
            column.primary_key = pk.iter().any(|name| name.eq_ignore_ascii_case(&column.name));
        }
        TableStructure {
            columns,
            primary_key: pk.iter().map(|name| name.to_string()).collect(),
            primary_key_name: None,
            indexes: vec![idx("idx_users_name", false, &["name"])],
        }
    }

    fn sqls(diff: &StructureDiff) -> Vec<String> {
        diff.statements.iter().map(|statement| statement.sql.clone()).collect()
    }

    #[test]
    fn creates_missing_table_and_indexes() {
        let source = users(&["id"]);
        let diff = compare(Dialect::Sqlite, "main", "users", Some(&source), None).unwrap();
        assert_eq!(diff.counts.create, 1);
        let statements = sqls(&diff);
        assert!(statements[0].starts_with("CREATE TABLE \"main\".\"users\""));
        assert!(statements.iter().any(|sql| sql.contains("PRIMARY KEY (\"id\")")));
        assert!(statements.iter().any(|sql| sql.contains("CREATE INDEX \"main\".\"idx_users_name\"")));
    }

    #[test]
    fn drops_table_missing_in_source() {
        let target = users(&["id"]);
        let diff = compare(Dialect::Sqlite, "main", "users", None, Some(&target)).unwrap();
        assert_eq!(diff.counts.drop, 1);
        assert_eq!(sqls(&diff), vec!["DROP TABLE \"main\".\"users\";"]);
    }

    #[test]
    fn identical_tables_have_no_changes() {
        let structure = users(&["id"]);
        let diff = compare(
            Dialect::Sqlite,
            "main",
            "users",
            Some(&structure),
            Some(&structure),
        )
        .unwrap();
        assert_eq!(diff.counts.changes(), 0);
        assert!(diff.statements.is_empty());
        assert_eq!(diff.counts.same, 5);
    }

    #[test]
    fn sqlite_alters_columns_and_indexes_without_rebuild() {
        let mut source = users(&["id"]);
        source.columns.push(col("phone", "TEXT", true, None));
        source.indexes.push(idx("idx_users_phone", false, &["phone"]));
        let mut target = users(&["id"]);
        target.columns.push(col("legacy", "TEXT", true, None));
        target.indexes.clear();
        let diff = compare(Dialect::Sqlite, "main", "users", Some(&source), Some(&target)).unwrap();
        let statements = sqls(&diff);
        assert!(statements.iter().any(|sql| sql.contains("ADD COLUMN \"phone\"")));
        assert!(statements.iter().any(|sql| sql.contains("DROP COLUMN \"legacy\"")));
        assert!(statements.iter().any(|sql| sql.contains("CREATE INDEX \"main\".\"idx_users_phone\"")));
        assert!(statements.iter().any(|sql| sql.contains("CREATE INDEX \"main\".\"idx_users_name\"")));
        assert!(!statements.iter().any(|sql| sql.contains("__dbxsync_new")));
        assert_eq!(diff.counts.create, 3);
        assert_eq!(diff.counts.drop, 1);
        assert_eq!(diff.counts.modify, 0);
    }

    #[test]
    fn sqlite_rebuilds_when_column_definition_changes() {
        let mut source = users(&["id"]);
        source.columns[1].data_type = "TEXT".to_string();
        source.columns[1].nullable = false;
        source.columns[1].default_value = Some("'n/a'".to_string());
        let target = users(&["id"]);
        let diff = compare(Dialect::Sqlite, "main", "users", Some(&source), Some(&target)).unwrap();
        assert_eq!(diff.counts.modify, 1);
        let statements = sqls(&diff);
        assert!(statements[0].contains("DROP TABLE IF EXISTS \"main\".\"users__dbxsync_new\""));
        assert!(statements.iter().any(|sql| sql.contains("CREATE TABLE \"main\".\"users__dbxsync_new\"")));
        assert!(statements.iter().any(|sql| sql.starts_with("INSERT INTO")));
        assert!(statements.iter().any(|sql| sql == "DROP TABLE \"main\".\"users\";"));
        assert!(statements.iter().any(|sql| sql.contains("RENAME TO \"users\"")));
        assert!(statements.iter().any(|sql| sql.contains("CREATE INDEX \"main\".\"idx_users_name\" ON \"users\"")));
    }

    #[test]
    fn mysql_generates_alter_statements() {
        let mut source = users(&["id"]);
        source.columns[1].data_type = "varchar(120)".to_string();
        source.columns[1].nullable = false;
        source.columns[1].default_value = Some("anon".to_string());
        source.columns.push(col("age", "int", true, Some("0")));
        source.indexes.push(idx("ux_email", true, &["email"]));
        let mut target = users(&["id"]);
        target.columns.push(col("legacy", "int", true, None));
        target.indexes.push(idx("ix_legacy", false, &["legacy"]));
        let diff = compare(Dialect::MySql, "app", "users", Some(&source), Some(&target)).unwrap();
        let statements = sqls(&diff);
        assert!(statements.contains(&"ALTER TABLE `app`.`users` DROP INDEX `ix_legacy`;".to_string()));
        assert!(statements.iter().any(|sql| sql == "ALTER TABLE `app`.`users` DROP COLUMN `legacy`;"));
        assert!(statements.iter().any(|sql| sql == "ALTER TABLE `app`.`users` ADD COLUMN `age` int NULL DEFAULT 0;"));
        assert!(statements.iter().any(|sql| sql.contains("MODIFY COLUMN `name` varchar(120) NOT NULL DEFAULT 'anon'")));
        assert!(statements.iter().any(|sql| sql.contains("ADD UNIQUE INDEX `ux_email` (`email`)")));
        assert_eq!(diff.counts.create, 2);
        assert_eq!(diff.counts.drop, 2);
        assert_eq!(diff.counts.modify, 1);
    }

    #[test]
    fn postgres_generates_align_column_and_pk_statements() {
        let mut source = users(&["id", "email"]);
        source.columns[2].data_type = "character varying(120)".to_string();
        source.columns[2].default_value = Some("'unknown'::character varying".to_string());
        let mut target = users(&["id"]);
        target.primary_key_name = Some("users_pkey".to_string());
        let diff = compare(Dialect::Postgres, "public", "users", Some(&source), Some(&target)).unwrap();
        let statements = sqls(&diff);
        assert!(statements.contains(&"ALTER TABLE \"public\".\"users\" DROP CONSTRAINT \"users_pkey\";".to_string()));
        assert!(statements.iter().any(|sql| sql == "ALTER TABLE \"public\".\"users\" ALTER COLUMN \"email\" TYPE character varying(120);"));
        assert!(statements.iter().any(|sql| sql == "ALTER TABLE \"public\".\"users\" ALTER COLUMN \"email\" SET DEFAULT 'unknown'::character varying;"));
        assert!(statements.contains(&"ALTER TABLE \"public\".\"users\" ADD PRIMARY KEY (\"id\", \"email\");".to_string()));
        assert_eq!(statements.len(), 4);
    }

    #[test]
    fn default_normalization_ignores_null_keyword() {
        let mut source = users(&["id"]);
        source.columns[1].default_value = Some("NULL".to_string());
        let target = users(&["id"]);
        let diff = compare(Dialect::Sqlite, "main", "users", Some(&source), Some(&target)).unwrap();
        assert_eq!(diff.counts.changes(), 0);
    }
}
