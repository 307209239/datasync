//! Data comparison engine: matches rows by key, classifies them and keeps the
//! full result in memory so the workbench UI can page through it and toggle the
//! selection without moving the whole table across the RPC bridge.

use std::collections::HashMap;

use serde_json::{json, Value as Json};

use crate::dialect::Dialect;
use crate::value::{cells_equal, key_repr, Cell, CompareRules};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Action {
    // Order matters: the generated script runs deletes first, then updates and inserts.
    Delete,
    Update,
    Insert,
    Same,
}

impl Action {
    pub fn as_str(&self) -> &'static str {
        match self {
            Action::Delete => "delete",
            Action::Update => "update",
            Action::Insert => "insert",
            Action::Same => "same",
        }
    }

    pub fn parse(value: &str) -> Option<Action> {
        match value {
            "delete" => Some(Action::Delete),
            "update" => Some(Action::Update),
            "insert" => Some(Action::Insert),
            "same" => Some(Action::Same),
            _ => None,
        }
    }

    pub fn is_change(&self) -> bool {
        !matches!(self, Action::Same)
    }
}

#[derive(Debug, Clone, Default)]
pub struct Counts {
    pub insert: usize,
    pub update: usize,
    pub delete: usize,
    pub same: usize,
}

impl Counts {
    pub fn total(&self) -> usize {
        self.insert + self.update + self.delete + self.same
    }

    pub fn to_json(&self) -> Json {
        json!({
            "insert": self.insert,
            "update": self.update,
            "delete": self.delete,
            "same": self.same,
            "total": self.total(),
            "changed": self.insert + self.update + self.delete,
        })
    }
}

#[derive(Debug, Clone)]
pub struct ColumnPairInfo {
    pub source: String,
    pub target: String,
    pub source_type: String,
    pub target_type: String,
}

#[derive(Debug, Clone)]
pub struct DiffRow {
    pub id: usize,
    pub action: Action,
    pub selected: bool,
    /// Source-side values aligned with `DiffResult::pairs` (None for deletes).
    pub src: Option<Vec<Cell>>,
    /// Target-side values aligned with `DiffResult::pairs` (None for inserts).
    pub tgt: Option<Vec<Cell>>,
    /// Per-column difference flags (only meaningful when both sides exist).
    pub changed: Vec<bool>,
}

pub struct CompareData {
    pub pairs: Vec<ColumnPairInfo>,
    pub keys: Vec<usize>,
    pub rules: CompareRules,
    pub source_rows: Vec<Vec<Cell>>,
    pub target_rows: Vec<Vec<Cell>>,
}

#[derive(Debug)]
pub struct CompareOutput {
    pub rows: Vec<DiffRow>,
    pub counts: Counts,
}

fn key_of(row: &[Cell], keys: &[usize]) -> String {
    let cells: Vec<Cell> = keys.iter().map(|index| row[*index].clone()).collect();
    key_repr(&cells)
}

fn key_text(row: &[Cell], keys: &[usize], pairs: &[ColumnPairInfo]) -> String {
    keys.iter()
        .map(|index| {
            let cell = &row[*index];
            let value = match cell {
                Cell::Null => "NULL".to_string(),
                _ => format!("'{}'", cell.display()),
            };
            format!("{}={}", pairs[*index].source, value)
        })
        .collect::<Vec<_>>()
        .join(", ")
}

