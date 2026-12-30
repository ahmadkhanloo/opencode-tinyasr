use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use tinyasr::{DEFAULT_BEAM, DEFAULT_CONTEXT_SCORE, Files, Models, SAMPLE_RATE, Transcription};

mod capture;
mod glossary;

const ROOT: &str = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/7a22af6ecb5b28aab96afb92be6b528b079a4d7d/models";
const VAD_SHA: &str = "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13";
const LID_FILE: &str = "tinylid.bin.gz";
const LID_SHA: &str = "40237963d6012b31ac8a62a3efe887f0a1a1a07ed6dd99bf0b3e48b739029876";
const PAR_FILE: &str = "tinypar.tpar.gz";
const PAR_SHA: &str = "cc84c450dd4e4fd84932e09f1e4154cced22ce2026a2e949d26ceeca072a4d50";
const MAX_BYTES: usize = 180 * SAMPLE_RATE as usize * 2;
const MAX_OPTIONS: usize = 22_000;
const PREVIEW_START: usize = 0xffff_ffff;
const PREVIEW_AUDIO: usize = 0xffff_fffe;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Deserialize)]
struct Pack {
    pack: String,
    sha256: String,
    size: usize,
    languages: BTreeMap<String, String>,
}

fn model_path(root: &Path, name: &str) -> PathBuf {
    root.join(format!("{name}.tzf.gz"))
}

fn read_verified(path: &Path, hash: &str) -> Result<Vec<u8>> {
    let bytes = std::fs::read(path)?;
    if format!("{:x}", Sha256::digest(&bytes)) != hash {
        return Err(format!("Checksum mismatch for {}", path.display()).into());
    }
    Ok(bytes)
}

fn unpack(path: &Path, hash: &str) -> Result<Vec<u8>> {
    let bytes = read_verified(path, hash)?;
    // The verified gzip trailer supplies the uncompressed size. Reserve once when it is in range.
    let size = bytes
        .last_chunk::<4>()
        .map_or(0, |tail| u32::from_le_bytes(*tail) as usize);
    let mut result = Vec::with_capacity(if size <= 64 * 1024 * 1024 { size } else { 0 });
    GzDecoder::new(&bytes[..]).read_to_end(&mut result)?;
    Ok(result)
}

fn download(path: &Path, hash: &str, size: usize) -> Result<()> {
    if path.exists() && read_verified(path, hash).is_ok() {
        return Ok(());
    }
    let filename = path.file_name().unwrap().to_str().unwrap();
    let temporary = path.with_extension(format!("{}.part", std::process::id()));
    let curl = PathBuf::from(std::env::var("SystemRoot")?).join("System32/curl.exe");
    let saved = (|| -> Result<()> {
        let status = Command::new(curl)
            .args([
                "--disable",
                "--fail",
                "--silent",
                "--show-error",
                "--location",
                "--proto",
                "=https",
                "--max-time",
                "180",
                "--output",
            ])
            .arg(&temporary)
            .arg(format!("{ROOT}/{filename}"))
            .status()?;
        if !status.success() || temporary.metadata()?.len() != size as u64 {
            return Err("Model download failed".into());
        }
        read_verified(&temporary, hash)?;
        std::fs::rename(&temporary, path)?;
        Ok(())
    })();
    if saved.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    saved
}

fn find_pack<'a>(packs: &'a [Pack], language: &str) -> Result<&'a Pack> {
    packs
        .iter()
        .find(|pack| pack.languages.contains_key(language))
        .ok_or_else(|| "Unsupported language".into())
}

fn load(root: &Path, pack: &Pack, vad: &[u8], paragraph_model: Option<&[u8]>) -> Result<Models> {
    let asr = unpack(&model_path(root, &pack.pack), &pack.sha256)?;
    let mut models = Models::load(Files { asr: &asr, vad })?;
    models.set_threads(std::thread::available_parallelism()?.get().min(4));
    models.set_para(paragraph_model)?;
    Ok(models)
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Options {
    glossary: Vec<String>,
    timings: bool,
    programming: bool,
}

#[derive(Serialize)]
struct Timing {
    text: String,
    start: f32,
    end: f32,
}

#[derive(Serialize)]
struct Transcript<'a> {
    text: String,
    language: &'a str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    words: Vec<Timing>,
}

