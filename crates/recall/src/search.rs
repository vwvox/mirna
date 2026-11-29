use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Row, Sqlite, SqlitePool};

use crate::embed::{EMBED_MODEL_ID, EmbedKind, Embedder, from_blob};
use crate::passages::PassageKind;
use crate::text::{char_slice, find_term, normalize, query_terms, sentence_ranges};
use crate::Result;

const DEFAULT_LIMIT: usize = 12;
const MAX_LIMIT: usize = 50;
/// Meaning hits must be about this close to the best one to count.
const MEANING_BAND: f32 = 0.045;
const MEANING_FLOOR: f32 = 0.78;
/// Start a clip this much before the matched words, so the line isn't clipped.
const LEAD_MS: i64 = 400;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SearchMode {
    Words,
    Meaning,
    Both,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SearchInput {
    pub query: String,
    pub mode: SearchMode,
    #[serde(default)]
    pub limit: Option<u32>,
    /// Only these notes.
    #[serde(default)]
    pub session_ids: Option<Vec<String>>,
    /// Only notes in these folders (and their subfolders).
    #[serde(default)]
    pub folder_paths: Option<Vec<String>>,
    /// Only transcript, summary or note passages.
    #[serde(default)]
    pub kinds: Option<Vec<PassageKind>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum MatchKind {
    Words,
    Meaning,
    Both,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SnippetPart {
    pub text: String,
    pub hit: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RecallHit {
    pub passage_id: String,
    pub session_id: String,
    pub session_title: String,
    pub session_kind: String,
    /// When the note happened (its start, else when it was made), ISO 8601.
    pub session_date: String,
    pub folder_path: String,
    pub kind: PassageKind,
    pub start_ms: Option<f64>,
    pub end_ms: Option<f64>,
    /// Where to start playing to hear the matched words, and where to stop.
    pub moment_ms: Option<f64>,
    pub moment_end_ms: Option<f64>,
    pub speaker: String,
    pub human_id: String,
    pub text: String,
    pub snippet: Vec<SnippetPart>,
    /// The words of the moment with their times, to follow along as it plays.
    pub moment_words: Vec<MomentWord>,
    pub matched: MatchKind,
    pub words_matched: u32,
    pub words_total: u32,
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MomentWord {
    pub text: String,
    pub start_ms: f64,
    pub end_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub hits: Vec<RecallHit>,
    /// False when meaning was asked for but the model isn't on this Mac.
    pub model_ready: bool,
    pub searched_notes: u32,
    pub searched_passages: u32,
}

struct Row_ {
    id: String,
    session_id: String,
    title: String,
    session_kind: String,
    date: String,
    folder_path: String,
    kind: PassageKind,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    speaker: String,
    human_id: String,
    text: String,
    words: Vec<(i64, i64, String)>,
    embedding: Option<Vec<f32>>,
}

async fn load_rows(pool: &SqlitePool, input: &SearchInput) -> Result<Vec<Row_>> {
    let mut query: QueryBuilder<Sqlite> = QueryBuilder::new(
        "SELECT p.id, p.session_id, COALESCE(s.title, '') AS title, COALESCE(s.kind, 'meeting') AS skind,
                COALESCE(NULLIF(s.started_at, ''), s.created_at, '') AS sdate,
                COALESCE(s.folder_path, '') AS folder, p.kind, p.start_ms, p.end_ms, p.speaker,
                p.human_id, p.text, p.words_json, p.embedding, p.embedding_model
         FROM recall_passages p JOIN sessions s ON s.id = p.session_id
         WHERE s.deleted_at IS NULL AND COALESCE(s.locked, 0) = 0",
    );
    if let Some(ids) = input.session_ids.as_ref().filter(|ids| !ids.is_empty()) {
        query.push(" AND p.session_id IN (");
        let mut separated = query.separated(", ");
        for id in ids {
            separated.push_bind(id.clone());
        }
        query.push(")");
    }
    if let Some(paths) = input.folder_paths.as_ref().filter(|paths| !paths.is_empty()) {
        query.push(" AND (");
        for (i, path) in paths.iter().enumerate() {
            if i > 0 {
                query.push(" OR ");
            }
            let path = path.trim_matches('/').to_string();
            query.push("s.folder_path = ");
            query.push_bind(path.clone());
            query.push(" OR s.folder_path LIKE ");
            query.push_bind(format!("{path}/%"));
        }
        query.push(")");
    }
    if let Some(kinds) = input.kinds.as_ref().filter(|kinds| !kinds.is_empty()) {
        query.push(" AND p.kind IN (");
        let mut separated = query.separated(", ");
        for kind in kinds {
            separated.push_bind(kind.as_str());
        }
        query.push(")");
    }
    let rows = query.build().fetch_all(pool).await?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let model: String = row.get("embedding_model");
            let embedding = row
                .get::<Option<Vec<u8>>, _>("embedding")
                .filter(|_| model == EMBED_MODEL_ID)
                .map(|blob| from_blob(&blob));
            Row_ {
                id: row.get("id"),
                session_id: row.get("session_id"),
                title: row.get("title"),
                session_kind: row.get("skind"),
                date: row.get("sdate"),
                folder_path: row.get("folder"),
                kind: PassageKind::parse(&row.get::<String, _>("kind")),
                start_ms: row.get("start_ms"),
                end_ms: row.get("end_ms"),
                speaker: row.get("speaker"),
                human_id: row.get("human_id"),
                text: row.get("text"),
                words: serde_json::from_str(&row.get::<String, _>("words_json")).unwrap_or_default(),
                embedding,
            }
        })
        .collect())
}

struct Scored {
    index: usize,
    score: f32,
    words_matched: u32,
    /// Char range in the passage text the snippet should center on.
    focus: Option<(usize, usize)>,
    highlights: Vec<(usize, usize)>,
}

fn words_scores(rows: &[Row_], query: &str) -> (Vec<Scored>, u32) {
    let terms = query_terms(query);
    let total = terms.len() as u32;
    if terms.is_empty() {
        return (Vec::new(), 0);
    }
    let term_chars: Vec<Vec<char>> = terms.iter().map(|term| term.chars().collect()).collect();
    let phrase: Vec<char> = {
        let normalized = normalize(query);
        let joined: String = normalized.chars.iter().collect();
        joined.split_whitespace().collect::<Vec<_>>().join(" ").chars().collect()
    };
    // First pass: where each term occurs, and in how many passages.
    let mut found_by_row: Vec<(usize, Vec<Vec<(usize, usize)>>, bool)> = Vec::new();
    let mut document_frequency = vec![0usize; term_chars.len()];
    for (index, row) in rows.iter().enumerate() {
        let normalized = normalize(&row.text);
        let found: Vec<Vec<(usize, usize)>> = term_chars
            .iter()
            .map(|term| find_term(&normalized, term))
            .collect();
        if found.iter().all(Vec::is_empty) {
            continue;
        }
        for (t, ranges) in found.iter().enumerate() {
            if !ranges.is_empty() {
                document_frequency[t] += 1;
            }
        }
        let collapsed: Vec<char> = {
            let joined: String = normalized.chars.iter().collect();
            joined.split_whitespace().collect::<Vec<_>>().join(" ").chars().collect()
        };
        let has_phrase = phrase.len() > 2
            && collapsed
                .windows(phrase.len())
                .any(|window| window == phrase.as_slice());
        found_by_row.push((index, found, has_phrase));
    }
    // Rare words count for more than common ones ("dumpling" over "say").
    let n = rows.len().max(1) as f32;
    let weights: Vec<f32> = document_frequency
        .iter()
        .map(|df| (1.0 + n / (1.0 + *df as f32)).ln())
        .collect();
    let weight_sum: f32 = weights.iter().sum::<f32>().max(1e-6);
    let mut scored = Vec::new();
    for (index, found, has_phrase) in found_by_row {
        let row = &rows[index];
        let mut highlights = Vec::new();
        let mut matched = 0u32;
        let mut weight = 0f32;
        for (t, ranges) in found.into_iter().enumerate() {
            if !ranges.is_empty() {
                matched += 1;
                weight += weights[t];
                highlights.extend(ranges);
            }
        }
        highlights.sort();
        // Centre the snippet on the rarest word found.
        let focus = highlights.first().copied();
        let kind_boost = match row.kind {
            PassageKind::Transcript => 0.05,
            _ => 0.0,
        };
        let score = weight / weight_sum + if has_phrase { 0.5 } else { 0.0 } + kind_boost;
        scored.push(Scored {
            index,
            score,
            words_matched: matched,
            focus,
            highlights,
        });
    }
    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| rows[b.index].date.cmp(&rows[a.index].date))
    });
    (scored, total)
}

