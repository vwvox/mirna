//! Spoken words that take back what was just said. They only loosen the length check on a
//! cleanup reply, so a correction the model resolved isn't mistaken for words it dropped; the
//! model, told the same in its prompt, decides what was taken back.

use crate::text::{is_unspaced_writing, is_word_char};

/// Said before a replacement for what was just said.
const CORRECTING: &[&str] = &[
    "actually no",
    "no wait",
    "no sorry",
    "sorry i mean",
    "sorry i meant",
    "i meant",
    "or rather",
    "let me rephrase",
    "quer dizer",
    "ou melhor",
    "melhor dizendo",
    "não espera",
    "mejor dicho",
    "no espera",
    "je veux dire",
    "ou plutôt",
    "enfin non",
    "ich meine",
    "besser gesagt",
    "nein warte",
    "不对",
    "我是说",
    "我的意思是",
    "아 아니다",
];

/// Said to cancel everything before them.
const CANCELLING: &[&str] = &[
    "scratch that",
    "strike that",
    "delete that",
    "forget all that",
    "forget everything",
    "never mind",
    "start again",
    "start over",
    "esquece isso",
    "esquece tudo",
    "apaga isso",
    "começa de novo",
    "olvida eso",
    "borra eso",
    "oublie ça",
    "efface ça",
    "vergiss das",
    "streich das",
    "算了",
    "重来",
];

/// The words of `text`, lowercased, each with the char index just past it.
fn words(text: &str) -> Vec<(String, usize)> {
    let mut out = Vec::new();
    let mut word = String::new();
    let mut end = 0;
    for (i, c) in text.chars().enumerate() {
        if is_word_char(c) && !is_unspaced_writing(c) {
            word.extend(c.to_lowercase());
            end = i + 1;
        } else if !word.is_empty() {
            out.push((std::mem::take(&mut word), end));
        }
    }
    if !word.is_empty() {
        out.push((word, end));
    }
    out
}

/// The char index just past the last place `text` says one of `cues`: whole words, with only
/// spaces or punctuation between them, or, in Chinese, the characters anywhere.
fn last_cue(text: &str, cues: &[&str]) -> Option<usize> {
    let chars: Vec<char> = text.chars().collect();
    let words = words(text);
    let mut last = None;
    for cue in cues {
        if cue.chars().any(is_unspaced_writing) {
            let cue: Vec<char> = cue.chars().collect();
            let found = chars
                .windows(cue.len())
                .rposition(|window| window == cue.as_slice())
                .map(|start| start + cue.len());
            last = last.max(found);
        } else {
            let cue: Vec<&str> = cue.split(' ').collect();
            let found = words
                .windows(cue.len())
                .rposition(|window| window.iter().zip(&cue).all(|((word, _), c)| word == c))
                .map(|start| words[start + cue.len() - 1].1);
            last = last.max(found);
        }
    }
    last
}

/// Whether the speaker said something that takes back what came before it.
pub(super) fn heard_correction(text: &str) -> bool {
    last_cue(text, CORRECTING).is_some() || last_cue(text, CANCELLING).is_some()
}

/// What the speaker said after the last time they cancelled what came before ("…, forget all
/// that, the delivery arrived" leaves "the delivery arrived"), or `None` when they never did or
/// said nothing after it.
pub(super) fn after_cancelling(text: &str) -> Option<String> {
    let end = last_cue(text, CANCELLING)?;
    let rest: String = text.chars().skip(end).collect();
    let rest = rest
        .trim_start_matches(|c: char| !is_word_char(c))
        .trim_end();
    (!rest.is_empty()).then(|| rest.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hears_corrections_across_punctuation_and_languages_but_not_inside_words() {
        assert!(heard_correction(
            "let's meet Tuesday, actually, no, Wednesday"
        ));
        assert!(heard_correction("Vamos às oito, quer dizer, às nove."));
        assert!(heard_correction("明天三点，不对，四点开会"));
        assert!(heard_correction("I'll bring the salad. Scratch that."));
        assert!(!heard_correction("I mean it, the salad was great"));
        assert!(!heard_correction("We actually now know the answer"));
        assert!(!heard_correction("Ask Sorrina about the mean value"));
    }

    #[test]
    fn keeps_what_comes_after_the_last_cancelling_words() {
        assert_eq!(
            after_cancelling("the van was late, forget all that, the delivery arrived").as_deref(),
            Some("the delivery arrived")
        );
        assert_eq!(
            after_cancelling("Scratch that. Never mind: it's fine.").as_deref(),
            Some("it's fine.")
        );
        assert_eq!(
            after_cancelling("明天三点算了，后天吧").as_deref(),
            Some("后天吧")
        );
        assert_eq!(after_cancelling("the boxes got wet, never mind"), None);
        assert_eq!(after_cancelling("the boxes got wet"), None);
    }
}
