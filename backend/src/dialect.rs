//! SQL dialect helpers: identifier quoting and literal rendering.

use crate::value::{hex_encode, Cell};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    MySql,
    Postgres,
    Sqlite,
}

impl Dialect {
    pub fn as_str(&self) -> &'static str {
        match self {
            Dialect::MySql => "mysql",
            Dialect::Postgres => "postgres",
            Dialect::Sqlite => "sqlite",
        }
    }

    pub fn parse(value: &str) -> Option<Dialect> {
        match value.to_ascii_lowercase().as_str() {
            "mysql" | "mariadb" => Some(Dialect::MySql),
            "postgres" | "postgresql" | "pg" => Some(Dialect::Postgres),
            "sqlite" | "sqlite3" => Some(Dialect::Sqlite),
            _ => None,
        }
    }

    pub fn default_port(&self) -> u16 {
        match self {
            Dialect::MySql => 3306,
            Dialect::Postgres => 5432,
            Dialect::Sqlite => 0,
        }
    }

    pub fn quote_ident(&self, name: &str) -> String {
        match self {
            Dialect::MySql => format!("`{}`", name.replace('`', "``")),
            Dialect::Postgres | Dialect::Sqlite => format!("\"{}\"", name.replace('"', "\"\"")),
        }
    }

    /// `namespace` is a database (MySQL), schema (PostgreSQL) or attached catalog (SQLite).
    pub fn qualified(&self, namespace: Option<&str>, table: &str) -> String {
        match namespace {
            Some(ns) if !ns.is_empty() => format!("{}.{}", self.quote_ident(ns), self.quote_ident(table)),
            _ => self.quote_ident(table),
        }
    }

    pub fn quote_string(&self, input: &str) -> String {
        match self {
            Dialect::MySql => {
                // Default MySQL mode treats backslash as an escape character. Doubling the
                // quote and escaping backslashes/control characters is safe in that mode.
                let mut out = String::with_capacity(input.len() + 2);
                out.push('\'');
                for ch in input.chars() {
                    match ch {
                        '\'' => out.push_str("''"),
                        '\\' => out.push_str("\\\\"),
                        '\0' => out.push_str("\\0"),
                        '\n' => out.push_str("\\n"),
                        '\r' => out.push_str("\\r"),
                        '\u{1a}' => out.push_str("\\Z"),
                        other => out.push(other),
                    }
                }
                out.push('\'');
                out
            }
            Dialect::Postgres | Dialect::Sqlite => {
                // standard_conforming_strings is on by default in supported PostgreSQL versions.
                format!("'{}'", input.replace('\'', "''"))
            }
        }
    }

    pub fn hex_literal(&self, bytes: &[u8]) -> String {
        let hex = hex_encode(bytes);
        match self {
            Dialect::MySql | Dialect::Sqlite => format!("X'{hex}'"),
            Dialect::Postgres => format!("'\\x{hex}'::bytea"),
        }
    }

    /// Render a [`Cell`] as a SQL literal for this dialect.
    pub fn sql_literal(&self, cell: &Cell) -> String {
        match cell {
            Cell::Null => "NULL".to_string(),
            Cell::Int(i) => i.to_string(),
            Cell::UInt(u) => u.to_string(),
            Cell::Bool(b) => match self {
                Dialect::Postgres => {
                    if *b {
                        "TRUE".to_string()
                    } else {
                        "FALSE".to_string()
                    }
                }
                _ => {
                    if *b {
                        "1".to_string()
                    } else {
                        "0".to_string()
                    }
                }
            },
            Cell::Float(f) => {
                if f.is_finite() {
                    let s = format!("{f}");
                    if s.contains('.') || s.contains('e') || s.contains('E') {
                        s
                    } else {
                        format!("{s}.0")
                    }
                } else {
                    let text = if f.is_nan() {
                        "NaN"
                    } else if *f > 0.0 {
                        "Infinity"
                    } else {
                        "-Infinity"
                    };
                    match self {
                        Dialect::Postgres => format!("'{text}'::float8"),
                        // MySQL and SQLite have no NaN/Infinity literal; keep the text form.
                        _ => self.quote_string(text),
                    }
                }
            }
            Cell::Dec(s) => {
                if is_plain_decimal(s) {
                    s.clone()
                } else {
                    self.quote_string(s)
                }
            }
            Cell::Text(s) => self.quote_string(s),
            Cell::Date(s) => self.quote_string(s),
            Cell::Bytes(b) => self.hex_literal(b),
        }
    }
}

/// Whether a decimal string can be embedded in SQL without quoting.
pub fn is_plain_decimal(s: &str) -> bool {
    let s = s.trim();
    if s.is_empty() {
        return false;
    }
    let bytes = s.as_bytes();
    let mut i = 0;
    if bytes[0] == b'-' || bytes[0] == b'+' {
        i = 1;
    }
    let mut digits = 0;
    let mut dots = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'0'..=b'9' => digits += 1,
            b'.' => dots += 1,
            _ => return false,
        }
        i += 1;
    }
    digits > 0 && dots <= 1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifier_quoting() {
        assert_eq!(Dialect::MySql.quote_ident("we`ird"), "`we``ird`");
        assert_eq!(Dialect::Postgres.quote_ident("we\"ird"), "\"we\"\"ird\"");
        assert_eq!(Dialect::Sqlite.qualified(Some("main"), "users"), "\"main\".\"users\"");
        assert_eq!(Dialect::MySql.qualified(Some("shop"), "orders"), "`shop`.`orders`");
    }

    #[test]
    fn string_escaping_per_dialect() {
        assert_eq!(Dialect::MySql.quote_string("it's a \\ test\n"), "'it''s a \\\\ test\\n'");
        assert_eq!(Dialect::Postgres.quote_string("it's a \\ test"), "'it''s a \\ test'");
        assert_eq!(Dialect::Sqlite.quote_string("O'Brien"), "'O''Brien'");
    }

    #[test]
    fn literal_rendering() {
        assert_eq!(Dialect::Postgres.sql_literal(&Cell::Bool(true)), "TRUE");
        assert_eq!(Dialect::MySql.sql_literal(&Cell::Bool(true)), "1");
        assert_eq!(Dialect::Sqlite.sql_literal(&Cell::Bytes(vec![0xde, 0xad])), "X'DEAD'");
        assert_eq!(Dialect::Postgres.sql_literal(&Cell::Bytes(vec![0xde, 0xad])), "'\\xDEAD'::bytea");
        assert_eq!(Dialect::MySql.sql_literal(&Cell::Bytes(vec![0xde])), "X'DE'");
        assert_eq!(Dialect::Postgres.sql_literal(&Cell::Float(1.5)), "1.5");
        assert_eq!(Dialect::Postgres.sql_literal(&Cell::Float(1.0)), "1.0");
        assert_eq!(Dialect::Postgres.sql_literal(&Cell::Dec("12.30".into())), "12.30");
        assert_eq!(Dialect::Postgres.sql_literal(&Cell::Null), "NULL");
        assert_eq!(Dialect::Postgres.sql_literal(&Cell::Text("x".into())), "'x'");
    }

    #[test]
    fn decimal_guard_blocks_injection() {
        assert!(is_plain_decimal("-12.5"));
        assert!(is_plain_decimal("42"));
        assert!(!is_plain_decimal("1;DROP TABLE x"));
        assert!(!is_plain_decimal("1e5"));
        assert!(!is_plain_decimal(""));
    }
}
