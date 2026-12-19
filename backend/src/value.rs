//! Canonical cell values used by the diff engine, the JSON bridge and SQL generation.
//!
//! Every database driver converts the values it reads into [`Cell`]. The same
//! representation is sent to the workbench UI, compared during a diff and turned
//! into SQL literals when the synchronization script is rendered.

use serde_json::{json, Value as Json};

#[derive(Debug, Clone, PartialEq)]
pub enum Cell {
    Null,
    Int(i64),
    UInt(u64),
    Float(f64),
    /// Exact decimal kept as text so no precision is lost (MySQL DECIMAL, PostgreSQL numeric).
    Dec(String),
    Text(String),
    Bool(bool),
    Bytes(Vec<u8>),
    /// Date, datetime, timestamp or time value in a canonical text form.
    Date(String),
}

#[derive(Debug, Clone, Copy, Default)]
pub struct CompareRules {
    pub trim_spaces: bool,
    pub ignore_case: bool,
    pub null_equals_empty: bool,
}

impl Cell {
    /// JSON representation sent to the workbench: `{ "t": <tag>, "v": <string|null> }`.
    /// Numbers and binary values travel as strings so JavaScript never loses precision.
    pub fn to_json(&self) -> Json {
        match self {
            Cell::Null => json!({ "t": "null", "v": Json::Null }),
            Cell::Int(i) => json!({ "t": "int", "v": i.to_string() }),
            Cell::UInt(u) => json!({ "t": "uint", "v": u.to_string() }),
            Cell::Float(f) => json!({ "t": "float", "v": float_to_string(*f) }),
            Cell::Dec(s) => json!({ "t": "dec", "v": s }),
            Cell::Text(s) => json!({ "t": "text", "v": s }),
            Cell::Bool(b) => json!({ "t": "bool", "v": if *b { "1" } else { "0" } }),
            Cell::Bytes(b) => json!({ "t": "bytes", "v": base64_encode(b), "n": b.len() }),
            Cell::Date(s) => json!({ "t": "date", "v": s }),
        }
    }

    /// Human readable text used for key labels, error messages and logs.
    pub fn display(&self) -> String {
        match self {
            Cell::Null => "NULL".to_string(),
            Cell::Int(i) => i.to_string(),
            Cell::UInt(u) => u.to_string(),
            Cell::Float(f) => float_to_string(*f),
            Cell::Dec(s) => s.clone(),
            Cell::Text(s) => s.clone(),
            Cell::Bool(b) => {
                if *b {
                    "true".to_string()
                } else {
                    "false".to_string()
                }
            }
            Cell::Bytes(b) => {
                let hex = hex_encode(b);
                if b.len() > 16 {
                    format!("0x{}…({} bytes)", &hex[..32], b.len())
                } else {
                    format!("0x{hex}")
                }
            }
            Cell::Date(s) => s.clone(),
        }
    }
}

fn as_stringish(cell: &Cell) -> Option<String> {
    match cell {
        Cell::Text(s) => Some(s.clone()),
        Cell::Date(s) => Some(canon_date(s)),
        _ => None,
    }
}

fn as_numeric(cell: &Cell) -> Option<f64> {
    match cell {
        Cell::Int(i) => Some(*i as f64),
        Cell::UInt(u) => Some(*u as f64),
        Cell::Float(f) => Some(*f),
        Cell::Dec(s) => s.parse::<f64>().ok(),
        Cell::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        _ => None,
    }
}

fn exact_number_text(cell: &Cell) -> Option<String> {
    match cell {
        Cell::Int(i) => Some(i.to_string()),
        Cell::UInt(u) => Some(u.to_string()),
        Cell::Dec(s) => Some(canon_decimal(s)),
        _ => None,
    }
}

pub fn is_empty_value(cell: &Cell) -> bool {
    match cell {
        Cell::Null => true,
        Cell::Text(s) => s.is_empty(),
        Cell::Bytes(b) => b.is_empty(),
        _ => false,
    }
}

/// Trim (optional) and case-fold (optional) text before comparing.
pub fn normalize_text(input: &str, rules: &CompareRules) -> String {
    let trimmed = if rules.trim_spaces { input.trim_end() } else { input };
    if rules.ignore_case {
        trimmed.to_lowercase()
    } else {
        trimmed.to_string()
    }
}

