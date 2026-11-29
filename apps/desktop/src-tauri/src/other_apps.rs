//! Settings › Privacy › Other apps: lets AI apps on this Mac (Claude Desktop,
//! Claude Code, anything that speaks MCP) search and read the notes the
//! person chooses, through the bundled `mirna mcp` server. Off until turned
//! on. The server reads `other-apps.json` on every request and logs each one
//! to `other-apps-activity.jsonl`, both next to the database.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const SETTINGS_FILE: &str = "other-apps.json";
const ACTIVITY_FILE: &str = "other-apps-activity.jsonl";
const SERVER_NAME: &str = "mirna";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase", default)]
pub struct OtherAppsSettings {
    pub enabled: bool,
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

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum OtherAppClient {
    ClaudeDesktop,
    ClaudeCode,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OtherAppStatus {
    pub client: OtherAppClient,
    pub installed: bool,
    pub connected: bool,
    pub last_asked: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OtherAppsOverview {
    pub settings: OtherAppsSettings,
    pub clients: Vec<OtherAppStatus>,
    /// The command other apps run, `<path> mcp`.
    pub command: String,
    pub activity: Vec<ActivityEntry>,
}

fn data_dir<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|error| error.to_string())
}

pub fn load_settings(dir: &Path) -> OtherAppsSettings {
    std::fs::read_to_string(dir.join(SETTINGS_FILE))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    let partial = path.with_extension("partial");
    std::fs::write(&partial, text).map_err(|error| error.to_string())?;
    std::fs::rename(&partial, path).map_err(|error| error.to_string())
}

pub fn read_activity(dir: &Path, limit: usize) -> Vec<ActivityEntry> {
    let Ok(text) = std::fs::read_to_string(dir.join(ACTIVITY_FILE)) else {
        return Vec::new();
    };
    let mut entries: Vec<ActivityEntry> = text
        .lines()
        .filter_map(|line| serde_json::from_str::<ActivityEntry>(line).ok())
        .collect();
    entries.reverse();
    entries.truncate(limit);
    for entry in &mut entries {
        entry.app = friendly_app_name(&entry.app);
    }
    entries
}

/// MCP clients introduce themselves by id; show the name people know.
fn friendly_app_name(name: &str) -> String {
    match name {
        "claude-ai" | "Claude" => "Claude Desktop".to_string(),
        "claude-code" => "Claude Code".to_string(),
        other => other.to_string(),
    }
}

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_default()
}

fn claude_desktop_config() -> PathBuf {
    home().join("Library/Application Support/Claude/claude_desktop_config.json")
}

fn claude_code_config() -> PathBuf {
    home().join(".claude.json")
}

fn claude_code_binary() -> Option<PathBuf> {
    [
        home().join(".local/bin/claude"),
        PathBuf::from("/opt/homebrew/bin/claude"),
        PathBuf::from("/usr/local/bin/claude"),
    ]
    .into_iter()
    .find(|path| path.exists())
}

fn has_server(config: &Path) -> bool {
    std::fs::read_to_string(config)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|json| json.get("mcpServers").cloned())
        .is_some_and(|servers| servers.get(SERVER_NAME).is_some())
}

fn client_status(client: OtherAppClient, activity: &[ActivityEntry]) -> OtherAppStatus {
    let (installed, connected, name) = match client {
        OtherAppClient::ClaudeDesktop => (
            Path::new("/Applications/Claude.app").exists() || claude_desktop_config().exists(),
            has_server(&claude_desktop_config()),
            "Claude Desktop",
        ),
        OtherAppClient::ClaudeCode => (
            claude_code_binary().is_some(),
            has_server(&claude_code_config()),
            "Claude Code",
        ),
    };
    OtherAppStatus {
        client,
        installed,
        connected,
        last_asked: activity
            .iter()
            .find(|entry| entry.app == name)
            .map(|entry| entry.at.clone()),
    }
}

fn command_path<R: tauri::Runtime>(app: &AppHandle<R>) -> String {
    crate::embedded_cli::check(app).install_path
}

pub fn overview<R: tauri::Runtime>(
    app: &AppHandle<R>) -> Result<OtherAppsOverview, String> {
    let dir = data_dir(app)?;
    let activity = read_activity(&dir, 50);
    let clients = [OtherAppClient::ClaudeDesktop, OtherAppClient::ClaudeCode]
        .into_iter()
        .map(|client| client_status(client, &activity))
        .collect();
    Ok(OtherAppsOverview {
        settings: load_settings(&dir),
        clients,
        command: format!("{} mcp", command_path(app)),
        activity: activity.into_iter().take(12).collect(),
    })
}