fn samples(bytes: &[u8]) -> impl Iterator<Item = f32> + '_ {
    bytes
        .chunks_exact(2)
        .map(|pair| f32::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0)
}

impl Options {
    fn entries(&self, language: &str) -> Vec<&str> {
        let mut entries = self.phrases();
        if self.programming && language == "fa" {
            entries.extend(include_str!("programming-fa.txt").lines());
        }
        entries
    }

    fn phrases(&self) -> Vec<&str> {
        self.glossary
            .iter()
            .take(32)
            .map(String::as_str)
            .filter(|phrase| phrase.chars().count() <= 100)
            .collect()
    }
}

fn transcribe<'a>(
    models: &Models,
    lang: &'a str,
    bytes: &[u8],
    options: &Options,
) -> Result<Transcript<'a>> {
    let mut decoder = Transcription::new(models, lang, DEFAULT_BEAM)?;
    let entries = options.entries(lang);
    let phrases: Vec<_> = entries
        .iter()
        .copied()
        .filter(|line| !line.contains("=>"))
        .collect();
    if !phrases.is_empty() {
        decoder.set_context_phrases(&phrases, DEFAULT_CONTEXT_SCORE);
    }
    for chunk in bytes.chunks(SAMPLE_RATE as usize * 2) {
        decoder.push(&samples(chunk).collect::<Vec<_>>());
    }
    decoder.finish();
    let mut decoded: Vec<_> = decoder.flatten().collect();
    glossary::Aliases::new(&entries).apply(&mut decoded);
    let mut text = String::new();
    let mut words = Vec::new();
    for word in decoded {
        if !word.join && !text.is_empty() && !text.ends_with('\n') {
            text.push(' ');
        }
        text.push_str(&word.text);
        if options.timings && !word.text.trim().is_empty() {
            words.push(Timing {
                text: word.text,
                start: word.start,
                end: word.end,
            });
        }
    }
    Ok(Transcript {
        text,
        language: lang,
        words,
    })
}

fn identify<'a>(lid: &tinyasr::lid::Model, languages: &'a [&str], bytes: &[u8]) -> Option<&'a str> {
    if bytes.len() < 4 * SAMPLE_RATE as usize {
        return None;
    }
    // Inspect at most the first 30 seconds; remove leading/trailing silence before scoring.
    let audio: Vec<_> = samples(bytes).take(30 * SAMPLE_RATE as usize).collect();
    let speech = lid.speech(&audio)?;
    if speech.len() < 2 * SAMPLE_RATE as usize {
        return None;
    }
    let probs = lid.predict_parallel(&speech, tinyasr::lid::Mode::Fast);
    let top = lid.top(&probs, 2);
    let [(code, best), (_, second)] = top.as_slice() else {
        return None;
    };
    // Use the unrestricted probabilities: an unsupported language should not win by default.
    if *best < 0.55 || best - second < 0.20 {
        return None;
    }
    match_language(code, languages)
}

fn match_language<'a>(detected: &str, languages: &'a [&str]) -> Option<&'a str> {
    languages
        .iter()
        .copied()
        .find(|code| *code == detected || code.split(['-', '_']).next() == Some(detected))
}

fn read_size(input: &mut impl Read) -> io::Result<usize> {
    let mut header = [0; 4];
    input.read_exact(&mut header)?;
    Ok(u32::from_le_bytes(header) as usize)
}

fn read_payload(input: &mut impl Read, size: usize, limit: usize) -> Result<Vec<u8>> {
    if size > limit {
        return Err("Invalid frame size".into());
    }
    let mut bytes = vec![0; size];
    input.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn read_options(input: &mut impl Read, size: usize) -> Result<Options> {
    Ok(serde_json::from_slice(&read_payload(
        input,
        size,
        MAX_OPTIONS,
    )?)?)
}

struct Preview<'a> {
    session: tinyasr::Session<'a>,
    aliases: glossary::Aliases,
    committed: String,
    previous: String,
}