pub fn compare(data: CompareData) -> Result<CompareOutput, String> {
    let CompareData { pairs, keys, rules, source_rows, target_rows } = data;
    let mut target_map: HashMap<String, usize> = HashMap::with_capacity(target_rows.len());
    for (index, row) in target_rows.iter().enumerate() {
        let repr = key_of(row, &keys);
        if target_map.contains_key(&repr) {
            return Err(format!(
                "The match key is not unique: duplicate key ({}) in the target table. Pick a different key or add a filter.",
                key_text(row, &keys, &pairs)
            ));
        }
        target_map.insert(repr, index);
    }

    let mut seen_source: HashMap<String, usize> = HashMap::with_capacity(source_rows.len());
    for row in &source_rows {
        let repr = key_of(row, &keys);
        if seen_source.insert(repr, 1).is_some() {
            return Err(format!(
                "The match key is not unique: duplicate key ({}) in the source table. Pick a different key or add a filter.",
                key_text(row, &keys, &pairs)
            ));
        }
    }

    let mut target_slots: Vec<Option<Vec<Cell>>> = target_rows.into_iter().map(Some).collect();
    let mut rows: Vec<DiffRow> = Vec::with_capacity(source_rows.len() + target_slots.len());
    let mut counts = Counts::default();
    let mut next_id = 0usize;
    let is_key: Vec<bool> = (0..pairs.len()).map(|index| keys.contains(&index)).collect();

    for source_row in source_rows {
        let repr = key_of(&source_row, &keys);
        let row_id = next_id;
        next_id += 1;
        if let Some(&target_index) = target_map.get(&repr) {
            if let Some(target_row) = target_slots[target_index].take() {
                let mut changed = vec![false; pairs.len()];
                let mut different = false;
                for index in 0..pairs.len() {
                    let cell_differs = !cells_equal(&source_row[index], &target_row[index], &rules);
                    changed[index] = cell_differs;
                    if cell_differs && !is_key[index] {
                        different = true;
                    }
                }
                let action = if different { Action::Update } else { Action::Same };
                match action {
                    Action::Update => counts.update += 1,
                    _ => counts.same += 1,
                }
                rows.push(DiffRow {
                    id: row_id,
                    action,
                    selected: matches!(action, Action::Update),
                    src: Some(source_row),
                    tgt: Some(target_row),
                    changed,
                });
            }
        } else {
            counts.insert += 1;
            rows.push(DiffRow {
                id: row_id,
                action: Action::Insert,
                selected: true,
                src: Some(source_row),
                tgt: None,
                changed: Vec::new(),
            });
        }
    }

    for slot in target_slots.into_iter().flatten() {
        counts.delete += 1;
        rows.push(DiffRow {
            id: next_id,
            action: Action::Delete,
            // Deletes are opt-in: the user decides whether missing rows should be removed.
            selected: false,
            src: None,
            tgt: Some(slot),
            changed: Vec::new(),
        });
        next_id += 1;
    }

    Ok(CompareOutput { rows, counts })
}

pub struct DiffResult {
    pub id: String,
    pub target_connection_id: String,
    pub target_dialect: Dialect,
    pub source_namespace: Option<String>,
    pub source_table: String,
    pub target_namespace: Option<String>,
    pub target_table: String,
    pub pairs: Vec<ColumnPairInfo>,
    pub keys: Vec<usize>,
    pub rows: Vec<DiffRow>,
    pub counts: Counts,
    pub source_rows: usize,
    pub target_rows: usize,
    pub elapsed_ms: u64,
    pub warnings: Vec<String>,
}

impl DiffResult {
    pub fn selected_changes(&self) -> usize {
        self.rows.iter().filter(|row| row.selected && row.action.is_change()).count()
    }

    /// Number of selected statements per action, for the confirmation dialog.
    pub fn selected_by_action(&self) -> Json {
        let (mut insert, mut update, mut delete) = (0usize, 0usize, 0usize);
        for row in &self.rows {
            if !row.selected {
                continue;
            }
            match row.action {
                Action::Insert => insert += 1,
                Action::Update => update += 1,
                Action::Delete => delete += 1,
                Action::Same => {}
            }
        }
        json!({
            "insert": insert,
            "update": update,
            "delete": delete,
            "total": insert + update + delete,
        })
    }

    pub fn filter_matches(&self, row: &DiffRow, filter: &str) -> bool {
        match filter {
            "" | "all" => true,
            "diff" => row.action.is_change(),
            "selected" => row.selected,
            other => Action::parse(other).map(|action| row.action == action).unwrap_or(true),
        }
    }