/// Compare two cell values with the user's comparison rules.
pub fn cells_equal(a: &Cell, b: &Cell, rules: &CompareRules) -> bool {
    // NULL handling first.
    match (a, b) {
        (Cell::Null, Cell::Null) => return true,
        (Cell::Null, other) | (other, Cell::Null) => {
            return rules.null_equals_empty && is_empty_value(other);
        }
        _ => {}
    }

    // Text and temporal values compare as normalized strings, which also lets a
    // MySQL DATETIME match a PostgreSQL timestamp that was cast to text.
    if let (Some(x), Some(y)) = (as_stringish(a), as_stringish(b)) {
        return normalize_text(&x, rules) == normalize_text(&y, rules);
    }

    // Booleans can be stored as TINYINT(1)/0/1 in other engines.
    match (a, b) {
        (Cell::Bool(x), Cell::Bool(y)) => return x == y,
        (Cell::Bool(x), Cell::Int(y)) | (Cell::Int(y), Cell::Bool(x)) => {
            return (*x as i64) == *y;
        }
        (Cell::Bool(x), Cell::UInt(y)) | (Cell::UInt(y), Cell::Bool(x)) => {
            return (*x as u64) == *y;
        }
        _ => {}
    }

    // Binary data.
    match (a, b) {
        (Cell::Bytes(x), Cell::Bytes(y)) => return x == y,
        (Cell::Bytes(x), Cell::Text(y)) | (Cell::Text(y), Cell::Bytes(x)) => {
            return x.as_slice() == y.as_bytes();
        }
        _ => {}
    }

    // Numbers.
    if let (Some(x), Some(y)) = (exact_number_text(a), exact_number_text(b)) {
        return x == y;
    }
    let numeric_a = matches!(a, Cell::Int(_) | Cell::UInt(_) | Cell::Float(_) | Cell::Dec(_));
    let numeric_b = matches!(b, Cell::Int(_) | Cell::UInt(_) | Cell::Float(_) | Cell::Dec(_));
    if numeric_a && numeric_b {
        return match (as_numeric(a), as_numeric(b)) {
            (Some(x), Some(y)) => {
                if x.is_nan() && y.is_nan() {
                    true
                } else {
                    x == y
                }
            }
            _ => false,
        };
    }

    false
}

/// Exact identity string for a key tuple. Keys match on typed values without the
/// text comparison rules (case and spaces stay significant for key columns).
pub fn key_repr(cells: &[Cell]) -> String {
    let mut out = String::new();
    for cell in cells {
        match cell {
            Cell::Null => out.push_str("N;"),
            Cell::Int(i) => out.push_str(&format!("D{i};")),
            Cell::UInt(u) => out.push_str(&format!("D{u};")),
            Cell::Dec(s) => out.push_str(&format!("D{};", canon_decimal(s))),
            Cell::Bool(b) => out.push_str(if *b { "D1;" } else { "D0;" }),
            Cell::Float(f) => {
                if f.is_nan() {
                    out.push_str("Fnan;");
                } else if f.is_infinite() {
                    out.push_str(if *f > 0.0 { "Finf;" } else { "F-inf;" });
                } else {
                    out.push_str(&format!("F{:.17};", *f as f64));
                }
            }
            Cell::Text(s) => out.push_str(&format!("T{}:{};", s.len(), s)),
            Cell::Date(s) => {
                let c = canon_date(s);
                out.push_str(&format!("T{}:{};", c.len(), c));
            }
            Cell::Bytes(b) => out.push_str(&format!("B{}:{};", b.len(), hex_encode(b))),
        }
    }
    out
}

/// Canonical decimal text: no leading zeros, no trailing fractional zeros, no "-0".
pub fn canon_decimal(input: &str) -> String {
    let s = input.trim();
    if s.is_empty() {
        return String::new();
    }
    if s.contains('e') || s.contains('E') {
        if let Ok(f) = s.parse::<f64>() {
            return canon_decimal(&format!("{f:.17}"));
        }
        return s.to_string();
    }
    let (neg, rest) = match s.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, s.strip_prefix('+').unwrap_or(s)),
    };
    let (int_part, frac_part) = match rest.split_once('.') {
        Some((i, f)) => (i, f),
        None => (rest, ""),
    };
    let int_trimmed = int_part.trim_start_matches('0');
    let int_norm = if int_trimmed.is_empty() { "0" } else { int_trimmed };
    let frac_norm = frac_part.trim_end_matches('0');
    let mut out = String::new();
    let zero = int_norm == "0" && frac_norm.is_empty();
    if neg && !zero {
        out.push('-');
    }
    out.push_str(int_norm);
    if !frac_norm.is_empty() {
        out.push('.');
        out.push_str(frac_norm);
    }
    out
}

