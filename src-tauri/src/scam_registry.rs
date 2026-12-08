//! Local opt-in structured scam registry persisted in `scam_registry.db`.
//!
//! Snapshots are validated completely in memory before touching SQLite, and
//! active entries are replaced inside a single transaction so partial or
//! corrupt imports never alter the previous snapshot.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use crate::error::UiError;

const FILE_NAME: &str = "scam_registry.db";
const MAX_SNAPSHOT_BYTES: usize = 2 * 1024 * 1024;
const MAX_SNAPSHOT_ENTRIES: usize = 10_000;
const MAX_SOURCE_ID_CHARS: usize = 64;
const MAX_URL_CHARS: usize = 2048;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ScamRegistryEntry {
    pub user_id: String,
    pub source_id: String,
    pub evidence_url: String,
    pub expires_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ScamRegistryStatus {
    pub entry_count: usize,
    pub updated_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ScamRegistryMatch {
    pub user_id: String,
    pub source_id: String,
    pub evidence_url: String,
    pub expires_at: i64,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SnapshotInput {
    Array(Vec<ScamRegistryEntry>),
    Object { entries: Vec<ScamRegistryEntry> },
}

pub struct ScamRegistry {
    db_path: PathBuf,
    conn: Mutex<Option<Connection>>,
}

impl ScamRegistry {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            db_path: config_dir.join(FILE_NAME),
            conn: Mutex::new(None),
        }
    }

    pub fn import_snapshot(&self, raw_json: &str, now_sec: i64) -> Result<ScamRegistryStatus, UiError> {
        let entries = parse_and_validate_snapshot(raw_json)?;
        let mut seen = std::collections::HashSet::new();
        for entry in &entries {
            if !seen.insert(entry.user_id.as_str()) {
                return Err(UiError::new("SCAM_REGISTRY_DUPLICATE_ID", "Duplicate userId"));
            }
        }

        let mut guard = self.lock();
        let conn = self.ensure_conn_locked(&mut guard)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM entries", [])?;
        {
            let mut stmt = tx.prepare(
                "INSERT OR REPLACE INTO entries (user_id, source_id, evidence_url, expires_at)
                 VALUES (?1, ?2, ?3, ?4)",
            )?;
            for entry in &entries {
                stmt.execute(params![
                    &entry.user_id,
                    &entry.source_id,
                    &entry.evidence_url,
                    entry.expires_at,
                ])?;
            }
        }
        tx.execute(
            "INSERT OR REPLACE INTO registry_meta (id, updated_at) VALUES (1, ?1)",
            params![now_sec],
        )?;
        tx.commit()?;

        query_status_locked(conn, now_sec)
    }

    pub fn status(&self, now_sec: i64) -> Result<ScamRegistryStatus, UiError> {
        let mut guard = self.lock();
        if guard.is_none() && !self.db_path.exists() {
            return Ok(ScamRegistryStatus {
                entry_count: 0,
                updated_at: None,
            });
        }
        let conn = self.ensure_conn_locked(&mut guard)?;
        query_status_locked(conn, now_sec)
    }

    pub fn lookup(&self, user_id: &str, now_sec: i64) -> Result<Option<ScamRegistryMatch>, UiError> {
        let Ok(normalized_id) = normalize_user_id(user_id) else {
            return Ok(None);
        };

        let mut guard = self.lock();
        if guard.is_none() && !self.db_path.exists() {
            return Ok(None);
        }
        let conn = self.ensure_conn_locked(&mut guard)?;
        let found = conn
            .query_row(
                "SELECT user_id, source_id, evidence_url, expires_at
                 FROM entries
                 WHERE user_id = ?1 AND expires_at > ?2",
                params![normalized_id, now_sec],
                |row| {
                    Ok(ScamRegistryMatch {
                        user_id: row.get(0)?,
                        source_id: row.get(1)?,
                        evidence_url: row.get(2)?,
                        expires_at: row.get(3)?,
                    })
                },
            )
            .optional()?;
        Ok(found)
    }

    pub fn clear(&self) -> Result<ScamRegistryStatus, UiError> {
        let mut guard = self.lock();
        if guard.is_none() && !self.db_path.exists() {
            return Ok(ScamRegistryStatus {
                entry_count: 0,
                updated_at: None,
            });
        }
        let conn = self.ensure_conn_locked(&mut guard)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM entries", [])?;
        tx.execute("DELETE FROM registry_meta", [])?;
        tx.commit()?;
        Ok(ScamRegistryStatus {
            entry_count: 0,
            updated_at: None,
        })
    }

    /// Releases clean SQLite page-cache pages on the registry connection if open,
    /// then drops the idle connection so it reopens lazily on next access.
    pub fn shrink_memory(&self) {
        let Ok(mut guard) = self.conn.lock() else {
            return;
        };
        if let Some(conn) = guard.as_mut() {
            let _ = conn.execute_batch("PRAGMA shrink_memory");
        }
        *guard = None;
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Connection>> {
        self.conn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn ensure_conn_locked<'a>(
        &self,
        guard: &'a mut Option<Connection>,
    ) -> Result<&'a mut Connection, UiError> {
        if guard.is_none() {
            let conn = open_and_init(&self.db_path)?;
            *guard = Some(conn);
        }
        Ok(guard.as_mut().expect("connection initialized"))
    }
}

pub fn current_unix_sec() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn open_and_init(path: &Path) -> Result<Connection, UiError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "cache_size", -256)?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    conn.set_prepared_statement_cache_capacity(4);
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS entries (
             user_id TEXT PRIMARY KEY,
             source_id TEXT NOT NULL,
             evidence_url TEXT NOT NULL,
             expires_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS registry_meta (
             id INTEGER PRIMARY KEY CHECK (id = 1),
             updated_at INTEGER
         );",
    )?;
    Ok(conn)
}