    pub fn page(&self, filter: &str, offset: usize, limit: usize) -> (Vec<Json>, usize) {
        let matching: Vec<&DiffRow> = self.rows.iter().filter(|row| self.filter_matches(row, filter)).collect();
        let total = matching.len();
        let rows = matching
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|row| self.row_json(row))
            .collect();
        (rows, total)
    }

    pub fn row_json(&self, row: &DiffRow) -> Json {
        let cells: Vec<Json> = (0..self.pairs.len())
            .map(|index| {
                let s = row.src.as_ref().map(|values| values[index].to_json());
                let t = row.tgt.as_ref().map(|values| values[index].to_json());
                json!({
                    "s": s,
                    "t": t,
                    "changed": row.changed.get(index).copied().unwrap_or(false),
                })
            })
            .collect();
        json!({
            "id": row.id,
            "action": row.action.as_str(),
            "selected": row.selected,
            "cells": cells,
        })
    }

    pub fn summary_json(&self) -> Json {
        let columns: Vec<Json> = self
            .pairs
            .iter()
            .enumerate()
            .map(|(index, pair)| {
                json!({
                    "source": pair.source,
                    "target": pair.target,
                    "sourceType": pair.source_type,
                    "targetType": pair.target_type,
                    "key": self.keys.contains(&index),
                })
            })
            .collect();
        json!({
            "diffId": self.id,
            "counts": self.counts.to_json(),
            "selectedCount": self.selected_changes(),
            "selectedByAction": self.selected_by_action(),
            "sourceRows": self.source_rows,
            "targetRows": self.target_rows,
            "elapsedMs": self.elapsed_ms,
            "columns": columns,
            "keyIndexes": self.keys,
            "sourceTable": { "namespace": self.source_namespace, "table": self.source_table },
            "targetTable": { "namespace": self.target_namespace, "table": self.target_table },
            "warnings": self.warnings,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(source: &str, target: &str) -> ColumnPairInfo {
        ColumnPairInfo {
            source: source.to_string(),
            target: target.to_string(),
            source_type: "text".to_string(),
            target_type: "text".to_string(),
        }
    }

    fn rows(rows: Vec<Vec<Cell>>) -> CompareOutput {
        compare(CompareData {
            pairs: vec![pair("id", "id"), pair("name", "name"), pair("note", "note")],
            keys: vec![0],
            rules: CompareRules::default(),
            source_rows: rows,
            target_rows: vec![],
        })
        .unwrap()
    }

    #[test]
    fn classifies_insert_update_delete_and_same() {
        let source = vec![
            vec![Cell::Int(1), Cell::Text("a".into()), Cell::Text("same".into())],
            vec![Cell::Int(2), Cell::Text("b2".into()), Cell::Text("changed".into())],
            vec![Cell::Int(3), Cell::Text("c".into()), Cell::Text("new".into())],
        ];
        let target = vec![
            vec![Cell::Int(1), Cell::Text("a".into()), Cell::Text("same".into())],
            vec![Cell::Int(2), Cell::Text("b".into()), Cell::Text("changed".into())],
            vec![Cell::Int(4), Cell::Text("d".into()), Cell::Text("gone".into())],
        ];
        let out = compare(CompareData {
            pairs: vec![pair("id", "id"), pair("name", "name"), pair("note", "note")],
            keys: vec![0],
            rules: CompareRules::default(),
            source_rows: source,
            target_rows: target,
        })
        .unwrap();
        assert_eq!(out.counts.insert, 1);
        assert_eq!(out.counts.update, 1);
        assert_eq!(out.counts.delete, 1);
        assert_eq!(out.counts.same, 1);
        let by_action = |action: Action| out.rows.iter().filter(|row| row.action == action).collect::<Vec<_>>();
        let update = by_action(Action::Update);
        assert_eq!(update.len(), 1);
        assert_eq!(update[0].changed, vec![false, true, false]);
        assert!(update[0].selected);
        assert!(by_action(Action::Insert)[0].selected);
        assert!(!by_action(Action::Delete)[0].selected);
        assert!(!by_action(Action::Same)[0].selected);
    }

    #[test]
    fn duplicate_keys_are_rejected() {
        let duplicate = vec![vec![Cell::Int(1), Cell::Text("a".into()), Cell::Text("x".into())]; 2];
        let error = compare(CompareData {
            pairs: vec![pair("id", "id"), pair("name", "name"), pair("note", "note")],
            keys: vec![0],
            rules: CompareRules::default(),
            source_rows: duplicate,
            target_rows: vec![],
        })
        .unwrap_err();
        assert!(error.contains("not unique"));
        assert!(error.contains("id='1'"));
    }

    #[test]
    fn comparison_rules_change_the_result() {
        let source = vec![vec![Cell::Int(1), Cell::Text("Alice ".into()), Cell::Text("x".into())]];
        let target = vec![vec![Cell::Int(1), Cell::Text("alice".into()), Cell::Text("x".into())]];
        let strict = compare(CompareData {
            pairs: vec![pair("id", "id"), pair("name", "name"), pair("note", "note")],
            keys: vec![0],
            rules: CompareRules::default(),
            source_rows: source.clone(),
            target_rows: target.clone(),
        })
        .unwrap();
        assert_eq!(strict.counts.update, 1);
        let loose = compare(CompareData {
            pairs: vec![pair("id", "id"), pair("name", "name"), pair("note", "note")],
            keys: vec![0],
            rules: CompareRules { trim_spaces: true, ignore_case: true, null_equals_empty: false },
            source_rows: source,
            target_rows: target,
        })
        .unwrap();
        assert_eq!(loose.counts.update, 0);
        assert_eq!(loose.counts.same, 1);
    }

    #[test]
    fn empty_tables_compare_cleanly() {
        let out = rows(vec![]);
        assert_eq!(out.counts.total(), 0);
    }
}
