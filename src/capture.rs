//! Model-free microphone capture. The helper process stays ready while the mic is closed.
use crate::{MAX_BYTES, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Sample, SampleFormat, SizedSample};
use serde::Deserialize;
use serde_json::json;
use std::{
    io::{self, BufRead, Write},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
struct Command {
    op: String,
    id: u64,
    #[serde(default)]
    device: String,
}
enum Control {
    Request(Command),
    Fault(u64),
    Exit,
}

fn devices() -> Result<Vec<serde_json::Value>> {
    Ok(cpal::default_host()
        .input_devices()?
        .filter_map(|d| {
            Some(json!({"id": d.id().ok()?.to_string(), "name": d.description().ok()?.name()}))
        })
        .collect())
}

type DeviceEntry = (String, cpal::Device, cpal::SupportedStreamConfig);
fn open(
    device: &str,
    id: u64,
    control: mpsc::Sender<Control>,
    catalog: &[DeviceEntry],
) -> Result<cpal::Stream> {
    let (_selected, mic, config) = catalog
        .iter()
        .find(|(key, _, _)| device.is_empty() || key == device)
        .ok_or("Input not available")?;
    let rate = config.sample_rate();
    let channels = usize::from(config.channels());
    if channels == 0 || !tinyasr::lid::RATES.contains(&rate) {
        return Err("Unsupported input".into());
    }
    let (tx, rx) = mpsc::sync_channel::<Vec<f32>>(128);
    let cfg = config.config();
    let stream = match config.sample_format() {
        SampleFormat::F32 => build::<f32>(&mic, &cfg, channels, tx, control.clone(), id)?,
        SampleFormat::I16 => build::<i16>(&mic, &cfg, channels, tx, control.clone(), id)?,
        SampleFormat::U16 => build::<u16>(&mic, &cfg, channels, tx, control.clone(), id)?,
        _ => return Err("Unsupported microphone sample format".into()),
    };
    stream.play()?;
    thread::spawn(move || {
        let mut pcm = Recorder::new(rate);
        let mut first = true;
        for block in rx {
            if block.is_empty() {
                continue;
            }
            if first {
                println!("{}", json!({"id":id,"event":"started"}));
                let _ = io::stdout().flush();
                first = false;
            }
            if let Some(frame) = pcm.push(&block, false) {
                emit(id, &frame);
            }
        }
        if let Some(frame) = pcm.push(&[], true) {
            emit(id, &frame);
        }
        println!("{}", json!({"id":id,"event":"end","bytes":pcm.sent*2}));
        let _ = io::stdout().flush();
    });
    Ok(stream)
}

fn build<T: SizedSample + Sample + Send + 'static>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    channels: usize,
    tx: mpsc::SyncSender<Vec<f32>>,
    failed: mpsc::Sender<Control>,
    id: u64,
) -> Result<cpal::Stream>
where
    f32: cpal::FromSample<T>,
{
    let error_tx = failed.clone();
    Ok(device.build_input_stream(
        config,
        move |data: &[T], _| {
            let mono = data
                .chunks_exact(channels)
                .map(|f| f.iter().map(|x| x.to_sample::<f32>()).sum::<f32>() / channels as f32)
                .collect();
            if tx.try_send(mono).is_err() {
                let _ = failed.send(Control::Fault(id));
            }
        },
        move |_| {
            let _ = error_tx.send(Control::Fault(id));
        },
        None,
    )?)
}

