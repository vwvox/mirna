use std::sync::Arc;

use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::*;
use rmcp::{
    ErrorData as McpError, RoleServer, ServerHandler, ServiceExt,
    service::{NotificationContext, RequestContext},
    tool,
    tool_handler, tool_router,
};
use serde::Serialize;

use crate::Error;
use crate::other_apps::{self, ActivityEntry, OtherAppsSettings};
use anlg_agent_access as access;

#[derive(Clone)]
struct AnarlogMcpServer {
    db: Arc<anlg_db_core::Db>,
    /// Mirna's data folder, where Settings › Other apps is kept.
    dir: std::path::PathBuf,
    /// The connected app's name, from its MCP handshake.
    app: Arc<std::sync::Mutex<String>>,
    embedder: Arc<tokio::sync::OnceCell<Option<Arc<anlg_recall::Embedder>>>>,
}

#[derive(Debug, PartialEq, Eq)]
enum ResourceRequest {
    Meeting {
        meeting_id: String,
    },
    Transcript {
        meeting_id: String,
        offset: u32,
        limit: u32,
    },
    Series {
        series_id: String,
    },
}

impl AnarlogMcpServer {
    fn new(db: Arc<anlg_db_core::Db>, dir: std::path::PathBuf) -> Self {
        Self {
            db,
            dir,
            app: Arc::new(std::sync::Mutex::new(String::new())),
            embedder: Arc::new(tokio::sync::OnceCell::new()),
        }
    }

    fn app_name(&self) -> String {
        self.app
            .lock()
            .ok()
            .map(|name| name.clone())
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| "An app".to_string())
    }

    /// The person's choices in Settings › Privacy › Other apps. Every request
    /// is refused while it's off.
    fn allowed(&self) -> std::result::Result<OtherAppsSettings, McpError> {
        let settings = OtherAppsSettings::load(&self.dir);
        if !settings.enabled {
            return Err(McpError::invalid_request(
                "Other apps can't read Mirna right now. The person can turn this on in Mirna › Settings › Privacy › Other apps.",
                None,
            ));
        }
        Ok(settings)
    }

    fn record(&self, action: &str, detail: String, meeting: Option<(&str, &str)>) {
        other_apps::log(
            &self.dir,
            &ActivityEntry {
                at: other_apps::now_iso(),
                app: self.app_name(),
                action: action.to_string(),
                detail,
                meeting_id: meeting.map(|(id, _)| id.to_string()),
                meeting_title: meeting.map(|(_, title)| title.to_string()),
            },
        );
    }

    /// The note's title, if the settings let apps see it.
    async fn reachable(
        &self,
        settings: &OtherAppsSettings,
        meeting_id: &str,
    ) -> std::result::Result<String, McpError> {
        let row: Option<(String, String, i64)> = sqlx::query_as(
            "SELECT COALESCE(title, ''), COALESCE(folder_path, ''), COALESCE(locked, 0)
             FROM sessions WHERE id = ? AND deleted_at IS NULL",
        )
        .bind(meeting_id)
        .fetch_optional(self.db.pool())
        .await
        .map_err(internal_error)?;
        match row {
            Some((title, folder, 0)) if settings.allows_folder(Some(folder.as_str())) => Ok(title),
            _ => Err(McpError::invalid_params(
                format!("meeting '{meeting_id}' not found"),
                None,
            )),
        }
    }

    async fn reachable_ids(
        &self,
        settings: &OtherAppsSettings,
    ) -> std::result::Result<std::collections::HashSet<String>, McpError> {
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, COALESCE(folder_path, '') FROM sessions
             WHERE deleted_at IS NULL AND COALESCE(locked, 0) = 0",
        )
        .fetch_all(self.db.pool())
        .await
        .map_err(internal_error)?;
        Ok(rows
            .into_iter()
            .filter(|(_, folder)| settings.allows_folder(Some(folder.as_str())))
            .map(|(id, _)| id)
            .collect())
    }

    fn trim_meeting(settings: &OtherAppsSettings, meeting: &mut access::Meeting) {
        if !settings.summaries {
            meeting.note = None;
            meeting.summaries.clear();
        }
        if !settings.people {
            for participant in &mut meeting.participants {
                participant.email.clear();
                participant.job_title.clear();
                participant.organization_name.clear();
                participant.organization_id.clear();
            }
        }
    }

    async fn embedder(&self) -> Option<Arc<anlg_recall::Embedder>> {
        let dir = anlg_recall::model_dir(&self.dir.join("models"));
        self.embedder
            .get_or_init(|| async move {
                let files = anlg_recall::ModelFiles::in_dir(&dir)?;
                tokio::task::spawn_blocking(move || anlg_recall::Embedder::load(&files).ok())
                    .await
                    .ok()
                    .flatten()
                    .map(Arc::new)
            })
            .await
            .clone()
    }
}

