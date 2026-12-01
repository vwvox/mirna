//! One Dictionary for the Mac and its phones. Either side may add, respell or remove terms and
//! replacements between syncs. A three-way merge against the Dictionary both sides last agreed
//! on keeps every change: something one side removed stays removed, something one side added
//! stays added. When both changed the same entry differently, the Mac's version wins, except
//! that a change beats a removal.

use std::collections::{HashMap, HashSet};

use crate::protocol::{Dictionary, DictionaryReplacement};

/// Bounds that keep a sync small. The apps' own limits are lower.
pub const MAX_TERMS: usize = 500;
pub const MAX_TERM_CHARS: usize = 100;
pub const MAX_REPLACEMENTS: usize = 200;
pub const MAX_FROM_CHARS: usize = 100;
pub const MAX_TO_CHARS: usize = 2_000;

impl Dictionary {
    /// Trimmed, without blanks, repeats (ignoring case and spacing, first one kept) or entries
    /// past the bounds.
    pub fn normalized(&self) -> Dictionary {
        let mut seen = HashSet::new();
        let terms = self
            .terms
            .iter()
            .map(|term| collapse_spaces(term))
            .filter(|term| (2..=MAX_TERM_CHARS).contains(&term.chars().count()))
            .filter(|term| seen.insert(key(term)))
            .take(MAX_TERMS)
            .collect();
        let mut seen = HashSet::new();
        let replacements = self
            .replacements
            .iter()
            .map(|r| DictionaryReplacement {
                from: r.from.trim().to_owned(),
                to: r.to.trim().to_owned(),
            })
            .filter(|r| {
                !r.from.is_empty()
                    && !r.to.is_empty()
                    && r.from.chars().count() <= MAX_FROM_CHARS
                    && r.to.chars().count() <= MAX_TO_CHARS
            })
            .filter(|r| seen.insert(key(&r.from)))
            .take(MAX_REPLACEMENTS)
            .collect();
        Dictionary {
            terms,
            replacements,
        }
    }
}

/// The Dictionary both sides should keep: `mac` and `phone` with each one's changes since
/// `base`, the Dictionary they last agreed on (none the first time: then nothing counts as
/// removed, and the result has every entry from both). The Mac's entries keep their order;
/// the phone's new ones follow in the phone's order.
pub fn merge(base: Option<&Dictionary>, mac: &Dictionary, phone: &Dictionary) -> Dictionary {
    let empty = Dictionary::default();
    let base = base.unwrap_or(&empty).normalized();
    let mac = mac.normalized();
    let phone = phone.normalized();
    let terms = merge_entries(
        &keyed(&base.terms, |t| t),
        &keyed(&mac.terms, |t| t),
        &keyed(&phone.terms, |t| t),
    );
    let replacements = merge_entries(
        &keyed(&base.replacements, |r| &r.from),
        &keyed(&mac.replacements, |r| &r.from),
        &keyed(&phone.replacements, |r| &r.from),
    );
    Dictionary {
        terms,
        replacements,
    }
    .normalized()
}

fn keyed<V>(entries: &[V], text: impl Fn(&V) -> &String) -> Vec<(String, &V)> {
    entries
        .iter()
        .map(|entry| (key(text(entry)), entry))
        .collect()
}

fn merge_entries<V: Clone + PartialEq>(
    base: &[(String, &V)],
    mac: &[(String, &V)],
    phone: &[(String, &V)],
) -> Vec<V> {
    let base: HashMap<&str, &V> = base.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let mac_map: HashMap<&str, &V> = mac.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let phone_map: HashMap<&str, &V> = phone.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let mut keys: Vec<&str> = mac.iter().map(|(k, _)| k.as_str()).collect();
    keys.extend(
        phone
            .iter()
            .map(|(k, _)| k.as_str())
            .filter(|k| !mac_map.contains_key(k)),
    );
    keys.into_iter()
        .filter_map(|k| {
            let (b, m, p) = (
                base.get(k).copied(),
                mac_map.get(k).copied(),
                phone_map.get(k).copied(),
            );
            let kept = if m == p {
                m
            } else if m == b {
                p
            } else if p == b {
                m
            } else {
                // Both changed it: the Mac's version, unless the Mac removed it.
                m.or(p)
            };
            kept.cloned()
        })
        .collect()
}

