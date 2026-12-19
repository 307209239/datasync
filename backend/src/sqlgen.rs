//! Renders the synchronization statements that are previewed by the user and
//! then executed against the target connection.

use crate::diff::{Action, DiffResult, DiffRow};
use crate::dialect::{is_plain_decimal, Dialect};
use crate::value::Cell;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TargetKind {
    Bool,
    Numeric,
    Text,
    Bytes,
    Other,
}

fn target_kind(type_name: &str) -> TargetKind {
    match type_name.to_ascii_lowercase().as_str() {
        "bool" | "boolean" => TargetKind::Bool,
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "int2" | "int4" | "int8" | "decimal"
        | "numeric" | "float" | "double" | "real" | "float4" | "float8" | "serial" | "bigserial" | "smallserial"
        | "money" | "year" => TargetKind::Numeric,
        "char" | "varchar" | "text" | "tinytext" | "mediumtext" | "longtext" | "bpchar" | "name" | "citext" | "uuid"
        | "json" | "jsonb" | "xml" | "enum" | "set" | "character varying" | "character" => TargetKind::Text,
        "bytea" | "blob" | "tinyblob" | "mediumblob" | "longblob" | "binary" | "varbinary" | "bit" => {
            TargetKind::Bytes
        }
        _ => TargetKind::Other,
    }
}

/// Render a source value as a literal for the target column, converting between
/// the common cross-engine cases (integer → text/boolean, text → numeric/bytea).
pub fn literal_for_column(dialect: Dialect, target_type: &str, cell: &Cell) -> String {
    match (target_kind(target_type), cell) {
        (_, Cell::Null) => "NULL".to_string(),
        (TargetKind::Text, Cell::Int(_) | Cell::UInt(_) | Cell::Float(_) | Cell::Dec(_)) => {
            dialect.quote_string(&cell.display())
        }
        (TargetKind::Text, Cell::Bool(value)) => dialect.quote_string(if *value { "true" } else { "false" }),
        (TargetKind::Bool, Cell::Int(value)) => dialect.sql_literal(&Cell::Bool(*value != 0)),
        (TargetKind::Bool, Cell::UInt(value)) => dialect.sql_literal(&Cell::Bool(*value != 0)),
        (TargetKind::Bool, Cell::Text(value)) => {
            let lower = value.trim().to_ascii_lowercase();
            if matches!(lower.as_str(), "1" | "t" | "true" | "yes" | "y" | "on") {
                dialect.sql_literal(&Cell::Bool(true))
            } else if matches!(lower.as_str(), "0" | "f" | "false" | "no" | "n" | "off") {
                dialect.sql_literal(&Cell::Bool(false))
            } else {
                dialect.sql_literal(cell)
            }
        }
        (TargetKind::Numeric, Cell::Text(value)) => {
            if is_plain_decimal(value) {
                value.trim().to_string()
            } else {
                dialect.quote_string(value)
            }
        }
        (TargetKind::Bytes, Cell::Text(value)) => dialect.hex_literal(value.as_bytes()),
        _ => dialect.sql_literal(cell),
    }
}

#[derive(Debug, Clone)]
pub struct Statement {
    pub row_id: usize,
    pub action: Action,
    pub key_text: String,
    pub sql: String,
}