#[tool_router]
impl AnarlogMcpServer {
    #[tool(
        title = "List meetings",
        description = "List recent Mirna meetings with pagination metadata. Use query to narrow by title or meeting id and folder_path to scope to a folder and its subfolders, then pass next_offset as offset to continue.",
        output_schema = rmcp::handler::server::tool::schema_for_type::<access::MeetingPage>(),
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_meetings(
        &self,
        Parameters(input): Parameters<access::ListMeetingsInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        let settings = self.allowed()?;
        let query = input.query.clone().unwrap_or_default();
        let mut page = access::list_meetings(self.db.pool(), input)
            .await
            .map_err(command_error)?;
        let reachable = self.reachable_ids(&settings).await?;
        page.meetings.retain(|meeting| reachable.contains(&meeting.id));
        self.record(
            "list",
            if query.is_empty() {
                format!("listed {} notes", page.meetings.len())
            } else {
                format!("listed notes matching \u{201c}{query}\u{201d}")
            },
            None,
        );
        structured(&page)
    }

    #[tool(
        title = "List folders",
        description = "List Mirna meeting folders, including empty and parent folders, with pagination metadata. Pass a returned path as list_meetings folder_path. Query matches a case-insensitive path substring.",
        output_schema = rmcp::handler::server::tool::schema_for_type::<access::FolderPage>(),
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_folders(
        &self,
        Parameters(input): Parameters<access::ListFoldersInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        let settings = self.allowed()?;
        let mut page = access::list_folders(self.db.pool(), input)
            .await
            .map_err(command_error)?;
        page.folders
            .retain(|folder| settings.allows_folder(Some(folder.path.as_str())));
        self.record("list", "listed folders".to_string(), None);
        structured(&page)
    }

    #[tool(
        title = "Get meeting",
        description = "Get one Mirna meeting with its canonical note, summaries, participants, and action items. Use get_meeting_transcript separately for transcript words.",
        output_schema = rmcp::handler::server::tool::schema_for_type::<access::LocalMeeting>(),
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_meeting(
        &self,
        Parameters(input): Parameters<access::GetMeetingInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        let settings = self.allowed()?;
        let title = self.reachable(&settings, &input.meeting_id).await?;
        let meeting_id = input.meeting_id.clone();
        let mut meeting = access::get_meeting(self.db.pool(), input)
            .await
            .map_err(command_error)?;
        Self::trim_meeting(&settings, &mut meeting);
        let meeting = access::local_meeting(self.db.pool(), meeting)
            .await
            .map_err(command_error)?;
        self.record("read", format!("read {title}"), Some((&meeting_id, &title)));
        structured(&meeting)
    }

    #[tool(
        title = "Get meeting transcript",
        description = "Get a bounded page of transcript words and readable text for a Mirna meeting. Pass pagination.next_offset as offset to continue.",
        output_schema = rmcp::handler::server::tool::schema_for_type::<access::TranscriptPage>(),
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_meeting_transcript(
        &self,
        Parameters(input): Parameters<access::GetMeetingTranscriptInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        let settings = self.allowed()?;
        if !settings.transcripts {
            return Err(McpError::invalid_request(
                "Transcripts aren't shared with other apps. The person can change this in Mirna › Settings › Privacy › Other apps.",
                None,
            ));
        }
        let title = self.reachable(&settings, &input.meeting_id).await?;
        let meeting_id = input.meeting_id.clone();
        let page = access::get_meeting_transcript(self.db.pool(), input)
            .await
            .map_err(command_error)?;
        self.record(
            "read",
            format!("read the transcript of {title}"),
            Some((&meeting_id, &title)),
        );
        structured(&page)
    }

    #[tool(
        title = "Get recurring meeting history",
        description = "List meetings in the same recurring series as the supplied meeting, newest first, with pagination metadata.",
        output_schema = rmcp::handler::server::tool::schema_for_type::<access::MeetingPage>(),
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_recurring_meeting_history(
        &self,
        Parameters(input): Parameters<access::GetRecurringMeetingHistoryInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        let settings = self.allowed()?;
        let title = self.reachable(&settings, &input.meeting_id).await?;
        let mut page = access::get_recurring_meeting_history(self.db.pool(), input)
            .await
            .map_err(command_error)?;
        let reachable = self.reachable_ids(&settings).await?;
        page.meetings.retain(|meeting| reachable.contains(&meeting.id));
        self.record("list", format!("listed the series of {title}"), None);
        structured(&page)
    }

    #[tool(
        title = "Export meeting",
        description = "Get a complete Mirna meeting export with notes, summaries, participants, action items, and transcripts.",
        output_schema = rmcp::handler::server::tool::schema_for_type::<access::MeetingExport>(),
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn export_meeting(
        &self,
        Parameters(input): Parameters<access::GetMeetingInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        let settings = self.allowed()?;
        let title = self.reachable(&settings, &input.meeting_id).await?;
        let meeting_id = input.meeting_id.clone();
        let mut export = access::get_meeting_export(self.db.pool(), input.meeting_id)
            .await
            .map_err(command_error)?;
        Self::trim_meeting(&settings, &mut export.meeting);
        if !settings.transcripts {
            export.transcripts.clear();
        }
        self.record("read", format!("read all of {title}"), Some((&meeting_id, &title)));
        structured(&export)
    }

