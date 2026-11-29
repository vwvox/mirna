use anlg_agent_access::{MeetingExport, TimedSegment, render_timed_segments};
use serde::{Deserialize, Serialize};

/// A passage covers one speaker for up to this long, so a search hit points
/// at a moment worth hearing rather than a whole conversation.
const MAX_PASSAGE_MS: i64 = 40_000;
const MAX_PASSAGE_CHARS: usize = 700;
/// Turns by the same speaker this close together join one passage.
const JOIN_GAP_MS: i64 = 3_000;
const MAX_TEXT_PASSAGE_CHARS: usize = 600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PassageKind {
    Transcript,
    Summary,
    Note,
}

impl PassageKind {
    pub fn as_str(self) -> &'static str {
        match self {
            PassageKind::Transcript => "transcript",
            PassageKind::Summary => "summary",
            PassageKind::Note => "note",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "summary" => PassageKind::Summary,
            "note" => PassageKind::Note,
            _ => PassageKind::Transcript,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PassageDraft {
    pub kind: PassageKind,
    pub idx: i64,
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    pub speaker: String,
    pub human_id: String,
    pub text: String,
    /// `(start_ms, end_ms, text)` for each word of a transcript passage.
    pub words: Vec<(i64, i64, String)>,
}

pub fn passages_from_export(export: &MeetingExport) -> Vec<PassageDraft> {
    let mut passages = transcript_passages(&render_timed_segments(export));
    for summary in &export.meeting.summaries {
        passages.extend(text_passages(&summary.markdown, PassageKind::Summary));
    }
    if let Some(note) = &export.meeting.note {
        passages.extend(text_passages(&note.markdown, PassageKind::Note));
    }
    let mut counters = [0i64; 3];
    for passage in &mut passages {
        let slot = match passage.kind {
            PassageKind::Transcript => 0,
            PassageKind::Summary => 1,
            PassageKind::Note => 2,
        };
        passage.idx = counters[slot];
        counters[slot] += 1;
    }
    passages
}

struct Chunk {
    start_ms: i64,
    end_ms: i64,
    words: Vec<(i64, i64, String)>,
    text: String,
}

fn chunks_of(segment: &TimedSegment) -> Vec<Chunk> {
    if segment.words.is_empty() || segment.end_ms - segment.start_ms <= MAX_PASSAGE_MS {
        let words = segment
            .words
            .iter()
            .map(|word| (word.start_ms, word.end_ms, word.text.clone()))
            .collect();
        return vec![Chunk {
            start_ms: segment.start_ms,
            end_ms: segment.end_ms,
            words,
            text: clean(&segment.text),
        }];
    }
    let mut chunks = Vec::new();
    let mut current: Vec<(i64, i64, String)> = Vec::new();
    for word in &segment.words {
        let start = current.first().map(|w| w.0).unwrap_or(word.start_ms);
        let ends_sentence = current
            .last()
            .is_some_and(|w| w.2.trim_end().ends_with(['.', '?', '!', '。', '？', '！']));
        let long = word.end_ms - start > MAX_PASSAGE_MS;
        let fairly_long = word.end_ms - start > MAX_PASSAGE_MS * 2 / 3;
        if !current.is_empty() && (long || (fairly_long && ends_sentence)) {
            chunks.push(chunk_from(std::mem::take(&mut current)));
        }
        current.push((word.start_ms, word.end_ms, word.text.clone()));
    }
    if !current.is_empty() {
        chunks.push(chunk_from(current));
    }
    chunks
}

fn chunk_from(words: Vec<(i64, i64, String)>) -> Chunk {
    let text = clean(&join_words(words.iter().map(|w| w.2.as_str())));
    Chunk {
        start_ms: words.first().map(|w| w.0).unwrap_or(0),
        end_ms: words.last().map(|w| w.1).unwrap_or(0),
        words,
        text,
    }
}

fn join_words<'a>(words: impl Iterator<Item = &'a str>) -> String {
    let mut out = String::new();
    for word in words {
        let starts_with_space = word.starts_with(char::is_whitespace);
        let cjk_join = out.chars().last().is_some_and(crate::text::is_cjk)
            && word.trim_start().chars().next().is_some_and(crate::text::is_cjk);
        if !out.is_empty() && !starts_with_space && !cjk_join {
            let punct = word
                .chars()
                .next()
                .is_some_and(|c| matches!(c, ',' | '.' | '!' | '?' | ';' | ':' | '，' | '。'));
            if !punct {
                out.push(' ');
            }
        }
        out.push_str(word);
    }
    out
}

fn clean(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn transcript_passages(segments: &[TimedSegment]) -> Vec<PassageDraft> {
    let mut passages: Vec<PassageDraft> = Vec::new();
    for segment in segments {
        for chunk in chunks_of(segment) {
            if chunk.text.is_empty() {
                continue;
            }
            let human_id = segment.human_id.clone().unwrap_or_default();
            if let Some(last) = passages.last_mut() {
                let same_speaker =
                    last.speaker == segment.speaker_label && last.human_id == human_id;
                let last_start = last.start_ms.unwrap_or(chunk.start_ms);
                let last_end = last.end_ms.unwrap_or(chunk.start_ms);
                let fits = chunk.end_ms - last_start <= MAX_PASSAGE_MS
                    && last.text.chars().count() + chunk.text.chars().count()
                        <= MAX_PASSAGE_CHARS;
                if same_speaker && fits && chunk.start_ms - last_end <= JOIN_GAP_MS {
                    let joined = join_words([last.text.as_str(), chunk.text.as_str()].into_iter());
                    last.text = clean(&joined);
                    last.end_ms = Some(chunk.end_ms.max(last_end));
                    last.words.extend(chunk.words);
                    continue;
                }
            }
            passages.push(PassageDraft {
                kind: PassageKind::Transcript,
                idx: 0,
                start_ms: Some(chunk.start_ms),
                end_ms: Some(chunk.end_ms),
                speaker: segment.speaker_label.clone(),
                human_id,
                text: chunk.text,
                words: chunk.words,
            });
        }
    }
    passages
}

/// Markdown cut into short passages at headings and blank lines, each
/// keeping the heading it sits under.
fn text_passages(markdown: &str, kind: PassageKind) -> Vec<PassageDraft> {
    let mut passages = Vec::new();
    let mut heading = String::new();
    let mut current = String::new();
    let flush = |current: &mut String, heading: &str, passages: &mut Vec<PassageDraft>| {
        let body = clean(current);
        if !body.is_empty() {
            let text = if heading.is_empty() {
                body
            } else {
                format!("{heading}: {body}")
            };
            passages.push(PassageDraft {
                kind,
                idx: 0,
                start_ms: None,
                end_ms: None,
                speaker: String::new(),
                human_id: String::new(),
                text,
                words: Vec::new(),
            });
        }
        current.clear();
    };
    for line in markdown.lines() {
        let trimmed = line.trim();
        if let Some(stripped) = trimmed.strip_prefix('#') {
            flush(&mut current, &heading, &mut passages);
            heading = clean(stripped.trim_start_matches('#'));
            continue;
        }
        if trimmed.is_empty() {
            if current.chars().count() > MAX_TEXT_PASSAGE_CHARS / 3 {
                flush(&mut current, &heading, &mut passages);
            }
            continue;
        }
        let item = trimmed
            .trim_start_matches(['-', '*', '+'])
            .trim_start_matches(|c: char| c.is_ascii_digit())
            .trim_start_matches(['.', ')'])
            .trim();
        let item = item.replace("**", "").replace("[ ]", "").replace("[x]", "");
        if current.chars().count() + item.chars().count() > MAX_TEXT_PASSAGE_CHARS {
            flush(&mut current, &heading, &mut passages);
        }
        if !current.is_empty() {
            current.push_str("; ");
        }
        current.push_str(item.trim());
    }
    flush(&mut current, &heading, &mut passages);
    passages
}

#[cfg(test)]
mod tests {
    use super::*;
    use anlg_agent_access::TimedWord;

    fn segment(speaker: &str, start: i64, end: i64, text: &str) -> TimedSegment {
        TimedSegment {
            start_ms: start,
            end_ms: end,
            speaker_label: speaker.to_string(),
            human_id: None,
            text: text.to_string(),
            words: Vec::new(),
        }
    }

    #[test]
    fn joins_close_turns_by_one_speaker_and_splits_speakers() {
        let passages = transcript_passages(&[
            segment("Marta", 0, 4_000, "Just use Clara's studio."),
            segment("Marta", 5_000, 9_000, "She's away in January."),
            segment("You", 9_500, 12_000, "Great idea."),
        ]);
        assert_eq!(passages.len(), 2);
        assert_eq!(passages[0].text, "Just use Clara's studio. She's away in January.");
        assert_eq!(passages[0].end_ms, Some(9_000));
        assert_eq!(passages[1].speaker, "You");
    }

    #[test]
    fn cuts_a_long_turn_into_timed_chunks() {
        let words = (0..100)
            .map(|i| TimedWord {
                start_ms: i * 1_000,
                end_ms: i * 1_000 + 800,
                text: if i % 10 == 9 { format!(" w{i}.") } else { format!(" w{i}") },
            })
            .collect::<Vec<_>>();
        let long = TimedSegment {
            start_ms: 0,
            end_ms: 99_800,
            speaker_label: "Teacher".into(),
            human_id: None,
            text: "ignored".into(),
            words,
        };
        let passages = transcript_passages(&[long]);
        assert!(passages.len() >= 3);
        for passage in &passages {
            assert!(passage.end_ms.unwrap() - passage.start_ms.unwrap() <= MAX_PASSAGE_MS);
            assert!(!passage.words.is_empty());
        }
        assert!(passages[0].text.starts_with("w0 w1"));
    }

    #[test]
    fn chinese_words_join_without_spaces() {
        assert_eq!(join_words(["我", "把", "饭"].into_iter()), "我把饭");
        assert_eq!(join_words([" Hey,", " I'm", " John."].into_iter()), " Hey, I'm John.");
    }

    #[test]
    fn summaries_keep_their_heading() {
        let passages = text_passages(
            "# Decisions\n- Record the pilot in January\n- At Clara's studio\n\n# Next steps\n- Send the guest list",
            PassageKind::Summary,
        );
        assert_eq!(passages.len(), 2);
        assert_eq!(
            passages[0].text,
            "Decisions: Record the pilot in January; At Clara's studio"
        );
        assert_eq!(passages[1].text, "Next steps: Send the guest list");
    }
}