pub fn set_settings<R: tauri::Runtime>(
    app: &AppHandle<R>, settings: OtherAppsSettings) -> Result<(), String> {
    let dir = data_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let text = serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?;
    write_atomic(&dir.join(SETTINGS_FILE), &text)?;
    if settings.enabled {
        // The server runs from the command installed in ~/.local/bin.
        let status = crate::embedded_cli::check(app);
        if !matches!(status.state, crate::embedded_cli::EmbeddedCliState::Installed) {
            crate::embedded_cli::install(app)?;
        }
    }
    Ok(())
}

pub fn connect<R: tauri::Runtime>(
    app: &AppHandle<R>, client: OtherAppClient) -> Result<(), String> {
    let status = crate::embedded_cli::check(app);
    if !matches!(status.state, crate::embedded_cli::EmbeddedCliState::Installed) {
        crate::embedded_cli::install(app)?;
    }
    let command = command_path(app);
    match client {
        OtherAppClient::ClaudeDesktop => {
            edit_mcp_servers(&claude_desktop_config(), |servers| {
                servers.insert(
                    SERVER_NAME.to_string(),
                    serde_json::json!({ "command": command, "args": ["mcp"] }),
                );
            })
        }
        OtherAppClient::ClaudeCode => {
            let binary = claude_code_binary().ok_or("Claude Code isn't installed on this Mac.")?;
            run(&binary, &["mcp", "add", "--scope", "user", SERVER_NAME, "--", &command, "mcp"])
        }
    }
}

pub fn disconnect(client: OtherAppClient) -> Result<(), String> {
    match client {
        OtherAppClient::ClaudeDesktop => edit_mcp_servers(&claude_desktop_config(), |servers| {
            servers.remove(SERVER_NAME);
        }),
        OtherAppClient::ClaudeCode => {
            let binary = claude_code_binary().ok_or("Claude Code isn't installed on this Mac.")?;
            run(&binary, &["mcp", "remove", "--scope", "user", SERVER_NAME])
        }
    }
}

fn run(binary: &Path, args: &[&str]) -> Result<(), String> {
    let output = std::process::Command::new(binary)
        .args(args)
        .output()
        .map_err(|error| error.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

/// Changes only the `mcpServers` entry of an app's JSON config, keeping
/// everything else as it was.
fn edit_mcp_servers(
    path: &Path,
    change: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>),
) -> Result<(), String> {
    let mut json = match std::fs::read_to_string(path) {
        Ok(text) if !text.trim().is_empty() => serde_json::from_str::<serde_json::Value>(&text)
            .map_err(|_| format!("{} isn't valid JSON, so Mirna left it alone.", path.display()))?,
        _ => serde_json::json!({}),
    };
    let object = json
        .as_object_mut()
        .ok_or_else(|| format!("{} isn't a JSON object.", path.display()))?;
    let servers = object
        .entry("mcpServers")
        .or_insert_with(|| serde_json::json!({}));
    let servers = servers
        .as_object_mut()
        .ok_or("mcpServers isn't a JSON object.")?;
    change(servers);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let text = serde_json::to_string_pretty(&json).map_err(|error| error.to_string())?;
    write_atomic(path, &text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edits_only_the_mirna_server_entry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(
            &path,
            r#"{"theme":"dark","mcpServers":{"other":{"command":"x"}}}"#,
        )
        .unwrap();
        edit_mcp_servers(&path, |servers| {
            servers.insert("mirna".into(), serde_json::json!({"command": "/bin/mirna", "args": ["mcp"]}));
        })
        .unwrap();
        let json: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(json["theme"], "dark");
        assert_eq!(json["mcpServers"]["other"]["command"], "x");
        assert_eq!(json["mcpServers"]["mirna"]["args"][0], "mcp");
        assert!(has_server(&path));

        edit_mcp_servers(&path, |servers| {
            servers.remove("mirna");
        })
        .unwrap();
        assert!(!has_server(&path));
    }

    #[test]
    fn refuses_to_rewrite_a_broken_config() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, "{not json").unwrap();
        assert!(edit_mcp_servers(&path, |_| {}).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{not json");
    }

    #[test]
    fn activity_reads_newest_first_with_friendly_names() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(ACTIVITY_FILE),
            "{\"at\":\"2026-11-29T10:42:00Z\",\"app\":\"claude-ai\",\"action\":\"search\",\"detail\":\"one\"}\n\
             {\"at\":\"2026-11-29T10:44:00Z\",\"app\":\"claude-code\",\"action\":\"read\",\"detail\":\"two\"}\n",
        )
        .unwrap();
        let entries = read_activity(dir.path(), 10);
        assert_eq!(entries[0].detail, "two");
        assert_eq!(entries[0].app, "Claude Code");
        assert_eq!(entries[1].app, "Claude Desktop");
    }
}