    #[tool(
        title = "Search what was said",
        output_schema = rmcp::handler::server::tool::schema_for_type::<SearchToolOutput>(),
        description = "Search every Mirna note the person shares for what was said or written: transcripts (with speaker and time), summaries and typed notes. mode \"words\" matches the exact words, \"meaning\" finds the same idea in other words or another language (needs Mirna's on-device model), \"both\" (default) does both. Returns passages with meeting_id, title, date, speaker and time; quote them and say which note and time each came from.",
        annotations(read_only_hint = true, destructive_hint = false, idempotent_hint = true, open_world_hint = false)
    )]
    async fn search(
        &self,
        Parameters(input): Parameters<SearchToolInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        let settings = self.allowed()?;
        let mut kinds = Vec::new();
        if settings.transcripts {
            kinds.push(anlg_recall::PassageKind::Transcript);
        }
        if settings.summaries {
            kinds.push(anlg_recall::PassageKind::Summary);
            kinds.push(anlg_recall::PassageKind::Note);
        }
        if kinds.is_empty() {
            return structured(&SearchToolOutput {
                passages: Vec::new(),
                meaning_search: false,
            });
        }
        let mode = match input.mode.as_deref() {
            Some("words") => anlg_recall::SearchMode::Words,
            Some("meaning") => anlg_recall::SearchMode::Meaning,
            _ => anlg_recall::SearchMode::Both,
        };
        // Notes changed since the Mac app last indexed them (or it isn't
        // running) are brought up to date first; it's quick when nothing did.
        if let Err(error) = anlg_recall::index_changed_sessions(self.db.pool()).await {
            tracing_log(&format!("recall index: {error}"));
        }
        let embedder = if mode == anlg_recall::SearchMode::Words {
            None
        } else {
            self.embedder().await
        };
        let result = anlg_recall::search(
            self.db.pool(),
            embedder.as_deref(),
            anlg_recall::SearchInput {
                query: input.query.clone(),
                mode,
                limit: Some(input.limit.unwrap_or(10).clamp(1, 25)),
                session_ids: None,
                folder_paths: settings.folders.clone(),
                kinds: Some(kinds),
            },
        )
        .await
        .map_err(internal_error)?;
        let passages: Vec<SearchPassage> = result
            .hits
            .iter()
            .map(|hit| SearchPassage {
                meeting_id: hit.session_id.clone(),
                title: hit.session_title.clone(),
                date: hit.session_date.clone(),
                kind: hit.kind.as_str().to_string(),
                speaker: hit.speaker.clone(),
                time: hit.moment_ms.map(clock),
                text: hit.text.clone(),
            })
            .collect();
        let notes: std::collections::BTreeSet<&str> =
            result.hits.iter().map(|hit| hit.session_title.as_str()).collect();
        self.record(
            "search",
            format!(
                "searched \u{201c}{}\u{201d} and read {} passages from {}",
                input.query,
                passages.len(),
                notes.into_iter().take(3).collect::<Vec<_>>().join(", ")
            ),
            None,
        );
        structured(&SearchToolOutput {
            passages,
            meaning_search: result.model_ready && mode != anlg_recall::SearchMode::Words,
        })
    }

    #[tool(
        title = "Propose summary edit",
        description = "Propose a complete summary replacement. The proposal stays pending until a human applies it in the Mirna desktop app. Specify target_id when the meeting has multiple summaries.",
        output_schema = rmcp::handler::server::tool::schema_for_type::<access::Proposal>(),
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn propose_summary_edit(
        &self,
        Parameters(input): Parameters<ProposeSummaryInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        let settings = self.allowed()?;
        let title = self.reachable(&settings, &input.meeting_id).await?;
        self.record(
            "suggest",
            format!("suggested an edit to the summary of {{title}}"),
            Some((&input.meeting_id, &title)),
        );
        let proposal = access::create_proposal(
            self.db.pool(),
            access::CreateProposalInput {
                meeting_id: input.meeting_id,
                kind: "summary_replace".to_string(),
                target_id: input.target_id,
                content: input.content,
                source: Some("mcp".to_string()),
            },
        )
        .await
        .map_err(command_error)?;
        structured(&proposal)
    }

    #[tool(
        title = "Propose memo edit",
        description = "Propose a complete memo replacement. The proposal stays pending until a human applies it in the Mirna desktop app.",
        output_schema = rmcp::handler::server::tool::schema_for_type::<access::Proposal>(),
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn propose_memo_edit(
        &self,
        Parameters(input): Parameters<ProposeMemoInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        let settings = self.allowed()?;
        let title = self.reachable(&settings, &input.meeting_id).await?;
        self.record(
            "suggest",
            format!("suggested an edit to the typed note of {{title}}"),
            Some((&input.meeting_id, &title)),
        );
        let proposal = access::create_proposal(
            self.db.pool(),
            access::CreateProposalInput {
                meeting_id: input.meeting_id,
                kind: "memo_replace".to_string(),
                target_id: None,
                content: input.content,
                source: Some("mcp".to_string()),
            },
        )
        .await
        .map_err(command_error)?;
        structured(&proposal)
    }

    #[tool(
        title = "List proposals",
        description = "List staged Mirna meeting proposals. Defaults to pending proposals. Pass status all to include applied and declined rows, and next_offset as offset to continue.",
        output_schema = rmcp::handler::server::tool::schema_for_type::<access::ProposalPage>(),
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_proposals(
        &self,
        Parameters(input): Parameters<access::ListProposalsInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        self.allowed()?;
        let page = access::list_proposals(self.db.pool(), input)
            .await
            .map_err(command_error)?;
        structured(&page)
    }

    #[tool(
        title = "Get proposal",
        description = "Get one staged Mirna proposal, including its unified diff. The proposal is not applied.",
        output_schema = rmcp::handler::server::tool::schema_for_type::<access::Proposal>(),
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_proposal(
        &self,
        Parameters(input): Parameters<access::GetProposalInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        self.allowed()?;
        let proposal = access::get_proposal(self.db.pool(), input)
            .await
            .map_err(command_error)?;
        structured(&proposal)
    }

    #[tool(
        title = "Decline proposal",
        description = "Decline a pending proposal without changing the meeting. Applied proposals cannot be declined.",
        output_schema = rmcp::handler::server::tool::schema_for_type::<access::Proposal>(),
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn decline_proposal(
        &self,
        Parameters(input): Parameters<access::DeclineProposalInput>,
    ) -> std::result::Result<CallToolResult, McpError> {
        self.allowed()?;
        let proposal = access::decline_proposal(self.db.pool(), input)
            .await
            .map_err(command_error)?;
        structured(&proposal)
    }
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
struct ProposeSummaryInput {
    meeting_id: String,
    content: String,
    target_id: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
struct ProposeMemoInput {
    meeting_id: String,
    content: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
struct SearchToolInput {
    /// What to look for, in the words the person would use.
    query: String,
    /// "words", "meaning" or "both" (the default).
    mode: Option<String>,
    /// How many passages to return, 1 to 25 (default 10).
    limit: Option<u32>,
}

#[derive(Debug, Serialize, schemars::JsonSchema)]
struct SearchToolOutput {
    passages: Vec<SearchPassage>,
    /// Whether the search also matched by meaning.
    meaning_search: bool,
}

#[derive(Debug, Serialize, schemars::JsonSchema)]
struct SearchPassage {
    meeting_id: String,
    title: String,
    /// When the note happened, ISO 8601.
    date: String,
    /// transcript, summary or note.
    kind: String,
    /// Who said it, for transcript passages.
    speaker: String,
    /// Where in the recording, as m:ss.
    time: Option<String>,
    text: String,
}

fn tracing_log(message: &str) {
    eprintln!("[mirna mcp] {message}");
}

fn clock(ms: f64) -> String {
    let total = (ms / 1000.0) as i64;
    format!("{}:{:02}", total / 60, total % 60)
}

#[tool_handler]
impl ServerHandler for AnarlogMcpServer {
    fn get_info(&self) -> ServerInfo {
        ServerInfo::new(
            ServerCapabilities::builder()
                .enable_tools()
                .enable_resources()
                .build(),
        )
        .with_protocol_version(ProtocolVersion::V_2026_07_28)
        .with_server_info(Implementation::new("mirna", crate::VERSION))
        .with_instructions(
            "Read-only access to the person's Mirna notes: meetings, calls, lessons and voice notes recorded and kept on their own computer. Start with search to find what was said about something; quote passages and say which note and time each came from. Use list_meetings and list_folders to browse, get_meeting for a note's summary, participants and action items, and get_meeting_transcript for pages of its transcript. Some notes, transcripts or folders may be held back by the person's settings in Mirna; never guess at them. To change a note, call propose_summary_edit or propose_memo_edit: it waits for the person to accept it in Mirna. Never invent meeting titles, dates or quotes, and never claim an edit was applied.",
        )
    }