fn meaningful_chars(text: &str) -> usize {
    text.chars()
        .map(|ch| if crate::text::is_cjk(ch) { 2 } else if ch.is_alphanumeric() { 1 } else { 0 })
        .sum()
}

fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

fn meaning_scores(rows: &[Row_], query_vector: &[f32], limit: usize) -> Vec<Scored> {
    let mut scored: Vec<Scored> = rows
        .iter()
        .enumerate()
        .filter_map(|(index, row)| {
            // "对。" or "Yeah." says nothing on its own.
            if meaningful_chars(&row.text) < 6 {
                return None;
            }
            let embedding = row.embedding.as_ref()?;
            Some(Scored {
                index,
                score: dot(embedding, query_vector),
                words_matched: 0,
                focus: None,
                highlights: Vec::new(),
            })
        })
        .collect();
    scored.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    let best = scored.first().map(|s| s.score).unwrap_or(0.0);
    scored.retain(|s| s.score >= MEANING_FLOOR && s.score >= best - MEANING_BAND);
    scored.truncate(limit);
    scored
}

/// Picks the sentence of each passage closest to the query, so the snippet
/// and the clip point at it.
fn focus_best_sentences(
    rows: &[Row_],
    scored: &mut [Scored],
    embedder: &Embedder,
    query_vector: &[f32],
) {
    const REFINE: usize = 8;
    const MAX_SENTENCES: usize = 6;
    let mut sentences: Vec<String> = Vec::new();
    let mut owners: Vec<(usize, (usize, usize))> = Vec::new();
    for (position, item) in scored.iter_mut().enumerate() {
        let text = &rows[item.index].text;
        let ranges: Vec<(usize, usize)> = sentence_ranges(text)
            .into_iter()
            .filter(|(start, end)| end - start >= 16)
            .collect();
        if ranges.len() <= 1 || position >= REFINE {
            item.focus = ranges.first().copied();
            item.highlights = item.focus.into_iter().collect();
            continue;
        }
        for range in ranges.into_iter().take(MAX_SENTENCES) {
            sentences.push(char_slice(text, range.0, range.1));
            owners.push((position, range));
        }
    }
    if sentences.is_empty() {
        return;
    }
    let refs: Vec<&str> = sentences.iter().map(String::as_str).collect();
    let Ok(vectors) = embedder.embed(&refs, EmbedKind::Passage) else {
        return;
    };
    let mut best: HashMap<usize, (f32, (usize, usize))> = HashMap::new();
    for ((position, range), vector) in owners.into_iter().zip(vectors) {
        let score = dot(&vector, query_vector);
        let entry = best.entry(position).or_insert((f32::MIN, range));
        if score > entry.0 {
            *entry = (score, range);
        }
    }
    for (position, (_, range)) in best {
        scored[position].focus = Some(range);
        scored[position].highlights = vec![range];
    }
}

