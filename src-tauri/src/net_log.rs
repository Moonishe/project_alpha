//! Bounded in-memory HTTP & transport inspector (max 200 entries, secrets redacted).

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;

use serde::Serialize;

const MAX_ENTRIES: usize = 200;
const MAX_DETAIL_CHARS: usize = 2048;

#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetLogEntry {
    pub id: u64,
    pub ts_ms: i64,
    pub kind: String,
    pub method: String,
    pub target: String,
    pub status: Option<u16>,
    pub duration_ms: u32,
    pub ok: bool,
    pub detail: String,
}

pub struct NetLog {
    next_id: AtomicU64,
    entries: Mutex<VecDeque<NetLogEntry>>,
}

static INSTANCE: OnceLock<NetLog> = OnceLock::new();

impl NetLog {
    pub fn global() -> &'static Self {
        INSTANCE.get_or_init(|| Self {
            next_id: AtomicU64::new(1),
            entries: Mutex::new(VecDeque::with_capacity(MAX_ENTRIES)),
        })
    }

    pub fn record(
        &self,
        kind: &str,
        method: &str,
        target: &str,
        status: Option<u16>,
        duration_ms: u32,
        ok: bool,
        detail: &str,
    ) {
        let ts_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let mut entry = NetLogEntry {
            id: 0,
            ts_ms,
            kind: kind.chars().take(24).collect(),
            method: method.chars().take(24).collect(),
            target: redact_secrets(target).chars().take(256).collect(),
            status,
            duration_ms,
            ok,
            detail: redact_secrets(detail).chars().take(MAX_DETAIL_CHARS).collect(),
        };
        let mut guard = self.entries.lock();
        if guard.len() >= MAX_ENTRIES {
            guard.pop_front();
        }
        entry.id = self.next_id.fetch_add(1, Ordering::Relaxed);
        guard.push_back(entry);
    }

    pub fn list(&self, limit: usize, query: Option<&str>) -> Vec<NetLogEntry> {
        let cap = limit.clamp(1, MAX_ENTRIES);
        let query = query.unwrap_or_default().trim();
        if query.len() > MAX_DETAIL_CHARS * 4 {
            return Vec::new();
        }
        let q = query.to_ascii_lowercase();
        let guard = self.entries.lock();
        guard
            .iter()
            .rev()
            .filter(|e| {
                if q.is_empty() {
                    return true;
                }
                e.kind.to_ascii_lowercase().contains(&q)
                    || e.method.to_ascii_lowercase().contains(&q)
                    || e.target.to_ascii_lowercase().contains(&q)
                    || e.detail.to_ascii_lowercase().contains(&q)
                    || e.status.map(|s| s.to_string().contains(&q)).unwrap_or(false)
            })
            .take(cap)
            .cloned()
            .collect()
    }

    pub fn clear(&self) {
        self.entries.lock().clear();
    }
}

/// Masks tokens, API keys, credentials in URLs, and bridge secrets before storing.
pub fn redact_secrets(input: &str) -> String {
    // Cutting before an authority's '@' could expose the username and password.
    if input.len() > MAX_DETAIL_CHARS * 4 {
        return "***".to_owned();
    }
    if !input
        .as_bytes()
        .iter()
        .any(|b| matches!(b, b'=' | b':' | b' '))
    {
        return input.to_owned();
    }
    let mut out = if input.contains("://") && input.contains('@') {
        redact_scheme_userinfo(input)
    } else {
        input.to_owned()
    };
    let mut lower = out.to_ascii_lowercase();
    for prefix in [
        "authorization:",
        "x-session-token:",
        "x-api-key:",
        "sec-websocket-protocol:",
        "set-cookie:",
        "cookie:",
        "bearer ",
        "x-session-token=",
        "x-api-key=",
        "api_key=",
        "apikey=",
        "api_hash=",
        "phone=",
        "phone_code_hash=",
        "access_token=",
        "client_secret=",
        "token=",
        "secret=",
        "password=",
        "passwd=",
        "pass=",
        "key=",
        "bootstrap=",
        "bridge=",
    ] {
        if lower.contains(prefix) {
            out = redact_after_marker_ci(&out, &lower, prefix);
            lower = out.to_ascii_lowercase();
        }
    }
    if lower.contains('"') {
        for json_key in [
            "\"access_token\"",
            "\"client_secret\"",
            "\"api_key\"",
            "\"apikey\"",
            "\"api_hash\"",
            "\"phone_code_hash\"",
            "\"token\"",
            "\"secret\"",
            "\"password\"",
            "\"passwd\"",
            "\"pass\"",
            "\"bootstrap\"",
            "\"bridge\"",
            "\"authorization\"",
        ] {
            if lower.contains(json_key) {
                out = redact_json_key_ci(&out, &lower, json_key);
                lower = out.to_ascii_lowercase();
            }
        }
    }
    out
}