fn collapse_spaces(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Entries are the same entry when they differ only in case or spacing.
fn key(text: &str) -> String {
    collapse_spaces(text).to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dict(terms: &[&str], replacements: &[(&str, &str)]) -> Dictionary {
        Dictionary {
            terms: terms.iter().map(|t| t.to_string()).collect(),
            replacements: replacements
                .iter()
                .map(|(from, to)| DictionaryReplacement {
                    from: from.to_string(),
                    to: to.to_string(),
                })
                .collect(),
        }
    }

    #[test]
    fn first_sync_keeps_everything_from_both_sides() {
        let mac = dict(&["Werneck", "PostHog"], &[("my email", "a@b.c")]);
        let phone = dict(&["Vini", "posthog"], &[("work site", "mirna.app")]);
        assert_eq!(
            merge(None, &mac, &phone),
            dict(
                &["Werneck", "PostHog", "Vini"],
                &[("my email", "a@b.c"), ("work site", "mirna.app")]
            )
        );
    }

    #[test]
    fn additions_and_removals_on_either_side_are_kept() {
        let base = dict(&["Werneck", "Vinnie", "Supabase"], &[("my email", "a@b.c")]);
        // The Mac removed Supabase and added Mirna; the phone swapped Vinnie for Vini, added Glór
        // and dropped the replacement.
        let mac = dict(&["Werneck", "Vinnie", "Mirna"], &[("my email", "a@b.c")]);
        let phone = dict(&["Werneck", "Vini", "Supabase", "Glór"], &[]);
        assert_eq!(
            merge(Some(&base), &mac, &phone),
            dict(&["Werneck", "Mirna", "Vini", "Glór"], &[])
        );
    }

    #[test]
    fn a_respelling_is_a_change_to_the_same_term() {
        let base = dict(&["vini"], &[]);
        let mac = dict(&["vini"], &[]);
        let phone = dict(&["Vini"], &[]);
        assert_eq!(merge(Some(&base), &mac, &phone), dict(&["Vini"], &[]));
    }

    #[test]
    fn when_both_change_an_entry_the_mac_wins_but_a_change_beats_a_removal() {
        let base = dict(&[], &[("my email", "old@b.c"), ("sig", "Best")]);
        let mac = dict(&[], &[("my email", "mac@b.c")]);
        let phone = dict(&[], &[("my email", "phone@b.c"), ("sig", "Cheers")]);
        assert_eq!(
            merge(Some(&base), &mac, &phone),
            dict(&[], &[("my email", "mac@b.c"), ("sig", "Cheers")])
        );
    }

    #[test]
    fn merging_again_changes_nothing() {
        let base = dict(&["A1", "Werneck"], &[]);
        let mac = dict(&["A1", "Werneck", "Mirna"], &[]);
        let phone = dict(&["Werneck", "Vini"], &[]);
        let merged = merge(Some(&base), &mac, &phone);
        assert_eq!(merge(Some(&merged), &merged, &merged), merged);
        // A phone that lost the answer and asks again with its old base gets the same.
        assert_eq!(merge(Some(&base), &merged, &phone), merged);
    }

    #[test]
    fn normalizing_trims_and_drops_repeats_blanks_and_oversize_entries() {
        let long = "x".repeat(MAX_TERM_CHARS + 1);
        let messy = dict(
            &["  Vini  ", "vini", "a", "", &long, "Post  Hog"],
            &[
                (" my email ", " a@b.c "),
                ("MY EMAIL", "x"),
                ("", "y"),
                ("z", ""),
            ],
        );
        assert_eq!(
            messy.normalized(),
            dict(&["Vini", "Post Hog"], &[("my email", "a@b.c")])
        );
    }
}