fn snippet_of(text: &str, focus: Option<(usize, usize)>, highlights: &[(usize, usize)]) -> Vec<SnippetPart> {
    let chars: Vec<char> = text.chars().collect();
    let len = chars.len();
    let (focus_start, focus_end) = focus.unwrap_or((0, len.min(1)));
    let mut start = focus_start.saturating_sub(70);
    let mut end = (focus_end + 110).min(len).max(focus_end.min(len));
    // Snap to word boundaries.
    while start > 0 && start < len && !chars[start - 1].is_whitespace() && start > focus_start.saturating_sub(90) {
        start -= 1;
    }
    while end < len && !chars[end - 1].is_whitespace() && end < focus_end + 130 {
        end += 1;
    }
    let mut parts = Vec::new();
    if start > 0 {
        parts.push(SnippetPart { text: "…".into(), hit: false });
    }
    let mut cursor = start;
    for &(h_start, h_end) in highlights {
        let h_start = h_start.max(cursor);
        let h_end = h_end.min(end);
        if h_start >= h_end {
            continue;
        }
        if h_start > cursor {
            parts.push(SnippetPart {
                text: chars[cursor..h_start].iter().collect(),
                hit: false,
            });
        }
        parts.push(SnippetPart {
            text: chars[h_start..h_end].iter().collect(),
            hit: true,
        });
        cursor = h_end;
    }
    if cursor < end {
        parts.push(SnippetPart {
            text: chars[cursor..end].iter().collect(),
            hit: false,
        });
    }
    if end < len {
        parts.push(SnippetPart { text: "…".into(), hit: false });
    }
    // Merge neighbours of the same kind.
    let mut merged: Vec<SnippetPart> = Vec::new();
    for part in parts {
        match merged.last_mut() {
            Some(last) if last.hit == part.hit => last.text.push_str(&part.text),
            _ => merged.push(part),
        }
    }
    merged
}