fn query_status_locked(conn: &Connection, now_sec: i64) -> Result<ScamRegistryStatus, UiError> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM entries WHERE expires_at > ?1",
        params![now_sec],
        |row| row.get(0),
    )?;
    let updated_at: Option<i64> = conn
        .query_row(
            "SELECT updated_at FROM registry_meta WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    Ok(ScamRegistryStatus {
        entry_count: usize::try_from(count).unwrap_or(0),
        updated_at,
    })
}

fn parse_and_validate_snapshot(raw_json: &str) -> Result<Vec<ScamRegistryEntry>, UiError> {
    if raw_json.len() > MAX_SNAPSHOT_BYTES {
        return Err(UiError::new(
            "SCAM_REGISTRY_TOO_LARGE",
            format!("snapshot exceeds maximum size of {MAX_SNAPSHOT_BYTES} bytes"),
        ));
    }

    let parsed: SnapshotInput = serde_json::from_str(raw_json)
        .map_err(|e| UiError::new("SCAM_REGISTRY_INVALID_JSON", format!("invalid snapshot JSON: {e}")))?;

    let raw_entries = match parsed {
        SnapshotInput::Array(entries) => entries,
        SnapshotInput::Object { entries } => entries,
    };

    if raw_entries.len() > MAX_SNAPSHOT_ENTRIES {
        return Err(UiError::new(
            "SCAM_REGISTRY_TOO_MANY_ENTRIES",
            format!("snapshot exceeds maximum of {MAX_SNAPSHOT_ENTRIES} entries"),
        ));
    }

    let mut validated = Vec::with_capacity(raw_entries.len());
    for entry in raw_entries {
        let user_id = normalize_user_id(&entry.user_id)?;
        let source_id = validate_source_id(&entry.source_id)?;
        let evidence_url = validate_evidence_url(&entry.evidence_url)?;
        if entry.expires_at <= 0 {
            return Err(UiError::new(
                "SCAM_REGISTRY_INVALID_ENTRY",
                "expiresAt must be a positive unix timestamp",
            ));
        }
        validated.push(ScamRegistryEntry {
            user_id,
            source_id,
            evidence_url,
            expires_at: entry.expires_at,
        });
    }
    Ok(validated)
}