    async fn on_initialized(&self, context: NotificationContext<RoleServer>) {
        if let Some(info) = context.peer.peer_info()
            && let Ok(mut name) = self.app.lock()
        {
            *name = info
                .client_info
                .title
                .clone()
                .unwrap_or_else(|| info.client_info.name.clone());
        }
    }

    async fn list_resources(
        &self,
        params: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> std::result::Result<ListResourcesResult, McpError> {
        let settings = self.allowed()?;
        let offset = params
            .and_then(|params| params.cursor)
            .map(|cursor| {
                cursor.parse::<u32>().map_err(|_| {
                    McpError::invalid_params("resource cursor must be an integer", None)
                })
            })
            .transpose()?
            .unwrap_or(0);
        let page = access::list_meetings(
            self.db.pool(),
            access::ListMeetingsInput {
                query: None,
                series_id: None,
                folder_path: None,
                limit: Some(access::DEFAULT_LIST_LIMIT),
                offset: Some(offset),
            },
        )
        .await
        .map_err(command_error)?;
        let next_cursor = page.pagination.next_offset.map(|offset| offset.to_string());
        let reachable = self.reachable_ids(&settings).await?;
        let resources = page
            .meetings
            .into_iter()
            .filter(|meeting| reachable.contains(&meeting.id))
            .map(|meeting| {
                let name = if meeting.title.trim().is_empty() {
                    "Untitled meeting".to_string()
                } else {
                    meeting.title
                };
                Resource::new(format!("anarlog://meetings/{}", meeting.id), name)
                    .with_description("Anarlog meeting context")
                    .with_mime_type("text/markdown")
            })
            .collect();

        let mut result = ListResourcesResult::with_all_items(resources);
        result.next_cursor = next_cursor;
        Ok(result)
    }

    async fn list_resource_templates(
        &self,
        _params: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> std::result::Result<ListResourceTemplatesResult, McpError> {
        Ok(ListResourceTemplatesResult::with_all_items(vec![
            ResourceTemplate::new("anarlog://meetings/{meeting_id}", "Anarlog meeting")
                .with_description("Meeting metadata, note, summaries, people, and action items")
                .with_mime_type("text/markdown"),
            ResourceTemplate::new(
                "anarlog://meetings/{meeting_id}/transcript{?offset,limit}",
                "Anarlog meeting transcript",
            )
            .with_description("A bounded page of meeting transcript text")
            .with_mime_type("text/plain"),
            ResourceTemplate::new("anarlog://series/{series_id}", "Anarlog meeting series")
                .with_description("Recurring meeting history")
                .with_mime_type("text/markdown"),
        ]))
    }

    async fn read_resource(
        &self,
        params: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> std::result::Result<ReadResourceResponse, McpError> {
        let settings = self.allowed()?;
        let request = parse_resource_uri(&params.uri)?;
        let contents = match request {
            ResourceRequest::Meeting { meeting_id } => {
                let title = self.reachable(&settings, &meeting_id).await?;
                self.record("read", format!("read {title}"), Some((&meeting_id, &title)));
                let mut meeting =
                    access::get_meeting(self.db.pool(), access::GetMeetingInput { meeting_id })
                        .await
                        .map_err(command_error)?;
                Self::trim_meeting(&settings, &mut meeting);
                ResourceContents::text(meeting.to_markdown(), params.uri)
                    .with_mime_type("text/markdown")
            }
            ResourceRequest::Transcript {
                meeting_id,
                offset,
                limit,
            } => {
                if !settings.transcripts {
                    return Err(McpError::invalid_request("Transcripts aren't shared with other apps.", None));
                }
                let title = self.reachable(&settings, &meeting_id).await?;
                self.record(
                    "read",
                    format!("read the transcript of {title}"),
                    Some((&meeting_id, &title)),
                );
                let page = access::get_meeting_transcript(
                    self.db.pool(),
                    access::GetMeetingTranscriptInput {
                        meeting_id,
                        offset: Some(offset),
                        limit: Some(limit),
                    },
                )
                .await
                .map_err(command_error)?;
                ResourceContents::text(page.text, params.uri).with_mime_type("text/plain")
            }
            ResourceRequest::Series { series_id } => {
                let page = access::list_meetings(
                    self.db.pool(),
                    access::ListMeetingsInput {
                        query: None,
                        series_id: Some(series_id),
                        folder_path: None,
                        limit: Some(100),
                        offset: Some(0),
                    },
                )
                .await
                .map_err(command_error)?;
                let reachable = self.reachable_ids(&settings).await?;
                let text = page
                    .meetings
                    .into_iter()
                    .filter(|meeting| reachable.contains(&meeting.id))
                    .map(|meeting| {
                        let title = if meeting.title.is_empty() {
                            "Untitled"
                        } else {
                            &meeting.title
                        };
                        let date = if meeting.started_at.is_empty() {
                            &meeting.created_at
                        } else {
                            &meeting.started_at
                        };
                        format!("- {date} — [{title}](anarlog://meetings/{})", meeting.id)
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                ResourceContents::text(text, params.uri).with_mime_type("text/markdown")
            }
        };

        Ok(ReadResourceResult::new(vec![contents]).into())
    }
}

pub async fn serve(db: Arc<anlg_db_core::Db>, dir: std::path::PathBuf) -> crate::Result<()> {
    let running = AnarlogMcpServer::new(db, dir)
        .serve(rmcp::transport::stdio())
        .await
        .map_err(|error| Error::operation("start MCP server", error.to_string()))?;
    running
        .waiting()
        .await
        .map_err(|error| Error::operation("run MCP server", error.to_string()))?;
    Ok(())
}

fn parse_resource_uri(uri: &str) -> std::result::Result<ResourceRequest, McpError> {
    let url = url::Url::parse(uri)
        .map_err(|_| McpError::invalid_params("invalid Anarlog resource URI", None))?;
    if url.scheme() != "anarlog" {
        return Err(McpError::invalid_params(
            "resource URI must use the anarlog scheme",
            None,
        ));
    }
    let host = url
        .host_str()
        .ok_or_else(|| McpError::invalid_params("resource URI is missing a type", None))?;
    let segments = url
        .path_segments()
        .map(|segments| {
            segments
                .filter(|segment| !segment.is_empty())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    match (host, segments.as_slice()) {
        ("meetings", [meeting_id]) => Ok(ResourceRequest::Meeting {
            meeting_id: (*meeting_id).to_string(),
        }),
        ("meetings", [meeting_id, "transcript"]) => {
            let mut offset = 0;
            let mut limit = access::DEFAULT_TRANSCRIPT_LIMIT;
            for (key, value) in url.query_pairs() {
                match key.as_ref() {
                    "offset" => {
                        offset = value.parse().map_err(|_| {
                            McpError::invalid_params("transcript offset must be an integer", None)
                        })?;
                    }
                    "limit" => {
                        limit = value.parse::<u32>().map_err(|_| {
                            McpError::invalid_params("transcript limit must be an integer", None)
                        })?;
                    }
                    _ => {}
                }
            }
            Ok(ResourceRequest::Transcript {
                meeting_id: (*meeting_id).to_string(),
                offset,
                limit: limit.clamp(1, access::MAX_TRANSCRIPT_LIMIT),
            })
        }
        ("series", [series_id]) => Ok(ResourceRequest::Series {
            series_id: (*series_id).to_string(),
        }),
        _ => Err(McpError::invalid_params(
            "unsupported Anarlog resource URI",
            None,
        )),
    }
}

fn structured(value: &impl Serialize) -> std::result::Result<CallToolResult, McpError> {
    serde_json::to_value(value)
        .map(CallToolResult::structured)
        .map_err(internal_error)
}

fn internal_error(error: impl std::fmt::Display) -> McpError {
    McpError::internal_error(error.to_string(), None)
}

fn command_error(error: access::Error) -> McpError {
    match error {
        access::Error::NotFound(what) => {
            McpError::invalid_params(format!("{what} not found"), None)
        }
        other => internal_error(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A server whose Settings › Other apps are on, as after the person turns
    /// them on. The folder lives as long as the test process.
    fn test_server(db: anlg_db_core::Db) -> AnarlogMcpServer {
        let dir = tempfile::tempdir().unwrap().keep();
        std::fs::write(
            dir.join(other_apps::SETTINGS_FILE),
            r#"{"enabled":true,"summaries":true,"transcripts":true,"people":true}"#,
        )
        .unwrap();
        AnarlogMcpServer::new(Arc::new(db), dir)
    }
    use rmcp::transport::{IntoTransport, Transport};
    use serde_json::Value;

    #[test]
    fn parses_supported_resource_uris_and_bounds_transcript_limit() {
        assert_eq!(
            parse_resource_uri("anarlog://meetings/meeting-1").unwrap(),
            ResourceRequest::Meeting {
                meeting_id: "meeting-1".to_string()
            }
        );
        assert_eq!(
            parse_resource_uri("anarlog://meetings/meeting-1/transcript?offset=4&limit=900")
                .unwrap(),
            ResourceRequest::Transcript {
                meeting_id: "meeting-1".to_string(),
                offset: 4,
                limit: access::MAX_TRANSCRIPT_LIMIT,
            }
        );
        assert!(parse_resource_uri("file:///tmp/meeting").is_err());
    }

    #[tokio::test]
    async fn list_tool_returns_structured_meeting_data() {
        let db = anlg_db_core::Db::connect_memory_plain().await.unwrap();
        anlg_db_app::prepare_schema(&db).await.unwrap();
        sqlx::query(
            "INSERT INTO sessions (id, title, started_at, folder_path)
             VALUES
             ('meeting-1', 'Planning', '2026-07-13', 'Clients/ACME'),
             ('meeting-2', 'Planning retro', '2026-07-12', '')",
        )
        .execute(db.pool())
        .await
        .unwrap();
        let server = test_server(db);

        let result = server
            .list_meetings(Parameters(access::ListMeetingsInput {
                query: Some("plan".to_string()),
                series_id: None,
                folder_path: Some("Clients".to_string()),
                limit: None,
                offset: None,
            }))
            .await
            .unwrap();

        let meetings = result.structured_content.unwrap();
        assert_eq!(meetings["meetings"][0]["id"], "meeting-1");
        assert_eq!(meetings["meetings"][0]["title"], "Planning");
        assert_eq!(meetings["meetings"][0]["folder_path"], "Clients/ACME");
        assert_eq!(meetings["pagination"]["returned"], 1);
        assert!(meetings["pagination"]["next_offset"].is_null());

        let unfiled = server
            .get_meeting(Parameters(access::GetMeetingInput {
                meeting_id: "meeting-2".to_string(),
            }))
            .await
            .unwrap()
            .structured_content
            .unwrap();
        assert!(unfiled["folder_path"].is_null());

        let folders = server
            .list_folders(Parameters(access::ListFoldersInput::default()))
            .await
            .unwrap()
            .structured_content
            .unwrap();
        assert_eq!(folders["folders"][1]["path"], "Clients/ACME");
        assert_eq!(folders["folders"][1]["name"], "ACME");
        assert_eq!(folders["folders"][1]["parent_path"], "Clients");
        assert!(folders["folders"][0]["parent_path"].is_null());

        let invalid = server
            .list_meetings(Parameters(access::ListMeetingsInput {
                folder_path: Some("/Clients".to_string()),
                ..Default::default()
            }))
            .await;
        assert!(invalid.is_err());
    }

    #[tokio::test]
    async fn other_apps_settings_gate_scope_and_log_every_request() {
        let db = anlg_db_core::Db::connect_memory_plain().await.unwrap();
        anlg_db_app::prepare_schema(&db).await.unwrap();
        sqlx::query(
            "INSERT INTO sessions (id, title, started_at, folder_path, locked)
             VALUES ('m1', 'Lunch with Marta', '2026-11-12', 'Podcast', 0),
                    ('m2', 'Roadmap sync', '2026-11-18', 'Work', 0),
                    ('m3', 'Private', '2026-11-19', 'Podcast', 1)",
        )
        .execute(db.pool())
        .await
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let server = AnarlogMcpServer::new(Arc::new(db), dir.path().to_path_buf());

        // Off until the person turns it on.
        assert!(server.list_meetings(Parameters(Default::default())).await.is_err());

        std::fs::write(
            dir.path().join(other_apps::SETTINGS_FILE),
            r#"{"enabled":true,"folders":["Podcast"],"summaries":true,"transcripts":false}"#,
        )
        .unwrap();
        let page = server
            .list_meetings(Parameters(Default::default()))
            .await
            .unwrap()
            .structured_content
            .unwrap();
        let ids: Vec<&str> = page["meetings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|meeting| meeting["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["m1"], "Work is out of scope and m3 is locked");

        for hidden in ["m2", "m3"] {
            assert!(
                server
                    .get_meeting(Parameters(access::GetMeetingInput {
                        meeting_id: hidden.into()
                    }))
                    .await
                    .is_err()
            );
        }
        assert!(
            server
                .get_meeting_transcript(Parameters(access::GetMeetingTranscriptInput {
                    meeting_id: "m1".into(),
                    offset: None,
                    limit: None,
                }))
                .await
                .is_err(),
            "transcripts are switched off"
        );
        server
            .get_meeting(Parameters(access::GetMeetingInput { meeting_id: "m1".into() }))
            .await
            .unwrap();

        let log = std::fs::read_to_string(dir.path().join(other_apps::ACTIVITY_FILE)).unwrap();
        assert!(log.contains("read Lunch with Marta"));
        assert_eq!(log.lines().count(), 2);
    }

    #[tokio::test]
    async fn client_server_handshake_lists_tools_and_resources() {
        let db = anlg_db_core::Db::connect_memory_plain().await.unwrap();
        anlg_db_app::prepare_schema(&db).await.unwrap();
        sqlx::query(
            "INSERT INTO sessions (id, title, started_at) VALUES ('meeting-1', 'Planning', '2026-07-13')",
        )
        .execute(db.pool())
        .await
        .unwrap();
        let (server_transport, client_transport) = tokio::io::duplex(64 * 1024);
        let server = test_server(db);
        let info = server.get_info();
        let server_handle = tokio::spawn(async move { server.serve(server_transport).await });

        let client = ().serve(client_transport).await.unwrap();
        let tools = client.list_all_tools().await.unwrap();
        let templates = client.list_all_resource_templates().await.unwrap();
        let resources = client.list_all_resources().await.unwrap();
        insta::assert_json_snapshot!(
            "mcp_contract",
            canonicalize_json(serde_json::json!({
                "protocol_version": info.protocol_version,
                "instructions": info.instructions,
                "tools": tools,
                "resource_templates": templates,
            }))
        );

        let mut tool_names = tools
            .iter()
            .map(|tool| tool.name.to_string())
            .collect::<Vec<_>>();
        tool_names.sort();
        assert_eq!(
            tool_names,
            [
                "decline_proposal",
                "export_meeting",
                "get_meeting",
                "get_meeting_transcript",
                "get_proposal",
                "get_recurring_meeting_history",
                "list_folders",
                "list_meetings",
                "list_proposals",
                "propose_memo_edit",
                "propose_summary_edit",
                "search",
            ]
        );
        let mcp_skill = include_str!("../../../skills/anarlog/references/mcp.md");
        for tool_name in &tool_names {
            assert!(
                mcp_skill.contains(tool_name),
                "Anarlog skill is missing `{tool_name}`"
            );
        }
        for tool in tools {
            assert!(
                tool.input_schema
                    .get("properties")
                    .and_then(Value::as_object)
                    .is_some(),
                "tool input properties"
            );
            assert_eq!(
                tool.output_schema
                    .as_ref()
                    .and_then(|schema| schema.get("type"))
                    .and_then(Value::as_str),
                Some("object")
            );
            let annotations = tool.annotations.expect("tool annotations");
            let write_tool = matches!(
                tool.name.as_ref(),
                "propose_summary_edit"
                    | "propose_memo_edit"
                    | "decline_proposal"
                    | "import_recording"
            );
            assert_eq!(annotations.read_only_hint, Some(!write_tool));
            assert_eq!(annotations.destructive_hint, Some(false));
            assert_eq!(annotations.idempotent_hint, Some(!write_tool));
            assert_eq!(
                annotations.open_world_hint,
                Some(tool.name == "import_recording")
            );
        }

        let mut template_contract = templates
            .iter()
            .map(|template| {
                (
                    template.name.clone(),
                    template.uri_template.clone(),
                    template.annotations.clone(),
                )
            })
            .collect::<Vec<_>>();
        template_contract.sort_by(|left, right| left.1.cmp(&right.1));
        assert_eq!(
            template_contract,
            [
                (
                    "Anarlog meeting".to_string(),
                    "anarlog://meetings/{meeting_id}".to_string(),
                    None,
                ),
                (
                    "Anarlog meeting transcript".to_string(),
                    "anarlog://meetings/{meeting_id}/transcript{?offset,limit}".to_string(),
                    None,
                ),
                (
                    "Anarlog meeting series".to_string(),
                    "anarlog://series/{series_id}".to_string(),
                    None,
                ),
            ]
        );
        for (_, uri, _) in &template_contract {
            assert!(mcp_skill.contains(uri), "Anarlog skill is missing `{uri}`");
        }
        assert_eq!(resources.len(), 1);
        assert_eq!(resources[0].name, "Planning");
        assert_eq!(resources[0].uri, "anarlog://meetings/meeting-1");
        assert!(resources[0].annotations.is_none());

        client.cancel().await.unwrap();
        let server = server_handle.await.unwrap().unwrap();
        server.cancel().await.unwrap();
    }

    #[tokio::test]
    async fn current_client_discovers_and_lists_tools_without_initialize() {
        let db = anlg_db_core::Db::connect_memory_plain().await.unwrap();
        anlg_db_app::prepare_schema(&db).await.unwrap();
        let (server_transport, client_transport) = tokio::io::duplex(64 * 1024);
        let server = test_server(db);
        let server_task =
            tokio::spawn(async move { server.serve(server_transport).await.unwrap() });
        let mut client = IntoTransport::<rmcp::RoleClient, _, _>::into_transport(client_transport);

        let mut discover = DiscoverRequest::new(DiscoverRequestParams {});
        discover.extensions.insert(current_client_meta());
        client
            .send(ClientJsonRpcMessage::request(
                ClientRequest::DiscoverRequest(discover),
                RequestId::Number(1),
            ))
            .await
            .unwrap();
        let discover = client.receive().await.unwrap();
        let discover = serde_json::to_value(discover).unwrap();
        assert!(
            discover["result"]["supportedVersions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|version| version == "2026-07-28")
        );

        let mut list_tools = ListToolsRequest {
            method: Default::default(),
            params: None,
            extensions: Default::default(),
        };
        list_tools.extensions.insert(current_client_meta());
        client
            .send(ClientJsonRpcMessage::request(
                ClientRequest::ListToolsRequest(list_tools),
                RequestId::Number(2),
            ))
            .await
            .unwrap();
        let tools = client.receive().await.unwrap();
        let tools = serde_json::to_value(tools).unwrap();
        assert_eq!(tools["result"]["resultType"], "complete");
        assert_eq!(tools["result"]["tools"].as_array().unwrap().len(), 12);

        drop(client);
        server_task.await.unwrap().cancel().await.unwrap();
    }

    fn current_client_meta() -> RequestMetaObject {
        RequestMetaObject::with_client_context(
            ProtocolVersion::V_2026_07_28,
            Implementation::new("anarlog-test", "1.0.0"),
            ClientCapabilities::default(),
        )
    }

    fn canonicalize_json(value: Value) -> Value {
        match value {
            Value::Object(object) => Value::Object(
                object
                    .into_iter()
                    .map(|(key, value)| (key, canonicalize_json(value)))
                    .collect::<std::collections::BTreeMap<_, _>>()
                    .into_iter()
                    .collect(),
            ),
            Value::Array(values) => {
                Value::Array(values.into_iter().map(canonicalize_json).collect())
            }
            value => value,
        }
    }
}