/// The moment of a char range, from the passage's word timings.
fn moment_of(row: &Row_, focus: Option<(usize, usize)>) -> (Option<i64>, Option<i64>) {
    let (Some(start), Some(end)) = (row.start_ms, row.end_ms) else {
        return (None, None);
    };
    let Some((focus_start, focus_end)) = focus else {
        return (Some(start), Some(end));
    };
    let total = row.text.chars().count().max(1) as f64;
    if row.words.is_empty() {
        let span = (end - start) as f64;
        let at = start + (span * focus_start as f64 / total) as i64;
        let until = start + (span * focus_end as f64 / total) as i64;
        return (Some((at - LEAD_MS).max(start)), Some((until + 1_200).min(end)));
    }
    // Map char positions onto words by their share of the text.
    let lengths: Vec<usize> = row
        .words
        .iter()
        .map(|w| w.2.trim().chars().count().max(1) + 1)
        .collect();
    let sum: usize = lengths.iter().sum::<usize>().max(1);
    let word_at = |char_pos: usize| -> usize {
        let target = (char_pos as f64 / total * sum as f64) as usize;
        let mut acc = 0;
        for (i, length) in lengths.iter().enumerate() {
            acc += length;
            if acc > target {
                return i;
            }
        }
        lengths.len() - 1
    };
    let first = word_at(focus_start);
    let last = word_at(focus_end.saturating_sub(1)).max(first);
    let at = (row.words[first].0 - LEAD_MS).max(start);
    let until = (row.words[last].1 + 600).min(end.max(row.words[last].1));
    (Some(at), Some(until.max(at + 1_500)))
}

/// Widens a focus to the whole sentence it sits in, so a moment plays a
/// line rather than one word.
fn sentence_around(text: &str, focus: Option<(usize, usize)>) -> Option<(usize, usize)> {
    let (start, end) = focus?;
    let ranges = sentence_ranges(text);
    let first = ranges.iter().find(|(s, e)| *s <= start && start < *e).copied();
    let last = ranges.iter().find(|(s, e)| *s < end && end <= *e).copied();
    match (first, last) {
        (Some((s, _)), Some((_, e))) => Some((s.min(start), e.max(end))),
        (Some((s, e)), None) => Some((s.min(start), e.max(end))),
        _ => Some((start, end)),
    }
}

const MIN_MOMENT_MS: i64 = 4_000;
const MAX_MOMENT_MS: i64 = 15_000;

fn hit_from(row: &Row_, scored: &Scored, matched: MatchKind, total: u32, score: f64) -> RecallHit {
    let (moment, moment_end) = {
        let (at, until) = moment_of(row, sentence_around(&row.text, scored.focus));
        match (at, until, row.start_ms, row.end_ms) {
            (Some(at), Some(until), Some(_), Some(passage_end)) => {
                let until = until
                    .max(at + MIN_MOMENT_MS)
                    .min(at + MAX_MOMENT_MS)
                    .min(passage_end.max(at + 1_500));
                (Some(at), Some(until))
            }
            other => (other.0, other.1),
        }
    };
    let moment_words = match (moment, moment_end) {
        (Some(from), Some(until)) => row
            .words
            .iter()
            .filter(|(start, end, _)| *end > from && *start < until)
            .take(80)
            .map(|(start, end, text)| MomentWord {
                text: text.clone(),
                start_ms: *start as f64,
                end_ms: *end as f64,
            })
            .collect(),
        _ => Vec::new(),
    };
    RecallHit {
        passage_id: row.id.clone(),
        session_id: row.session_id.clone(),
        session_title: row.title.clone(),
        session_kind: row.session_kind.clone(),
        session_date: row.date.clone(),
        folder_path: row.folder_path.clone(),
        kind: row.kind,
        start_ms: row.start_ms.map(|v| v as f64),
        end_ms: row.end_ms.map(|v| v as f64),
        moment_ms: moment.map(|v| v as f64),
        moment_end_ms: moment_end.map(|v| v as f64),
        speaker: row.speaker.clone(),
        human_id: row.human_id.clone(),
        text: row.text.clone(),
        snippet: snippet_of(&row.text, scored.focus, &scored.highlights),
        moment_words,
        matched,
        words_matched: scored.words_matched,
        words_total: total,
        score,
    }
}

