use flate2::read::GzDecoder;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use tinyasr::{DEFAULT_BEAM, Files, Models, SAMPLE_RATE, Transcription};

const ROOT: &str = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/7a22af6ecb5b28aab96afb92be6b528b079a4d7d/models";
const VAD_SHA: &str = "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13";
const MAX_BYTES: usize = 180 * SAMPLE_RATE as usize * 2;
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
    let mut result = Vec::new();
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

fn load(root: &Path, pack: &Pack) -> Result<Models> {
    let asr = unpack(&model_path(root, &pack.pack), &pack.sha256)?;
    let vad = unpack(&root.join("silero_vad.onnx.gz"), VAD_SHA)?;
    let mut models = Models::load(Files {
        asr: &asr,
        vad: &vad,
    })?;
    models.set_threads(std::thread::available_parallelism()?.get().min(4));
    Ok(models)
}

fn transcribe(models: &Models, lang: &str, bytes: &[u8]) -> Result<String> {
    let mut decoder = Transcription::new(models, lang, DEFAULT_BEAM)?;
    for chunk in bytes.chunks(SAMPLE_RATE as usize * 2) {
        let samples: Vec<_> = chunk
            .chunks_exact(2)
            .map(|pair| f32::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0)
            .collect();
        decoder.push(&samples);
    }
    decoder.finish();
    let mut text = String::new();
    for piece in decoder {
        for word in piece {
            if !word.join && !text.is_empty() {
                text.push(' ');
            }
            text.push_str(&word.text);
        }
    }
    Ok(text)
}

fn serve(models: &Models, language: &str) -> Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    writeln!(output, "READY")?;
    output.flush()?;
    loop {
        let mut header = [0; 4];
        match input.read_exact(&mut header) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(e) => return Err(e.into()),
        }
        let size = u32::from_le_bytes(header) as usize;
        if size > MAX_BYTES || size % 2 != 0 {
            return Err("Invalid PCM16 frame".into());
        }
        let mut pcm = vec![0; size];
        input.read_exact(&mut pcm)?;
        let text = transcribe(models, language, &pcm)?;
        writeln!(output, "{}", serde_json::to_string(&text)?)?;
        output.flush()?;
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
    let pack = packs
        .iter()
        .find(|p| p.languages.contains_key(&language))
        .ok_or("Unsupported language")?;
    match command.as_str() {
        "install" => {
            std::fs::create_dir_all(&root)?;
            download(&root.join("silero_vad.onnx.gz"), VAD_SHA, 1936861)?;
            download(&model_path(&root, &pack.pack), &pack.sha256, pack.size)?;
            Transcription::new(&load(&root, pack)?, &language, DEFAULT_BEAM)?;
            Ok(())
        }
        "serve" => {
            let models = load(&root, pack)?;
            Transcription::new(&models, &language, DEFAULT_BEAM)?;
            serve(&models, &language)
        }
        _ => Err("Expected install or serve".into()),
    }
}