fn normalize_user_id(raw: &str) -> Result<String, UiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(UiError::new(
            "SCAM_REGISTRY_INVALID_USER_ID",
            "userId must be a non-empty decimal integer",
        ));
    }
    let parsed: u64 = trimmed.parse().map_err(|_| {
        UiError::new("SCAM_REGISTRY_INVALID_USER_ID", "userId overflows 64-bit integer")
    })?;
    if parsed == 0 || i64::try_from(parsed).is_err() {
        return Err(UiError::new(
            "SCAM_REGISTRY_INVALID_USER_ID",
            "userId must be a positive 64-bit Telegram user ID",
        ));
    }
    Ok(parsed.to_string())
}

fn validate_source_id(raw: &str) -> Result<String, UiError> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if len == 0 || len > MAX_SOURCE_ID_CHARS {
        return Err(UiError::new(
            "SCAM_REGISTRY_INVALID_SOURCE",
            "sourceId must be 1..=64 characters",
        ));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '_' | '-' | '.'))
    {
        return Err(UiError::new(
            "SCAM_REGISTRY_INVALID_SOURCE",
            "sourceId contains unsupported characters",
        ));
    }
    Ok(trimmed.to_owned())
}

fn validate_evidence_url(raw: &str) -> Result<String, UiError> {
    if raw.is_empty() || raw.chars().count() > MAX_URL_CHARS {
        return Err(UiError::new(
            "SCAM_REGISTRY_INVALID_URL",
            "evidenceUrl is empty or exceeds maximum length",
        ));
    }
    if raw
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '\\' | '"' | '<' | '>'))
    {
        return Err(UiError::new(
            "SCAM_REGISTRY_INVALID_URL",
            "evidenceUrl contains forbidden characters",
        ));
    }
    let Some(rest) = raw.strip_prefix("https://") else {
        return Err(UiError::new(
            "SCAM_REGISTRY_INVALID_URL",
            "evidenceUrl must use https://",
        ));
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(UiError::new(
            "SCAM_REGISTRY_INVALID_URL",
            "evidenceUrl must include a valid host",
        ));
    }
    let valid_port = |p: &str| {
        !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u16>().is_ok_and(|n| n != 0)
    };
    let valid_host = if let Some(after_open) = authority.strip_prefix('[') {
        if let Some((v6, port_part)) = after_open.split_once(']') {
            let port_ok = port_part.is_empty() || port_part.strip_prefix(':').is_some_and(valid_port);
            v6.parse::<std::net::Ipv6Addr>().is_ok() && port_ok
        } else {
            false
        }
    } else {
        let (host, port_ok) = if let Some((h, port)) = authority.split_once(':') {
            (h, valid_port(port))
        } else {
            (authority, true)
        };
        port_ok
            && !host.is_empty()
            && host != "."
            && host != ".."
            && !host.starts_with('.')
            && !host.ends_with('.')
            && !host.contains('[')
            && !host.contains(']')
    };
    if !valid_host {
        return Err(UiError::new(
            "SCAM_REGISTRY_INVALID_URL",
            "evidenceUrl must include a valid host",
        ));
    }
    Ok(raw.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("project_alpha-scam-registry-{}-{}", std::process::id(), name));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn scam_registry_valid_import_and_lookup() {
        let dir = test_dir("valid-import");
        let reg = ScamRegistry::new(dir.clone());

        let initial = reg.status(1000).unwrap();
        assert_eq!(initial.entry_count, 0);
        assert_eq!(initial.updated_at, None);

        let raw = r#"{
            "entries": [
                {
                    "userId": "00123456789",
                    "sourceId": "TrustWatch-1.0",
                    "evidenceUrl": "https://example.org/cases/42",
                    "expiresAt": 5000
                }
            ]
        }"#;
        let status = reg.import_snapshot(raw, 1000).unwrap();
        assert_eq!(status.entry_count, 1);
        assert_eq!(status.updated_at, Some(1000));

        let hit = reg.lookup("123456789", 1000).unwrap().expect("expected match");
        assert_eq!(hit.user_id, "123456789");
        assert_eq!(hit.source_id, "TrustWatch-1.0");
        assert_eq!(hit.evidence_url, "https://example.org/cases/42");
        assert_eq!(hit.expires_at, 5000);

        assert_eq!(reg.lookup("999", 1000).unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scam_registry_expired_entry_filtered_out() {
        let dir = test_dir("expired");
        let reg = ScamRegistry::new(dir.clone());

        let raw = r#"[
            {
                "userId": "1001",
                "sourceId": "FeedA",
                "evidenceUrl": "https://example.com/1001",
                "expiresAt": 2000
            },
            {
                "userId": "1002",
                "sourceId": "FeedA",
                "evidenceUrl": "https://example.com/1002",
                "expiresAt": 3000
            }
        ]"#;
        let st = reg.import_snapshot(raw, 1500).unwrap();
        assert_eq!(st.entry_count, 2);

        assert!(reg.lookup("1001", 2000).unwrap().is_none(), "expires_at == now is expired");
        assert!(reg.lookup("1001", 2500).unwrap().is_none());
        assert!(reg.lookup("1002", 2500).unwrap().is_some());

        let after = reg.status(2500).unwrap();
        assert_eq!(after.entry_count, 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scam_registry_revoked_entry_removed_after_reimport() {
        let dir = test_dir("reimport");
        let reg = ScamRegistry::new(dir.clone());

        let first = r#"[
            {
                "userId": "111",
                "sourceId": "Feed",
                "evidenceUrl": "https://example.com/111",
                "expiresAt": 9000
            },
            {
                "userId": "222",
                "sourceId": "Feed",
                "evidenceUrl": "https://example.com/222",
                "expiresAt": 9000
            }
        ]"#;
        reg.import_snapshot(first, 100).unwrap();
        assert!(reg.lookup("111", 100).unwrap().is_some());
        assert!(reg.lookup("222", 100).unwrap().is_some());

        let second = r#"[
            {
                "userId": "222",
                "sourceId": "Feed",
                "evidenceUrl": "https://example.com/222-updated",
                "expiresAt": 9500
            }
        ]"#;
        let st = reg.import_snapshot(second, 200).unwrap();
        assert_eq!(st.entry_count, 1);
        assert_eq!(st.updated_at, Some(200));
        assert!(reg.lookup("111", 200).unwrap().is_none(), "revoked entry must disappear");
        let updated = reg.lookup("222", 200).unwrap().unwrap();
        assert_eq!(updated.evidence_url, "https://example.com/222-updated");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scam_registry_empty_valid_snapshot_clears_entries() {
        let dir = test_dir("empty-clear");
        let reg = ScamRegistry::new(dir.clone());

        let raw = r#"[{
            "userId": "555",
            "sourceId": "Feed",
            "evidenceUrl": "https://example.com/555",
            "expiresAt": 9000
        }]"#;
        reg.import_snapshot(raw, 100).unwrap();
        assert_eq!(reg.status(100).unwrap().entry_count, 1);

        let st = reg.import_snapshot("[]", 300).unwrap();
        assert_eq!(st.entry_count, 0);
        assert_eq!(st.updated_at, Some(300));
        assert!(reg.lookup("555", 300).unwrap().is_none());

        let cleared = reg.clear().unwrap();
        assert_eq!(cleared.entry_count, 0);
        assert_eq!(cleared.updated_at, None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scam_registry_invalid_or_corrupt_snapshot_preserves_previous() {
        let dir = test_dir("preserve-on-error");
        let reg = ScamRegistry::new(dir.clone());

        let valid = r#"[{
            "userId": "777",
            "sourceId": "TrustedFeed",
            "evidenceUrl": "https://example.com/777",
            "expiresAt": 9000
        }]"#;
        reg.import_snapshot(valid, 100).unwrap();

        assert!(reg.import_snapshot("{not valid json", 200).is_err());

        // Second entry invalid -> whole snapshot rejected without altering stored 777.
        let partial_bad = r#"[
            {
                "userId": "888",
                "sourceId": "TrustedFeed",
                "evidenceUrl": "https://example.com/888",
                "expiresAt": 9000
            },
            {
                "userId": "889",
                "sourceId": "TrustedFeed",
                "evidenceUrl": "http://insecure.example.com/889",
                "expiresAt": 9000
            }
        ]"#;
        assert!(reg.import_snapshot(partial_bad, 250).is_err());

        let st = reg.status(250).unwrap();
        assert_eq!(st.entry_count, 1);
        assert_eq!(st.updated_at, Some(100));
        assert!(reg.lookup("777", 250).unwrap().is_some());
        assert!(reg.lookup("888", 250).unwrap().is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scam_registry_rejects_invalid_url_and_user_id() {
        let dir = test_dir("reject-invalid-fields");
        let reg = ScamRegistry::new(dir.clone());

        let bad_cases = [
            // Non-https URL
            r#"[{"userId":"123","sourceId":"src","evidenceUrl":"http://example.com/1","expiresAt":9999}]"#,
            // URL with whitespace
            r#"[{"userId":"123","sourceId":"src","evidenceUrl":"https://example.com/a b","expiresAt":9999}]"#,
            // URL missing host
            r#"[{"userId":"123","sourceId":"src","evidenceUrl":"https:///path","expiresAt":9999}]"#,
            // URL with backslash or quotes or angle brackets
            r#"[{"userId":"123","sourceId":"src","evidenceUrl":"https://example.com/a\\b","expiresAt":9999}]"#,
            r#"[{"userId":"123","sourceId":"src","evidenceUrl":"https://example.com/a\"b","expiresAt":9999}]"#,
            r#"[{"userId":"123","sourceId":"src","evidenceUrl":"https://example.com/<tag>","expiresAt":9999}]"#,
            // Malformed IPv6 / port / dot hosts
            r#"[{"userId":"123","sourceId":"src","evidenceUrl":"https://[/1","expiresAt":9999}]"#,
            r#"[{"userId":"123","sourceId":"src","evidenceUrl":"https://[::1/1","expiresAt":9999}]"#,
            r#"[{"userId":"123","sourceId":"src","evidenceUrl":"https://example.com:bad/1","expiresAt":9999}]"#,
            // Non-numeric user_id
            r#"[{"userId":"abc123","sourceId":"src","evidenceUrl":"https://example.com/1","expiresAt":9999}]"#,
            // Zero user_id
            r#"[{"userId":"0","sourceId":"src","evidenceUrl":"https://example.com/1","expiresAt":9999}]"#,
            // Negative user_id
            r#"[{"userId":"-42","sourceId":"src","evidenceUrl":"https://example.com/1","expiresAt":9999}]"#,
            // Empty source_id
            r#"[{"userId":"123","sourceId":"   ","evidenceUrl":"https://example.com/1","expiresAt":9999}]"#,
            // Non-positive expires_at
            r#"[{"userId":"123","sourceId":"src","evidenceUrl":"https://example.com/1","expiresAt":0}]"#,
        ];

        for case in bad_cases {
            assert!(reg.import_snapshot(case, 500).is_err(), "expected error for {case}");
        }
        assert!(validate_evidence_url("https://[::1]:8443/evidence").is_ok());
        assert_eq!(reg.status(500).unwrap().entry_count, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shrink_memory_drops_idle_conn_and_reopens_lazily() {
        let dir = test_dir("shrink-reopen");
        let reg = ScamRegistry::new(dir.clone());
        let raw = r#"[{"userId":"12345","sourceId":"src-1","evidenceUrl":"https://example.com/1","expiresAt":9999}]"#;
        reg.import_snapshot(raw, 100).unwrap();
        assert!(reg.lock().is_some());

        reg.shrink_memory();
        assert!(reg.lock().is_none(), "shrink_memory must drop idle SQLite connection");

        assert_eq!(reg.status(100).unwrap().entry_count, 1);
        let found = reg.lookup("12345", 100).unwrap();
        assert!(found.is_some());
        assert!(reg.lock().is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn duplicate_ids_are_rejected_in_both_orders() {
        let dir = test_dir("duplicate_ids");
        let registry = ScamRegistry::new(dir.clone());
        let entry = |expires_at: i64| {
            serde_json::json!({
                "userId": "12345",
                "sourceId": "test",
                "evidenceUrl": "https://example.org/report",
                "expiresAt": expires_at
            })
        };
        let active = entry(101);
        let expired = entry(99);
        registry
            .import_snapshot(&serde_json::json!([active]).to_string(), 100)
            .unwrap();

        for pair in [[&active, &expired], [&expired, &active]] {
            let snapshot = serde_json::to_string(&pair).unwrap();
            assert!(registry.import_snapshot(&snapshot, 100).is_err());
            assert!(registry.lookup("12345", 100).unwrap().is_some());
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