/// Canonical temporal text: "T" separator becomes a space and trailing fractional zeros are removed.
pub fn canon_date(input: &str) -> String {
    let mut s = input.trim().to_string();
    if let Some(pos) = s.find('T') {
        // Only replace when it looks like an ISO date-time separator.
        if pos == 10 {
            s.replace_range(pos..pos + 1, " ");
        }
    }
    if let Some(dot) = s.find('.') {
        // Fractional seconds run until a timezone marker or the end.
        let rest = &s[dot + 1..];
        let digits = rest.chars().take_while(|c| c.is_ascii_digit()).count();
        let frac = &rest[..digits];
        let tail = &rest[digits..];
        let trimmed = frac.trim_end_matches('0');
        let mut next = String::with_capacity(s.len());
        next.push_str(&s[..dot]);
        if !trimmed.is_empty() {
            next.push('.');
            next.push_str(trimmed);
        }
        next.push_str(tail);
        s = next;
    }
    s
}

pub fn float_to_string(f: f64) -> String {
    if f.is_nan() {
        "NaN".to_string()
    } else if f.is_infinite() {
        if f > 0.0 { "Infinity".to_string() } else { "-Infinity".to_string() }
    } else {
        let s = format!("{f}");
        if s.contains('.') || s.contains('e') || s.contains('E') {
            s
        } else {
            format!("{s}.0")
        }
    }
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64[((triple >> 18) & 0x3f) as usize] as char);
        out.push(B64[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimal_canonicalization() {
        assert_eq!(canon_decimal("000123.4500"), "123.45");
        assert_eq!(canon_decimal("-0.00"), "0");
        assert_eq!(canon_decimal("0.5"), "0.5");
        assert_eq!(canon_decimal("+007"), "7");
        assert_eq!(canon_decimal("-12.0"), "-12");
    }

    #[test]
    fn date_canonicalization() {
        assert_eq!(canon_date("2024-01-02T03:04:05.000000"), "2024-01-02 03:04:05");
        assert_eq!(canon_date("2024-01-02 03:04:05.120000"), "2024-01-02 03:04:05.12");
        assert_eq!(canon_date("2024-01-02 03:04:05.123456+00"), "2024-01-02 03:04:05.123456+00");
        assert_eq!(canon_date("2024-01-02"), "2024-01-02");
    }

    #[test]
    fn base64_encoding() {
        assert_eq!(base64_encode(b"Man"), "TWFu");
        assert_eq!(base64_encode(b"Ma"), "TWE=");
        assert_eq!(base64_encode(b"M"), "TQ==");
        assert_eq!(base64_encode(b""), "");
    }

    #[test]
    fn value_equality_rules() {
        let rules = CompareRules { trim_spaces: true, ignore_case: true, null_equals_empty: false };
        assert!(cells_equal(&Cell::Text("abc ".into()), &Cell::Text("ABC".into()), &rules));
        assert!(!cells_equal(&Cell::Text("abc".into()), &Cell::Text("ABC".into()), &CompareRules::default()));
        assert!(cells_equal(&Cell::Int(1), &Cell::Dec("1.00".into()), &rules));
        assert!(cells_equal(&Cell::Float(1.0), &Cell::Int(1), &rules));
        assert!(cells_equal(&Cell::Bool(true), &Cell::Int(1), &rules));
        assert!(cells_equal(&Cell::Date("2024-01-02 03:04:05.000".into()), &Cell::Text("2024-01-02 03:04:05".into()), &rules));
        assert!(!cells_equal(&Cell::Null, &Cell::Text(String::new()), &rules));
        let null_rules = CompareRules { null_equals_empty: true, ..CompareRules::default() };
        assert!(cells_equal(&Cell::Null, &Cell::Text(String::new()), &null_rules));
        assert!(!cells_equal(&Cell::Bytes(vec![1, 2]), &Cell::Text("12".into()), &rules));
    }

    #[test]
    fn key_repr_is_unambiguous() {
        assert_eq!(key_repr(&[Cell::Int(1)]), key_repr(&[Cell::Dec("1.0".into())]));
        assert_ne!(key_repr(&[Cell::Text("a;B1:1".into())]), key_repr(&[Cell::Text("a".into()), Cell::Bytes(vec![1])]));
        assert_ne!(key_repr(&[Cell::Text("a".into()), Cell::Text("b".into())]), key_repr(&[Cell::Text("ab".into())]));
    }
}