fn where_key(diff: &DiffResult, cells: &[Cell]) -> String {
    let dialect = diff.target_dialect;
    diff.keys
        .iter()
        .map(|index| {
            let column = dialect.quote_ident(&diff.pairs[*index].target);
            match &cells[*index] {
                // Key columns with NULL values must use IS NULL or the predicate never matches.
                Cell::Null => format!("{column} IS NULL"),
                other => format!(
                    "{column} = {}",
                    literal_for_column(dialect, &diff.pairs[*index].target_type, other)
                ),
            }
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

pub fn insert_sql(diff: &DiffResult, source_cells: &[Cell]) -> String {
    let dialect = diff.target_dialect;
    let table = dialect.qualified(diff.target_namespace.as_deref(), &diff.target_table);
    let columns: Vec<String> = diff.pairs.iter().map(|pair| dialect.quote_ident(&pair.target)).collect();
    let values: Vec<String> = source_cells
        .iter()
        .enumerate()
        .map(|(index, cell)| literal_for_column(dialect, &diff.pairs[index].target_type, cell))
        .collect();
    format!("INSERT INTO {table} ({}) VALUES ({});", columns.join(", "), values.join(", "))
}

/// Render an UPDATE for a changed row. `source_cells` are the values that must
/// land in the target; unchanged and key columns are left out of the SET clause.
pub fn update_sql(diff: &DiffResult, source_cells: &[Cell], target_cells: &[Cell], changed: &[bool]) -> Option<String> {
    let dialect = diff.target_dialect;
    let table = dialect.qualified(diff.target_namespace.as_deref(), &diff.target_table);
    let mut sets: Vec<String> = Vec::new();
    for (index, pair) in diff.pairs.iter().enumerate() {
        if changed.get(index).copied().unwrap_or(false) && !diff.keys.contains(&index) {
            sets.push(format!(
                "{} = {}",
                dialect.quote_ident(&pair.target),
                literal_for_column(dialect, &pair.target_type, &source_cells[index])
            ));
        }
    }
    if sets.is_empty() {
        return None;
    }
    // The key predicate matches the existing target row (that is what identifies it).
    Some(format!("UPDATE {table} SET {} WHERE {};", sets.join(", "), where_key(diff, target_cells)))
}

pub fn delete_sql(diff: &DiffResult, target_cells: &[Cell]) -> String {
    let dialect = diff.target_dialect;
    let table = dialect.qualified(diff.target_namespace.as_deref(), &diff.target_table);
    format!("DELETE FROM {table} WHERE {};", where_key(diff, target_cells))
}

fn key_label(diff: &DiffResult, row: &DiffRow) -> String {
    let cells = match row.action {
        Action::Delete => row.tgt.as_ref(),
        _ => row.src.as_ref().or(row.tgt.as_ref()),
    };
    let Some(cells) = cells else {
        return String::new();
    };
    diff.keys
        .iter()
        .map(|index| {
            let column = match row.action {
                Action::Delete => &diff.pairs[*index].target,
                _ => &diff.pairs[*index].source,
            };
            format!("{column}={}", cells[*index].display())
        })
        .collect::<Vec<_>>()
        .join(", ")
}

pub fn build_statement(diff: &DiffResult, row: &DiffRow) -> Option<Statement> {
    let sql = match row.action {
        Action::Insert => insert_sql(diff, row.src.as_ref()?),
        Action::Update => update_sql(diff, row.src.as_ref()?, row.tgt.as_ref()?, &row.changed)?,
        Action::Delete => delete_sql(diff, row.tgt.as_ref()?),
        Action::Same => return None,
    };
    Some(Statement { row_id: row.id, action: row.action, key_text: key_label(diff, row), sql })
}

/// Selected statements ordered delete → update → insert, then by row id.
/// `limit` caps how many statements are rendered (None renders all).
pub fn selected_statements(diff: &DiffResult, limit: Option<usize>) -> Vec<Statement> {
    let mut rows: Vec<&DiffRow> = diff
        .rows
        .iter()
        .filter(|row| row.selected && row.action.is_change())
        .collect();
    rows.sort_by_key(|row| (row.action, row.id));
    if let Some(limit) = limit {
        rows.truncate(limit);
    }
    rows.into_iter().filter_map(|row| build_statement(diff, row)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::{ColumnPairInfo, Counts, DiffResult};
    use crate::dialect::Dialect;

    fn sample_diff(dialect: Dialect) -> DiffResult {
        DiffResult {
            id: "d1".into(),
            target_connection_id: "tgt".into(),
            target_dialect: dialect,
            source_namespace: Some("shop".into()),
            source_table: "users".into(),
            target_namespace: Some(if dialect == Dialect::Postgres { "public" } else { "shop" }.into()),
            target_table: "users".into(),
            pairs: vec![
                ColumnPairInfo {
                    source: "id".into(),
                    target: "id".into(),
                    source_type: "int".into(),
                    target_type: "int".into(),
                },
                ColumnPairInfo {
                    source: "name".into(),
                    target: "full_name".into(),
                    source_type: "varchar".into(),
                    target_type: "varchar".into(),
                },
                ColumnPairInfo {
                    source: "avatar".into(),
                    target: "avatar".into(),
                    source_type: "blob".into(),
                    target_type: "bytea".into(),
                },
            ],
            keys: vec![0],
            rows: vec![],
            counts: Counts::default(),
            source_rows: 0,
            target_rows: 0,
            elapsed_ms: 0,
            warnings: vec![],
        }
    }

    fn row(id: usize, action: Action, selected: bool) -> DiffRow {
        DiffRow {
            id,
            action,
            selected,
            src: Some(vec![Cell::Int(7), Cell::Text("O'Brien \\ x".into()), Cell::Bytes(vec![1, 255])]),
            tgt: Some(vec![Cell::Int(7), Cell::Text("old".into()), Cell::Bytes(vec![2])]),
            changed: vec![false, true, true],
        }
    }

    #[test]
    fn builds_insert_update_delete_mysql() {
        let diff = sample_diff(Dialect::MySql);
        let insert = build_statement(&diff, &row(1, Action::Insert, true)).unwrap();
        assert_eq!(
            insert.sql,
            "INSERT INTO `shop`.`users` (`id`, `full_name`, `avatar`) VALUES (7, 'O''Brien \\\\ x', X'01FF');"
        );
        let update = build_statement(&diff, &row(2, Action::Update, true)).unwrap();
        assert_eq!(
            update.sql,
            "UPDATE `shop`.`users` SET `full_name` = 'O''Brien \\\\ x', `avatar` = X'01FF' WHERE `id` = 7;"
        );
        assert_eq!(update.key_text, "id=7");
        let delete = build_statement(&diff, &row(3, Action::Delete, false)).unwrap();
        assert_eq!(delete.sql, "DELETE FROM `shop`.`users` WHERE `id` = 7;");
    }

    #[test]
    fn builds_postgres_variants() {
        let diff = sample_diff(Dialect::Postgres);
        let insert = build_statement(&diff, &row(1, Action::Insert, true)).unwrap();
        assert_eq!(
            insert.sql,
            "INSERT INTO \"public\".\"users\" (\"id\", \"full_name\", \"avatar\") VALUES (7, 'O''Brien \\ x', '\\x01FF'::bytea);"
        );
    }

    #[test]
    fn null_key_uses_is_null_and_same_rows_are_skipped() {
        let diff = sample_diff(Dialect::Sqlite);
        let mut delete_row = row(4, Action::Delete, true);
        delete_row.tgt = Some(vec![Cell::Null, Cell::Text("x".into()), Cell::Null]);
        let stmt = build_statement(&diff, &delete_row).unwrap();
        assert_eq!(stmt.sql, "DELETE FROM \"shop\".\"users\" WHERE \"id\" IS NULL;");
        assert!(build_statement(&diff, &row(5, Action::Same, false)).is_none());
    }

    #[test]
    fn selected_statements_orders_delete_update_insert() {
        let mut diff = sample_diff(Dialect::Sqlite);
        diff.rows = vec![
            row(0, Action::Insert, true),
            row(1, Action::Delete, true),
            row(2, Action::Update, true),
            row(3, Action::Update, false),
            row(4, Action::Same, false),
        ];
        let statements = selected_statements(&diff, None);
        let actions: Vec<Action> = statements.iter().map(|s| s.action).collect();
        assert_eq!(actions, vec![Action::Delete, Action::Update, Action::Insert]);
        assert_eq!(statements.len(), 3);
        let limited = selected_statements(&diff, Some(2));
        assert_eq!(limited.len(), 2);
        assert_eq!(limited[0].action, Action::Delete);
    }
}
