use tinyasr::Word;

struct Alias {
    spoken: String,
    written: String,
}

pub struct Aliases(Vec<Alias>);

fn is_boundary(ch: char) -> bool {
    matches!(
        ch,
        '.' | '!' | '?' | '؟' | ',' | '،' | ':' | ';' | '؛' | '…'
    )
}

fn key(text: &str) -> String {
    text.trim_matches(is_boundary)
        .chars()
        .filter(|ch| {
            !matches!(
                ch,
                '\u{064b}'..='\u{065f}' | '\u{0670}' | '\u{200c}' | '\u{200d}'
            )
        })
        .map(|ch| match ch {
            'ي' | 'ى' => 'ی',
            'ك' => 'ک',
            _ => ch.to_ascii_lowercase(),
        })
        .collect()
}

impl Aliases {
    pub fn new(phrases: &[&str]) -> Self {
        let mut aliases: Vec<_> = phrases
            .iter()
            .filter_map(|line| {
                let (source, target) = line.split_once("=>")?;
                let written = target.trim();
                let spoken: String = source.split_whitespace().map(key).collect();
                if written.is_empty() || spoken.is_empty() {
                    return None;
                }
                Some(Alias {
                    spoken,
                    written: written.to_owned(),
                })
            })
            .collect();
        // Stable ordering gives the custom glossary precedence over an identical preset entry.
        aliases.sort_by_key(|alias| std::cmp::Reverse(alias.spoken.len()));
        Self(aliases)
    }

    /// Match whole spoken phrases while preserving punctuation and time spans.
    pub fn apply(&self, words: &mut Vec<Word>) {
        if self.0.is_empty() || words.is_empty() {
            return;
        }
        let tokens: Vec<_> = words
            .iter()
            .map(|word| (key(&word.text), word.text.ends_with(is_boundary)))
            .collect();
        let mut input = std::mem::take(words).into_iter();
        let mut index = 0;
        while let Some(mut word) = input.next() {
            let matched = self.0.iter().find_map(|alias| {
                let mut remaining = alias.spoken.as_str();
                for (offset, (token, boundary)) in tokens[index..].iter().enumerate() {
                    if token.is_empty() {
                        return None;
                    }
                    remaining = remaining.strip_prefix(token)?;
                    if remaining.is_empty() {
                        return Some((alias, offset + 1));
                    }
                    if *boundary {
                        return None;
                    }
                }
                None
            });
            if let Some((alias, count)) = matched {
                let prefix_len = word.text.len() - word.text.trim_start_matches(is_boundary).len();
                let mut last_text = word.text.clone();
                if count > 1 {
                    for tail in input.by_ref().take(count - 1) {
                        word.end = word.end.max(tail.end);
                        last_text = tail.text;
                    }
                }
                let suffix_at = last_text.trim_end_matches(is_boundary).len();
                word.text = format!(
                    "{}{}{}",
                    &word.text[..prefix_len],
                    alias.written,
                    &last_text[suffix_at..]
                );
                index += count;
            } else {
                index += 1;
            }
            words.push(word);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_whole_phrases_and_keeps_their_timing_and_punctuation() {
        let mut words = ["پكيج", "دات", "جیسون،", "پکیجینگ"]
            .into_iter()
            .enumerate()
            .map(|(i, text)| Word {
                text: text.into(),
                start: i as f32,
                end: i as f32 + 0.5,
                join: false,
            })
            .collect();
        Aliases::new(&["پکیج => package", "پکیج دات جیسون => package.json"]).apply(&mut words);
        assert_eq!(words[0].text, "package.json،");
        assert_eq!((words[0].start, words[0].end), (0.0, 2.5));
        assert_eq!(words[1].text, "پکیجینگ");
    }

    #[test]
    fn joins_recognizer_word_splits_without_crossing_punctuation() {
        let mut words = ["تایپاسکریپت", "فست،", "ای", "پی‌آی", "فست", "ای‌پی‌آی"]
            .into_iter()
            .map(|text| Word {
                text: text.into(),
                start: 0.0,
                end: 1.0,
                join: false,
            })
            .collect();
        Aliases::new(&["تایپ اسکریپت => TypeScript", "فست ای پی آی => FastAPI"]).apply(&mut words);
        assert_eq!(
            words
                .iter()
                .map(|word| word.text.as_str())
                .collect::<Vec<_>>(),
            ["TypeScript", "فست،", "ای", "پی‌آی", "FastAPI"]
        );
    }
}