fn redact_scheme_userinfo(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find("://") {
        let prefix_end = pos + 3;
        result.push_str(&rest[..prefix_end]);
        let after = &rest[prefix_end..];
        let auth_end = after
            .find(|c: char| matches!(c, '/' | '?' | '#' | ' ' | '\t' | '\r' | '\n'))
            .unwrap_or(after.len());
        let authority = &after[..auth_end];
        if let Some(at) = authority.rfind('@') {
            result.push_str("***@");
            result.push_str(&authority[at + 1..]);
        } else {
            result.push_str(authority);
        }
        rest = &after[auth_end..];
    }
    result.push_str(rest);
    result
}

fn redact_after_marker_ci(input: &str, lower: &str, marker_lower: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find(marker_lower) {
        let pos = cursor + rel;
        let start = pos + marker_lower.len();
        result.push_str(&input[cursor..start]);
        let after = &input[start..];
        if marker_lower.ends_with(':') {
            let value = after.trim_start_matches([' ', '\t']);
            result.push_str(&after[..after.len() - value.len()]);
            let end = value.find(['\r', '\n']).unwrap_or(value.len());
            if end != 0 {
                result.push_str("***");
            }
            cursor = start + after.len() - value.len() + end;
            continue;
        }
        let key_start = input[..pos]
            .bytes()
            .rposition(|b| !(b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')))
            .map_or(0, |idx| idx + 1);
        let in_uri_query = key_start > 0 && matches!(input.as_bytes()[key_start - 1], b'?' | b'&');
        if marker_lower.ends_with('=')
            && !in_uri_query
            && let Some(&quote @ (b'"' | b'\'')) = after.as_bytes().first()
        {
            let mut escaped = false;
            result.push(char::from(quote));
            result.push_str("***");
            cursor = input.len();
            for (i, &byte) in after.as_bytes().iter().enumerate().skip(1) {
                if !escaped && byte == quote {
                    result.push(char::from(quote));
                    cursor = start + i + 1;
                    break;
                }
                escaped = !escaped && byte == b'\\';
            }
            continue;
        }
        let end = after
            .find(|c: char| matches!(c, '&' | '#' | ' ' | '\t' | '\r' | '\n' | '"'))
            .unwrap_or(after.len());
        if end > 0 {
            result.push_str("***");
        }
        cursor = start + end;
    }
    result.push_str(&input[cursor..]);
    result
}

/// Redacts JSON `"key" : <value>` entries even when whitespace appears before `:`.
fn redact_json_key_ci(input: &str, lower: &str, key_lower: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find(key_lower) {
        let pos = cursor + rel;
        let after_key = pos + key_lower.len();
        let rest = &input[after_key..];
        let ws_before_colon = rest.len() - rest.trim_start_matches([' ', '\t', '\r', '\n']).len();
        let after_ws = &rest[ws_before_colon..];
        if !after_ws.starts_with(':') {
            result.push_str(&input[cursor..after_key]);
            cursor = after_key;
            continue;
        }
        let colon_end = after_key + ws_before_colon + 1;
        result.push_str(&input[cursor..colon_end]);
        let after_colon = &input[colon_end..];
        let ws_after_colon =
            after_colon.len() - after_colon.trim_start_matches([' ', '\t', '\r', '\n']).len();
        result.push_str(&after_colon[..ws_after_colon]);
        let val_start = colon_end + ws_after_colon;
        let val = &input[val_start..];
        if let Some(b'"') = val.as_bytes().first() {
            let mut escaped = false;
            result.push('"');
            result.push_str("***");
            cursor = input.len();
            for (i, &byte) in val.as_bytes().iter().enumerate().skip(1) {
                if !escaped && byte == b'"' {
                    result.push('"');
                    cursor = val_start + i + 1;
                    break;
                }
                escaped = !escaped && byte == b'\\';
            }
        } else {
            let end = val
                .find(|c: char| matches!(c, ',' | '}' | ']' | '\r' | '\n'))
                .unwrap_or(val.len());
            if end > 0 {
                result.push_str("***");
            }
            cursor = val_start + end;
        }
    }
    result.push_str(&input[cursor..]);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_tokens_keys_and_proxy_credentials() {
        let raw = "GET https://example.com/?bridge=AbCdEf12345&secret=deadbeef socks5://alice:s3cr3t@127.0.0.1:1080 Authorization: Bearer gsk_secret123";
        let clean = redact_secrets(raw);
        assert!(!clean.contains("AbCdEf12345"));
        assert!(!clean.contains("deadbeef"));
        assert!(!clean.contains("alice"));
        assert!(!clean.contains("s3cr3t"));
        assert!(!clean.contains("gsk_secret123"));
        assert!(clean.contains("127.0.0.1:1080"));
    }

    #[test]
    fn ring_buffer_caps_at_200_entries_and_filters() {
        let log = NetLog {
            next_id: AtomicU64::new(1),
            entries: Mutex::new(VecDeque::with_capacity(MAX_ENTRIES)),
        };
        for i in 0..250 {
            log.record("http", "GET", &format!("https://host/{i}"), Some(200), i, true, "ok");
        }
        let all = log.list(500, None);
        assert_eq!(all.len(), 200);
        assert_eq!(all[0].target, "https://host/249");
        assert_eq!(all[199].target, "https://host/50");
        assert_eq!(log.list(50, Some("249")).len(), 1);
        log.clear();
        assert!(log.list(50, None).is_empty());
    }

    #[test]
    fn redacts_expanded_query_and_json_secrets() {
        let raw = r#"api_hash=abc12345&phone=+79991234567&phone_code_hash=pch999&access_token=at_live_1&client_secret=cs_1 {"token":"tok1","secret":"sec2","password":"pw3","api_key":"ak4","access_token":"at5","authorization":"Bearer auth6"}"#;
        let clean = redact_secrets(raw);
        for leaked in [
            "abc12345",
            "79991234567",
            "pch999",
            "at_live_1",
            "cs_1",
            "tok1",
            "sec2",
            "pw3",
            "ak4",
            "at5",
            "auth6",
        ] {
            assert!(
                !clean.contains(leaked),
                "secret {leaked} leaked into redacted output: {clean}"
            );
        }
    }

    #[test]
    fn redacts_socks_pass_comma_passwords_and_spaced_json_keys() {
        let raw = r#"tg://socks?server=proxy&port=1080&pass=hunter2&user=me https://host/?password=alpha,beta;gamma {"password" : "json_secret_9", "access_token"	: "tok_space_7"}"#;
        let clean = redact_secrets(raw);
        for leaked in ["hunter2", "alpha", "beta", "gamma", "json_secret_9", "tok_space_7"] {
            assert!(
                !clean.contains(leaked),
                "secret {leaked} leaked into redacted output: {clean}"
            );
        }
        assert!(clean.contains("user=me"), "non-secret query param should stay visible: {clean}");

        let apostrophe_query = "https://proxy.example/?pass=alpha'beta&refresh_token='gamma'delta&user=ok";
        let redacted = redact_secrets(apostrophe_query);
        assert!(!redacted.contains("alpha"));
        assert!(!redacted.contains("beta"));
        assert!(!redacted.contains("gamma"));
        assert!(!redacted.contains("delta"));
        assert!(redacted.contains("user=ok"));
    }

    #[test]
    fn redacts_fast_path_clean_inputs_and_bearer_without_colon() {
        assert_eq!(redact_secrets("ok"), "ok");
        assert_eq!(redact_secrets("149.154.167.50"), "149.154.167.50");
        let bearer_only = redact_secrets("Bearer top_secret_token");
        assert!(!bearer_only.contains("top_secret_token"));
        assert!(bearer_only.starts_with("Bearer ***"));
    }
}
