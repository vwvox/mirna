use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};

use crate::embed::{EMBED_MODEL_ID, EmbedKind, Embedder, to_blob};
use crate::passages::passages_from_export;
use crate::{Error, Result};

/// What changes a note's passages: its own row, its transcripts, its summary
/// and typed note, and the names of the people speaking in it.
const SIGNATURES_SQL: &str = "
SELECT s.id AS id,
  COALESCE(s.updated_at, '') || '|' || COALESCE(s.locked, 0) || '|' ||
  COALESCE((SELECT MAX(t.updated_at) || ':' || COUNT(*) FROM transcripts t
            WHERE t.session_id = s.id AND t.deleted_at IS NULL), '') || '|' ||
  COALESCE((SELECT MAX(d.updated_at) || ':' || COUNT(*) FROM session_documents d
            WHERE d.session_id = s.id AND d.deleted_at IS NULL
              AND d.kind IN ('summary', 'template_output', 'note')), '') || '|' ||
  COALESCE((SELECT MAX(h.updated_at) FROM humans h), '') AS signature
FROM sessions s
WHERE s.deleted_at IS NULL
  -- A note still being recorded is indexed once its transcript is final.
  AND NOT EXISTS (
    SELECT 1 FROM transcripts t
    JOIN transcript_live_state l ON l.transcript_id = t.id
    WHERE t.session_id = s.id AND t.deleted_at IS NULL
  )";

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct IndexReport {
    pub notes_indexed: u32,
    pub notes_removed: u32,
    pub passages_written: u32,
}

/// Rebuilds the passages of every note whose content changed since the last
/// run, and drops those of deleted notes. Safe to call often.
pub async fn index_changed_sessions(pool: &SqlitePool) -> Result<IndexReport> {
    let current: Vec<(String, String)> = sqlx::query(SIGNATURES_SQL)
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|row| (row.get::<String, _>("id"), row.get::<String, _>("signature")))
        .collect();
    let known: HashMap<String, String> =
        sqlx::query("SELECT session_id, source_signature FROM recall_sessions")
            .fetch_all(pool)
            .await?
            .into_iter()
            .map(|row| (row.get::<String, _>(0), row.get::<String, _>(1)))
            .collect();

    let mut report = IndexReport::default();
    let live: HashSet<&str> = current.iter().map(|(id, _)| id.as_str()).collect();
    for (id, signature) in &current {
        if known.get(id) == Some(signature) {
            continue;
        }
        report.passages_written += index_session(pool, id, signature).await?;
        report.notes_indexed += 1;
    }
    for id in known.keys() {
        if !live.contains(id.as_str()) {
            remove_session(pool, id).await?;
            report.notes_removed += 1;
        }
    }
    Ok(report)
}

async fn remove_session(pool: &SqlitePool, session_id: &str) -> Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM recall_passages WHERE session_id = ?")
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM recall_sessions WHERE session_id = ?")
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// Writes one note's passages, keeping the embeddings of passages whose text
/// didn't change so a renamed speaker doesn't mean embedding it all again.
/// A locked or missing note ends up with no passages.
pub async fn index_session(pool: &SqlitePool, session_id: &str, signature: &str) -> Result<u32> {
    let export = match anlg_agent_access::get_meeting_export(pool, session_id.to_string()).await {
        Ok(export) => Some(export),
        Err(anlg_agent_access::Error::NotFound(_)) => None,
        Err(error) => return Err(Error::Access(error)),
    };
    let drafts = export.as_ref().map(passages_from_export).unwrap_or_default();

    let previous: HashMap<String, (Vec<u8>, String)> = sqlx::query(
        "SELECT text, embedding, embedding_model FROM recall_passages
         WHERE session_id = ? AND embedding IS NOT NULL",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|row| {
        (
            row.get::<String, _>(0),
            (row.get::<Vec<u8>, _>(1), row.get::<String, _>(2)),
        )
    })
    .collect();

    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM recall_passages WHERE session_id = ?")
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
    for draft in &drafts {
        let id = format!("{session_id}:{}:{}", draft.kind.as_str(), draft.idx);
        let words = serde_json::to_string(&draft.words).unwrap_or_else(|_| "[]".into());
        let (embedding, model) = match previous.get(&draft.text) {
            Some((blob, model)) => (Some(blob.clone()), model.clone()),
            None => (None, String::new()),
        };
        sqlx::query(
            "INSERT INTO recall_passages
               (id, session_id, kind, idx, start_ms, end_ms, speaker, human_id, text,
                words_json, embedding, embedding_model)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(session_id)
        .bind(draft.kind.as_str())
        .bind(draft.idx)
        .bind(draft.start_ms)
        .bind(draft.end_ms)
        .bind(&draft.speaker)
        .bind(&draft.human_id)
        .bind(&draft.text)
        .bind(words)
        .bind(embedding)
        .bind(model)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "INSERT INTO recall_sessions (session_id, source_signature) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET source_signature = excluded.source_signature,
           built_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(session_id)
    .bind(signature)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(drafts.len() as u32)
}

/// Embeds up to `limit` passages that have no vector from the current model.
/// Returns how many it embedded.
pub async fn embed_missing(pool: &SqlitePool, embedder: &Embedder, limit: u32) -> Result<u32> {
    let rows: Vec<(String, String)> = sqlx::query(
        "SELECT id, text FROM recall_passages
         WHERE embedding IS NULL OR embedding_model != ?
         ORDER BY session_id, kind, idx LIMIT ?",
    )
    .bind(EMBED_MODEL_ID)
    .bind(limit as i64)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|row| (row.get::<String, _>(0), row.get::<String, _>(1)))
    .collect();
    if rows.is_empty() {
        return Ok(0);
    }
    let texts: Vec<&str> = rows.iter().map(|(_, text)| text.as_str()).collect();
    let vectors = embedder.embed(&texts, EmbedKind::Passage)?;
    let mut tx = pool.begin().await?;
    for ((id, _), vector) in rows.iter().zip(vectors) {
        sqlx::query("UPDATE recall_passages SET embedding = ?, embedding_model = ? WHERE id = ?")
            .bind(to_blob(&vector))
            .bind(EMBED_MODEL_ID)
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(rows.len() as u32)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PassageCounts {
    pub notes: u32,
    pub passages: u32,
    pub embedded: u32,
}

pub async fn passage_counts(pool: &SqlitePool) -> Result<PassageCounts> {
    let row = sqlx::query(
        "SELECT COUNT(DISTINCT session_id), COUNT(*),
                SUM(CASE WHEN embedding IS NOT NULL AND embedding_model = ? THEN 1 ELSE 0 END)
         FROM recall_passages",
    )
    .bind(EMBED_MODEL_ID)
    .fetch_one(pool)
    .await?;
    Ok(PassageCounts {
        notes: row.get::<i64, _>(0) as u32,
        passages: row.get::<i64, _>(1) as u32,
        embedded: row.try_get::<i64, _>(2).unwrap_or(0) as u32,
    })
}