impl<'a> Preview<'a> {
    fn new(model: &'a Models, language: &str, options: &Options) -> Result<Self> {
        let config = tinyasr::Options {
            low_cpu: true,
            ..Default::default()
        };
        let mut session = tinyasr::Session::new(model, language, config)?;
        let phrases: Vec<_> = options
            .phrases()
            .into_iter()
            .filter(|line| !line.contains("=>"))
            .collect();
        session.set_context_phrases(&phrases, DEFAULT_CONTEXT_SCORE);
        Ok(Self {
            session,
            aliases: glossary::Aliases::new(&options.entries(language)),
            committed: String::new(),
            previous: String::new(),
        })
    }

    fn push(&mut self, pcm: &[u8]) -> Option<&str> {
        use tinyasr::Event;
        let mut tentative = Vec::new();
        let mut changed = false;
        for event in self.session.push(&samples(pcm).collect::<Vec<_>>()) {
            match event {
                Event::Commit(mut words) => {
                    self.aliases.apply(&mut words);
                    Self::append(&mut self.committed, words);
                    tentative.clear();
                    changed = true;
                }
                Event::Partial { mut open, tail } => {
                    open.extend(tail);
                    tentative = open;
                    changed = true;
                }
                Event::Replace(_) | Event::Eou { .. } => {}
            }
        }
        if !changed {
            return None;
        }
        let mut text = self.committed.clone();
        self.aliases.apply(&mut tentative);
        Self::append(&mut text, tentative);
        // The composer shows one line of ghost text. Keep the recent words visible.
        if let Some((start, _)) = text.char_indices().rev().nth(159) {
            text = format!("…{}", &text[start..]);
        }
        if text == self.previous {
            return None;
        }
        self.previous = text;
        Some(&self.previous)
    }

    fn append(text: &mut String, words: Vec<tinyasr::Word>) {
        for word in words {
            if !word.join && !text.is_empty() {
                text.push(' ');
            }
            text.push_str(&word.text);
        }
    }
}

