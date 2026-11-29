# MCP tools and resources

Mirna's MCP server only reads, and only while the person has turned on Settings › Privacy › Other apps. It can be limited to some folders, and to summaries or transcripts; locked notes and audio are never shared. Proposal tools stage edits that wait for the person; they never apply them.

| Tool                            | Use                                                                                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `search`                        | Find what was said or written, by exact `words`, by `meaning` (other words or another language), or `both`. Start here. Quote passages with their note and time. |
| `list_meetings`                 | Find recent meetings by title, ID fragment, or recurring series. An empty list means none matched; do not invent meetings. |
| `list_folders`                  | List local meeting folder paths. Pass a returned `path` as `list_meetings` `folder_path` to include its subfolders.        |
| `get_meeting`                   | Read metadata, canonical note, summaries, participants, and action items.                                                  |
| `get_meeting_transcript`        | Read a transcript page. Start with `limit: 200`; continue from `pagination.next_offset` only as needed.                    |
| `get_recurring_meeting_history` | Find meetings from the same recurring series as a known meeting.                                                           |
| `export_meeting`                | Read the complete meeting record including transcripts. Use only when smaller reads are insufficient.                      |
| `propose_summary_edit`          | Stage a complete summary replacement. Pass `target_id` when multiple summaries exist.                                      |
| `propose_memo_edit`             | Stage a complete memo replacement.                                                                                         |
| `list_proposals`                | List staged proposals. Defaults to `status: pending`.                                                                      |
| `get_proposal`                  | Read one proposal and its unified `diff`.                                                                                  |
| `decline_proposal`              | Discard a pending proposal without changing the meeting. Applied proposals cannot be declined.                             |

Local meeting objects include `folder_path`; it is `null` for meetings outside a folder.

Meeting exports can include optional `speakers` and `speaker_context` fields for transcript rendering. Older or trimmed Cloud snapshots may omit them; do not infer a speaker name when the export lacks evidence.

Transcript limits are measured in words. The default is 200 and the maximum is 500.

Available resources:

- `anarlog://meetings/{meeting_id}`
- `anarlog://meetings/{meeting_id}/transcript{?offset,limit}`
- `anarlog://series/{series_id}`

Prefer tools when the workflow needs structured JSON. Use resources when the client needs concise Markdown or plain-text context. Transcript resources default to 200 words (cap 500) and return plain text only.
