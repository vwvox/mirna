use unicode_normalization::UnicodeNormalization;

/// Lower-cased, NFKC text with punctuation turned into spaces, plus a map from
/// each normalized char back to its char index in the original.
pub(crate) struct Normalized {
    pub chars: Vec<char>,
    pub origin: Vec<usize>,
}

pub(crate) fn normalize(text: &str) -> Normalized {
    let mut chars = Vec::with_capacity(text.len());
    let mut origin = Vec::with_capacity(text.len());
    for (index, ch) in text.chars().enumerate() {
        for normalized in ch.to_string().nfkc() {
            for lower in normalized.to_lowercase() {
                let mapped = if lower.is_alphanumeric() || is_cjk(lower) {
                    lower
                } else if lower == '\'' || lower == '’' {
                    // Keep "clara's" as one word.
                    '\''
                } else {
                    ' '
                };
                chars.push(mapped);
                origin.push(index);
            }
        }
    }
    Normalized { chars, origin }
}

pub(crate) fn is_cjk(ch: char) -> bool {
    matches!(ch as u32,
        0x3040..=0x30FF // kana
        | 0x3400..=0x4DBF
        | 0x4E00..=0x9FFF
        | 0xF900..=0xFAFF
        | 0xAC00..=0xD7AF // hangul
        | 0x20000..=0x2FA1F)
}

const STOPWORDS: &[&str] = &[
    "a", "an", "and", "are", "as", "at", "be", "but", "by", "did", "do", "does", "for", "from",
    "had", "has", "have", "how", "i", "in", "is", "it", "its", "me", "my", "of", "on", "or", "our",
    "so", "that", "the", "their", "them", "then", "there", "they", "this", "to", "was", "we",
    "were", "what", "when", "where", "which", "who", "why", "will", "with", "you", "your", "about",
    "o", "os", "as", "um", "uma", "de", "da", "do", "das", "dos", "e", "em", "no", "na", "que",
    "para", "com", "por", "se",
];

/// The words of a query worth matching. Chinese, Japanese and Korean runs
/// become one term each, since they are written without spaces.
pub(crate) fn query_terms(query: &str) -> Vec<String> {
    let normalized = normalize(query);
    let text: String = normalized.chars.iter().collect();
    let mut terms = Vec::new();
    for raw in text.split_whitespace() {
        let word = raw.trim_matches('\'');
        if word.is_empty() {
            continue;
        }
        // Split mixed runs like "说把" or "word把" into script runs.
        let mut current = String::new();
        let mut current_cjk = None;
        for ch in word.chars() {
            let cjk = is_cjk(ch);
            if current_cjk.is_some_and(|was| was != cjk) {
                terms.push(std::mem::take(&mut current));
            }
            current.push(ch);
            current_cjk = Some(cjk);
        }
        if !current.is_empty() {
            terms.push(current);
        }
    }
    let content: Vec<String> = terms
        .iter()
        .filter(|term| !STOPWORDS.contains(&term.as_str()))
        .cloned()
        .collect();
    let mut chosen = if content.is_empty() { terms } else { content };
    chosen.dedup();
    chosen.into_iter().map(|term| stem(&term)).collect()
}

/// A light English stem, so "dumplings" finds "dumpling" and "recorded"
/// finds "record". Matching extends a stem to the end of the word it starts.
pub(crate) fn stem(term: &str) -> String {
    if term.chars().count() < 5 || term.chars().any(is_cjk) {
        return term.to_string();
    }
    for (suffix, replacement) in [("ies", "y"), ("ing", ""), ("ed", ""), ("es", ""), ("s", "")] {
        if let Some(base) = term.strip_suffix(suffix)
            && base.chars().count() >= 4
        {
            return format!("{base}{replacement}");
        }
    }
    term.to_string()
}

/// Char ranges (in the original text) where `term` starts a word, or anywhere
/// for CJK terms.
pub(crate) fn find_term(normalized: &Normalized, term: &[char]) -> Vec<(usize, usize)> {
    if term.is_empty() || term.len() > normalized.chars.len() {
        return Vec::new();
    }
    let cjk = term.iter().any(|ch| is_cjk(*ch));
    let mut found = Vec::new();
    let hay = &normalized.chars;
    let mut i = 0;
    while i + term.len() <= hay.len() {
        if hay[i..i + term.len()] == *term {
            let starts_word = cjk || i == 0 || !hay[i - 1].is_alphanumeric();
            if starts_word {
                let start = normalized.origin[i];
                // Extend to the end of the word so "recording" highlights whole.
                let mut end_norm = i + term.len();
                if !cjk {
                    while end_norm < hay.len() && hay[end_norm].is_alphanumeric() {
                        end_norm += 1;
                    }
                }
                let end = normalized.origin[end_norm - 1] + 1;
                found.push((start, end));
                i += term.len();
                continue;
            }
        }
        i += 1;
    }
    found
}

/// Sentences of a passage as char ranges, split at sentence ends (including
/// Chinese ones).
pub(crate) fn sentence_ranges(text: &str) -> Vec<(usize, usize)> {
    let chars: Vec<char> = text.chars().collect();
    let mut ranges = Vec::new();
    let mut start = 0;
    for (i, ch) in chars.iter().enumerate() {
        if matches!(ch, '.' | '!' | '?' | '。' | '！' | '？' | '…') {
            let end = i + 1;
            if chars[start..end].iter().any(|c| c.is_alphanumeric()) {
                ranges.push((start, end));
            }
            start = end;
        }
    }
    if start < chars.len() && chars[start..].iter().any(|c| c.is_alphanumeric()) {
        ranges.push((start, chars.len()));
    }
    ranges
        .into_iter()
        .map(|(s, e)| {
            let mut s = s;
            while s < e && chars[s].is_whitespace() {
                s += 1;
            }
            (s, e)
        })
        .collect()
}

pub(crate) fn char_slice(text: &str, start: usize, end: usize) -> String {
    text.chars().skip(start).take(end.saturating_sub(start)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_terms_drop_stopwords_and_split_scripts() {
        assert_eq!(
            query_terms("Where to record the pilot?"),
            vec!["record".to_string(), "pilot".to_string()]
        );
        assert_eq!(query_terms("dumplings recorded"), vec!["dumpling".to_string(), "record".to_string()]);
        assert_eq!(query_terms("how do I use 把"), vec!["use".to_string(), "把".to_string()]);
        assert_eq!(query_terms("the"), vec!["the".to_string()]);
    }

    #[test]
    fn finds_terms_at_word_starts_and_anywhere_in_chinese() {
        let text = "We recorded it; the prerecord was fine. 我把饭吃完了";
        let normalized = normalize(text);
        let record: Vec<char> = "record".chars().collect();
        let hits = find_term(&normalized, &record);
        assert_eq!(hits.len(), 1);
        assert_eq!(char_slice(text, hits[0].0, hits[0].1), "recorded");
        let ba: Vec<char> = "把".chars().collect();
        let hits = find_term(&normalized, &ba);
        assert_eq!(char_slice(text, hits[0].0, hits[0].1), "把");
    }

    #[test]
    fn splits_sentences_in_both_scripts() {
        let text = "Just use Clara's studio. She's away! 请把门关上。好";
        let ranges = sentence_ranges(text);
        let parts: Vec<String> = ranges
            .iter()
            .map(|(s, e)| char_slice(text, *s, *e))
            .collect();
        assert_eq!(
            parts,
            vec!["Just use Clara's studio.", "She's away!", "请把门关上。", "好"]
        );
    }
}