fn serve(
    root: &Path,
    packs: &[Pack],
    fallback: &str,
    auto: bool,
    paragraphs: bool,
    legacy: bool,
) -> Result<()> {
    let fallback_pack = find_pack(packs, fallback)?;
    let vad = unpack(&root.join("silero_vad.onnx.gz"), VAD_SHA)?;
    let par = paragraphs
        .then(|| unpack(&root.join(PAR_FILE), PAR_SHA))
        .transpose()?;
    let fallback_model = load(root, fallback_pack, &vad, par.as_deref())?;
    Transcription::new(&fallback_model, fallback, DEFAULT_BEAM)?;
    let candidates: Vec<_> = std::iter::once(fallback)
        .chain(
            packs
                .iter()
                .filter(|pack| model_path(root, &pack.pack).is_file())
                .flat_map(|pack| pack.languages.keys().map(String::as_str)),
        )
        .collect();
    let fallback_base = fallback.split(['-', '_']).next();
    let lid = if auto
        && candidates
            .iter()
            .any(|code| code.split(['-', '_']).next() != fallback_base)
    {
        let mut lid = tinyasr::lid::Model::from_bytes(&unpack(&root.join(LID_FILE), LID_SHA)?)?;
        lid.set_vad(&vad)?;
        lid.set_threads(std::thread::available_parallelism()?.get().min(4));
        Some(lid)
    } else {
        None
    };
    let mut alternate: Option<(&str, Models)> = None;
    let mut preview = None;
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    writeln!(output, "READY")?;
    output.flush()?;
    loop {
        let first = match read_size(&mut input) {
            Ok(size) => size,
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        if !legacy && first == PREVIEW_START {
            let size = read_size(&mut input)?;
            let options = read_options(&mut input, size)?;
            preview = Some(Preview::new(&fallback_model, fallback, &options)?);
            continue;
        }
        if !legacy && first == PREVIEW_AUDIO {
            let size = read_size(&mut input)?;
            if size % 2 != 0 {
                return Err("Invalid preview PCM16 frame".into());
            }
            let pcm = read_payload(&mut input, size, MAX_BYTES)?;
            let text = preview.as_mut().and_then(|state| state.push(&pcm));
            writeln!(output, "{}", serde_json::json!({ "preview": text }))?;
            output.flush()?;
            continue;
        }
        preview = None;
        let (options, size) = if legacy {
            (Options::default(), first)
        } else {
            (read_options(&mut input, first)?, read_size(&mut input)?)
        };
        if size > MAX_BYTES || size % 2 != 0 {
            return Err("Invalid PCM16 frame".into());
        }
        let mut pcm = vec![0; size];
        input.read_exact(&mut pcm)?;
        let language = lid
            .as_ref()
            .and_then(|lid| identify(lid, &candidates, &pcm))
            .unwrap_or(fallback);
        let pack = find_pack(packs, language)?;
        let (model, language) = if pack.pack == fallback_pack.pack {
            (&fallback_model, language)
        } else {
            if alternate.as_ref().map(|(name, _)| *name) != Some(pack.pack.as_str()) {
                // Keep the fallback and at most one other pack warm.
                alternate = None;
                if let Ok(model) = load(root, pack, &vad, par.as_deref()) {
                    alternate = Some((&pack.pack, model));
                }
            }
            alternate
                .as_ref()
                .map(|(_, model)| (model, language))
                .unwrap_or((&fallback_model, fallback))
        };
        let transcript = transcribe(model, language, &pcm, &options)?;
        if legacy {
            writeln!(output, "{}", serde_json::to_string(&transcript.text)?)?;
        } else {
            writeln!(output, "{}", serde_json::to_string(&transcript)?)?;
        }
        output.flush()?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persian_programming_is_optional_and_respects_custom_aliases() {
        let mut options = Options::default();
        assert!(options.entries("fa").is_empty());
        options.programming = true;
        options.glossary.push("داکر => docker".into());
        assert_eq!(options.entries("en"), ["داکر => docker"]);
        let mut words = vec![tinyasr::Word {
            text: "داکر".into(),
            start: 0.0,
            end: 1.0,
            join: false,
        }];
        glossary::Aliases::new(&options.entries("fa")).apply(&mut words);
        assert_eq!(words[0].text, "docker");
    }

    #[test]
    fn auto_respects_script_preference_and_distinct_spoken_variants() {
        let candidates = ["sr_latn", "sr", "ku-Kurmanji", "ku-Sorani", "zh-Hant"];
        assert_eq!(match_language("sr", &candidates), Some("sr_latn"));
        assert_eq!(match_language("ku-Sorani", &candidates), Some("ku-Sorani"));
        assert_eq!(match_language("zh", &candidates), Some("zh-Hant"));
        assert_eq!(match_language("en", &candidates), None);
    }
}

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let command = args.next().ok_or("Missing command")?;
    let language = args.next().unwrap_or_else(|| "fa".into());
    let root = std::env::current_exe()?.parent().unwrap().join("models");
    let catalog = include_str!("../catalog.js")
        .trim()
        .strip_prefix("module.exports = ")
        .and_then(|js| js.strip_suffix(';'))
        .ok_or("Invalid model catalog")?;
    let packs: Vec<Pack> = serde_json::from_str(catalog)?;
    match command.as_str() {
        "capture" => capture::run(),
        "install" => {
            let pack = find_pack(&packs, &language)?;
            std::fs::create_dir_all(&root)?;
            download(&root.join("silero_vad.onnx.gz"), VAD_SHA, 1936861)?;
            download(&model_path(&root, &pack.pack), &pack.sha256, pack.size)?;
            let vad = unpack(&root.join("silero_vad.onnx.gz"), VAD_SHA)?;
            Transcription::new(&load(&root, pack, &vad, None)?, &language, DEFAULT_BEAM)?;
            Ok(())
        }
        "install-extras" => {
            std::fs::create_dir_all(&root)?;
            download(&root.join(LID_FILE), LID_SHA, 3877996)?;
            download(&root.join(PAR_FILE), PAR_SHA, 714826)
        }
        "serve" => serve(&root, &packs, &language, false, false, true),
        "dictate" => {
            let options: Vec<_> = args.collect();
            serve(
                &root,
                &packs,
                &language,
                options.iter().any(|opt| opt == "--auto"),
                options.iter().any(|opt| opt == "--paragraphs"),
                false,
            )
        }
        _ => Err("Expected install, install-extras, dictate or serve".into()),
    }
}