pub async fn search(
    pool: &SqlitePool,
    embedder: Option<&Embedder>,
    input: SearchInput,
) -> Result<SearchResult> {
    let limit = input
        .limit
        .map(|limit| limit as usize)
        .unwrap_or(DEFAULT_LIMIT)
        .clamp(1, MAX_LIMIT);
    let query = input.query.trim().to_string();
    let rows = load_rows(pool, &input).await?;
    let searched_notes = {
        let mut ids: Vec<&str> = rows.iter().map(|row| row.session_id.as_str()).collect();
        ids.sort_unstable();
        ids.dedup();
        ids.len() as u32
    };
    let searched_passages = rows.len() as u32;
    let wants_meaning = matches!(input.mode, SearchMode::Meaning | SearchMode::Both);
    let model_ready = embedder.is_some() && rows.iter().any(|row| row.embedding.is_some());
    if query.is_empty() {
        return Ok(SearchResult {
            hits: Vec::new(),
            model_ready: !wants_meaning || model_ready,
            searched_notes,
            searched_passages,
        });
    }

    let (words, total) = if matches!(input.mode, SearchMode::Words | SearchMode::Both) {
        words_scores(&rows, &query)
    } else {
        (Vec::new(), 0)
    };
    let mut meaning = Vec::new();
    let mut query_vector = Vec::new();
    if wants_meaning
        && let Some(embedder) = embedder.filter(|_| model_ready)
        && let Ok(mut vectors) = embedder.embed(&[query.as_str()], EmbedKind::Query)
        && let Some(vector) = vectors.pop()
    {
        query_vector = vector;
        meaning = meaning_scores(&rows, &query_vector, limit * 2);
        focus_best_sentences(&rows, &mut meaning, embedder, &query_vector);
    }

    let hits = match input.mode {
        SearchMode::Words => words
            .iter()
            .take(limit)
            .map(|s| hit_from(&rows[s.index], s, MatchKind::Words, total, s.score as f64))
            .collect(),
        SearchMode::Meaning => meaning
            .iter()
            .take(limit)
            .map(|s| {
                let words_matched = words_scores(std::slice::from_ref(&rows[s.index]), &query);
                let mut hit = hit_from(&rows[s.index], s, MatchKind::Meaning, total, s.score as f64);
                if let Some(found) = words_matched.0.first() {
                    hit.matched = MatchKind::Both;
                    hit.words_matched = found.words_matched;
                    hit.words_total = words_matched.1;
                }
                hit
            })
            .collect(),
        SearchMode::Both => fuse(&rows, &words, &meaning, total, limit),
    };
    let _ = query_vector;
    Ok(SearchResult {
        hits,
        model_ready: !wants_meaning || model_ready,
        searched_notes,
        searched_passages,
    })
}

