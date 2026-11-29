//! What Settings › Privacy › Other apps allows, and the log of what apps
//! asked. The desktop app writes `other-apps.json` next to the database; the
//! MCP server reads it on every request, so turning it off takes effect at
//! once, and appends each request to `other-apps-activity.jsonl`.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const SETTINGS_FILE: &str = "other-apps.json";
pub const ACTIVITY_FILE: &str = "other-apps-activity.jsonl";
/// Keep the log to the last few hundred requests.
const MAX_ACTIVITY_BYTES: u64 = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OtherAppsSettings {
    pub enabled: bool,
    /// None means every note; otherwise only notes in these folders.
    pub folders: Option<Vec<String>>,
    pub summaries: bool,
    pub transcripts: bool,
    pub people: bool,
}

impl Default for OtherAppsSettings {
    fn default() -> Self {
        OtherAppsSettings {
            enabled: false,
            folders: None,
            summaries: true,
            transcripts: true,
            people: false,
        }
    }
}

impl OtherAppsSettings {
    pub fn load(dir: &Path) -> Self {
        std::fs::read_to_string(dir.join(SETTINGS_FILE))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    /// Whether a note in `folder_path` is within reach.
    pub fn allows_folder(&self, folder_path: Option<&str>) -> bool {
        let Some(folders) = self.folders.as_ref() else {
            return true;
        };
        let path = folder_path.unwrap_or("").trim_matches('/');
        folders.iter().any(|allowed| {
            let allowed = allowed.trim_matches('/');
            !allowed.is_empty() && (path == allowed || path.starts_with(&format!("{allowed}/")))
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    pub at: String,
    pub app: String,
    pub action: String,
    pub detail: String,
    #[serde(default)]
    pub meeting_id: Option<String>,
    #[serde(default)]
    pub meeting_title: Option<String>,
}

pub fn log(dir: &Path, entry: &ActivityEntry) {
    let path = dir.join(ACTIVITY_FILE);
    if std::fs::metadata(&path).is_ok_and(|meta| meta.len() > MAX_ACTIVITY_BYTES) {
        trim(&path);
    }
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    else {
        return;
    };
    if let Ok(line) = serde_json::to_string(entry) {
        let _ = writeln!(file, "{line}");
    }
}

fn trim(path: &PathBuf) {
    let Ok(text) = std::fs::read_to_string(path) else {
        return;
    };
    let lines: Vec<&str> = text.lines().collect();
    let keep = lines.len().saturating_sub(lines.len() / 2);
    let tail = lines[lines.len() - keep..].join("\n");
    let _ = std::fs::write(path, format!("{tail}\n"));
}

pub fn now_iso() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    // RFC 3339 in UTC without pulling in a date crate.
    let secs = now.as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let (y, mo, d) = civil_from_days(days);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_by_default_and_folders_scope_subfolders() {
        let dir = tempfile::tempdir().unwrap();
        let settings = OtherAppsSettings::load(dir.path());
        assert!(!settings.enabled);
        assert!(settings.allows_folder(None));

        let scoped = OtherAppsSettings {
            enabled: true,
            folders: Some(vec!["Podcast".into(), "Mandarin".into()]),
            ..Default::default()
        };
        assert!(scoped.allows_folder(Some("Podcast")));
        assert!(scoped.allows_folder(Some("Mandarin/Lessons")));
        assert!(!scoped.allows_folder(Some("Work")));
        assert!(!scoped.allows_folder(None));
    }

    #[test]
    fn logs_one_line_per_request() {
        let dir = tempfile::tempdir().unwrap();
        for detail in ["one", "two"] {
            log(
                dir.path(),
                &ActivityEntry {
                    at: now_iso(),
                    app: "Claude".into(),
                    action: "search".into(),
                    detail: detail.into(),
                    meeting_id: None,
                    meeting_title: None,
                },
            );
        }
        let text = std::fs::read_to_string(dir.path().join(ACTIVITY_FILE)).unwrap();
        assert_eq!(text.lines().count(), 2);
        assert!(now_iso().ends_with('Z'));
    }
}