struct Recorder {
    rate: u32,
    data: Vec<f32>,
    position: f64,
    sent: usize,
}
impl Recorder {
    fn new(rate: u32) -> Self {
        Self {
            rate,
            data: Vec::new(),
            position: 0.,
            sent: 0,
        }
    }
    fn push(&mut self, input: &[f32], last: bool) -> Option<Vec<f32>> {
        if self.sent >= MAX_BYTES / 2 {
            return None;
        }
        self.data.extend_from_slice(input);
        let step = self.rate as f64 / 16_000.;
        let mut output = Vec::new();
        while self.position < self.data.len() as f64
            && (last || self.position + 1. < self.data.len() as f64)
        {
            if self.sent + output.len() >= MAX_BYTES / 2 {
                break;
            }
            let i = self.position.floor() as usize;
            let frac = self.position - i as f64;
            let a = self.data[i];
            let b = self.data.get(i + 1).copied().unwrap_or(a);
            output.push(a + (b - a) * frac as f32);
            self.position += step;
        }
        let drop = (self.position.floor() as usize).saturating_sub(1);
        if drop > 0 {
            self.data.drain(..drop);
            self.position -= drop as f64;
        }
        self.sent += output.len();
        (!output.is_empty()).then_some(output)
    }
}
fn emit(id: u64, frame: &[f32]) {
    let mut data = String::with_capacity(frame.len() * 4);
    let mut peak = 0f32;
    for sample in frame {
        peak = peak.max(sample.abs());
        for b in ((sample.clamp(-1., 1.) * 32767.) as i16).to_le_bytes() {
            data.push_str(&format!("{b:02x}"));
        }
    }
    println!(
        "{}",
        json!({"id":id,"event":"pcm","data":data,"level":peak.min(1.)})
    );
    let _ = io::stdout().flush();
}

pub fn run() -> Result<()> {
    let host = cpal::default_host();
    let catalog: Vec<DeviceEntry> = host
        .input_devices()?
        .filter_map(|device| {
            let id = device.id().ok()?.to_string();
            let config = device.default_input_config().ok()?;
            Some((id, device, config))
        })
        .collect();
    let default_id = host
        .default_input_device()
        .and_then(|d| d.id().ok())
        .map(|id| id.to_string());
    let mut catalog = catalog;
    catalog.sort_by_key(|(id, _, _)| Some(id) != default_id.as_ref());
    let (tx, rx) = mpsc::channel();
    let input = tx.clone();
    thread::spawn(move || {
        for line in io::stdin()
            .lock()
            .lines()
            .map_while(std::result::Result::ok)
        {
            let Ok(cmd) = serde_json::from_str(&line) else {
                break;
            };
            if input.send(Control::Request(cmd)).is_err() {
                return;
            }
        }
        let _ = input.send(Control::Exit);
    });
    println!("READY");
    io::stdout().flush()?;
    let mut active: Option<(u64, cpal::Stream, Instant)> = None;
    loop {
        let event = if let Some((id, _, deadline)) = &active {
            rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or(Control::Request(Command {
                    op: "stop".into(),
                    id: *id,
                    device: String::new(),
                }))
        } else {
            rx.recv()?
        };
        match event {
            Control::Exit => return Ok(()),
            Control::Request(cmd) if cmd.op == "list" => {
                println!("{}", json!({"event":"devices","devices":devices().ok()}));
                let _ = io::stdout().flush();
            }
            Control::Request(cmd) if cmd.op == "start" && active.is_none() => {
                match open(&cmd.device, cmd.id, tx.clone(), &catalog) {
                    Ok(stream) => {
                        active = Some((cmd.id, stream, Instant::now() + Duration::from_secs(180)))
                    }
                    Err(e) => {
                        eprintln!("{e}");
                        println!("{}", json!({"id":cmd.id,"event":"error"}));
                    }
                }
            }
            other => {
                let (id, fault) = match other {
                    Control::Fault(id) => (id, true),
                    Control::Request(cmd) if cmd.op == "stop" || cmd.op == "cancel" => {
                        (cmd.id, false)
                    }
                    _ => continue,
                };
                if active.as_ref().is_some_and(|a| a.0 == id) {
                    drop(active.take());
                    if fault {
                        println!("{}", json!({"id":id,"event":"fault"}));
                    }
                    println!("{}", json!({"id":id,"event":"released"}));
                    let _ = io::stdout().flush();
                }
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recorder_never_exceeds_limit() {
        let mut r = Recorder::new(48000);
        let _ = r.push(&vec![0.; 48000 * 200], true);
        assert!(r.sent <= MAX_BYTES / 2);
    }
}