/// Reciprocal rank fusion of the two lists.
fn fuse(rows: &[Row_], words: &[Scored], meaning: &[Scored], total: u32, limit: usize) -> Vec<RecallHit> {
    let mut fused: HashMap<usize, (f64, Option<&Scored>, Option<&Scored>)> = HashMap::new();
    let strong_words = words.iter().filter(|item| item.score >= 0.5);
    for (rank, item) in strong_words.take(limit * 2).enumerate() {
        let entry = fused.entry(item.index).or_insert((0.0, None, None));
        entry.0 += 1.0 / (60.0 + rank as f64);
        entry.1 = Some(item);
    }
    for (rank, item) in meaning.iter().enumerate() {
        let entry = fused.entry(item.index).or_insert((0.0, None, None));
        entry.0 += 1.0 / (60.0 + rank as f64);
        entry.2 = Some(item);
    }
    let mut ordered: Vec<(usize, (f64, Option<&Scored>, Option<&Scored>))> = fused.into_iter().collect();
    ordered.sort_by(|a, b| b.1.0.partial_cmp(&a.1.0).unwrap_or(std::cmp::Ordering::Equal));
    ordered
        .into_iter()
        .take(limit)
        .map(|(index, (score, by_words, by_meaning))| {
            let matched = match (by_words, by_meaning) {
                (Some(_), Some(_)) => MatchKind::Both,
                (Some(_), None) => MatchKind::Words,
                _ => MatchKind::Meaning,
            };
            let scored = by_words.or(by_meaning).expect("one list has it");
            let mut hit = hit_from(&rows[index], scored, matched, total, score);
            if let (Some(_), Some(meaning)) = (by_words, by_meaning) {
                // Words give the sharper moment; keep their snippet.
                let _ = meaning;
            }
            hit.words_matched = by_words.map(|s| s.words_matched).unwrap_or(0);
            hit
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(text: &str, start: i64, end: i64, words: Vec<(i64, i64, String)>) -> Row_ {
        Row_ {
            id: "p".into(),
            session_id: "s".into(),
            title: "Lunch with Marta".into(),
            session_kind: "meeting".into(),
            date: "2026-11-12".into(),
            folder_path: String::new(),
            kind: PassageKind::Transcript,
            start_ms: Some(start),
            end_ms: Some(end),
            speaker: "Marta".into(),
            human_id: String::new(),
            text: text.into(),
            words,
            embedding: None,
        }
    }

    #[test]
    fn words_rank_full_matches_first_and_highlight_them() {
        let rows = vec![
            row("I'll record a short intro first.", 0, 3_000, vec![]),
            row("We should record the pilot before Christmas.", 0, 4_000, vec![]),
        ];
        let (scored, total) = words_scores(&rows, "where to record the pilot");
        assert_eq!(total, 2);
        assert_eq!(scored[0].index, 1);
        assert_eq!(scored[0].words_matched, 2);
        let snippet = snippet_of(&rows[1].text, scored[0].focus, &scored[0].highlights);
        let hits: Vec<&str> = snippet.iter().filter(|p| p.hit).map(|p| p.text.as_str()).collect();
        assert_eq!(hits, vec!["record", "pilot"]);
    }

    #[test]
    fn the_moment_follows_the_matched_word() {
        let words: Vec<(i64, i64, String)> = ["We", "should", "record", "the", "pilot"]
            .iter()
            .enumerate()
            .map(|(i, w)| (10_000 + i as i64 * 1_000, 10_800 + i as i64 * 1_000, w.to_string()))
            .collect();
        let row = row("We should record the pilot", 10_000, 14_800, words);
        let (scored, _) = words_scores(std::slice::from_ref(&row), "pilot");
        let (at, until) = moment_of(&row, scored[0].focus);
        assert_eq!(at, Some(14_000 - LEAD_MS));
        assert!(until.unwrap() >= 14_800);
    }

    #[test]
    fn chinese_queries_match_inside_runs() {
        let rows = vec![row("不对，要说我把饭吃完了。", 0, 5_000, vec![])];
        let (scored, _) = words_scores(&rows, "把");
        assert_eq!(scored.len(), 1);
    }

    #[test]
    fn meaning_keeps_only_close_hits() {
        let mut rows = vec![
            row("a", 0, 1, vec![]),
            row("b", 0, 1, vec![]),
            row("c", 0, 1, vec![]),
        ];
        for (row, text) in rows.iter_mut().zip(["alpha one", "bravo two", "charlie three"]) {
            row.text = text.into();
        }
        rows[0].embedding = Some(vec![1.0, 0.0]);
        rows[1].embedding = Some(vec![0.97, 0.243]);
        rows[2].embedding = Some(vec![0.6, 0.8]);
        let scored = meaning_scores(&rows, &[1.0, 0.0], 10);
        let indexes: Vec<usize> = scored.iter().map(|s| s.index).collect();
        assert_eq!(indexes, vec![0, 1]);
    }
}
