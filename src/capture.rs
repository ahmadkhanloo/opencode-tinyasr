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

pub fn devices() -> Result<Vec<serde_json::Value>> {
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

// Process overlapping windows aligned to the sample-rate ratio. The guard
// samples on both sides let the low-pass filter see across block boundaries.
struct Recorder {
    rate: u32,
    data: Vec<f32>,
    skip: usize,
    sent: usize,
}
impl Recorder {
    fn new(rate: u32) -> Self {
        Self {
            rate,
            data: Vec::new(),
            skip: 0,
            sent: 0,
        }
    }
    fn push(&mut self, input: &[f32], last: bool) -> Option<Vec<f32>> {
        const OUT: usize = 16000;
        if self.sent >= MAX_BYTES / 2 {
            return None;
        }
        self.data.extend_from_slice(input);
        let rate = self.rate as usize;
        let (mut a, mut b) = (rate, OUT);
        while b != 0 {
            (a, b) = (b, a % b);
        }
        let unit = rate / a;
        let guard = (16 * rate.div_ceil(OUT)).div_ceil(unit) * unit;
        if !last && self.data.len() < self.skip + rate / 5 + guard {
            return None;
        }
        let end = if last {
            self.data.len()
        } else {
            (self.data.len() - guard) / unit * unit
        };
        let filtered = tinyasr::lid::resample(&self.data, self.rate, OUT as u32);
        let from = self.skip * OUT / rate;
        let to = (end * OUT / rate).min(from + MAX_BYTES / 2 - self.sent);
        let frame = filtered[from..to].to_vec();
        if !last {
            let drop = end.saturating_sub(guard);
            self.data.drain(..drop);
            self.skip = end - drop;
        }
        self.sent += frame.len();
        (!frame.is_empty()).then_some(frame)
    }
}

fn emit(id: u64, frame: &[f32]) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut data = String::with_capacity(frame.len() * 4);
    for sample in frame {
        for b in ((sample.clamp(-1., 1.) * 32767.) as i16).to_le_bytes() {
            data.push(HEX[(b >> 4) as usize] as char);
            data.push(HEX[(b & 15) as usize] as char);
        }
    }
    println!("{}", json!({"id":id,"event":"pcm","data":data}));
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
    fn streaming_matches_whole_recording_including_tail() {
        for rate in [8000, 16000, 44100, 48000, 96000] {
            let audio: Vec<f32> = (0..rate + 123).map(|i| (i as f32 * 0.19).sin()).collect();
            let mut recorder = Recorder::new(rate);
            let mut output = Vec::new();
            for part in audio.chunks(391) {
                output.extend(recorder.push(part, false).unwrap_or_default());
            }
            output.extend(recorder.push(&[], true).unwrap_or_default());
            assert_eq!(output, tinyasr::lid::resample(&audio, rate, 16000));
        }
    }
    #[test]
    fn downsampling_rejects_out_of_band_noise() {
        let tone = |hz: f32| {
            let data: Vec<_> = (0..48000)
                .map(|i| (std::f32::consts::TAU * hz * i as f32 / 48000.).sin())
                .collect();
            let pcm = Recorder::new(48000).push(&data, true).unwrap();
            pcm[100..15900].iter().map(|v| v * v).sum::<f32>() / 15800.
        };
        assert!(tone(1000.) > 0.48);
        assert!(tone(12000.) < 0.0001);
    }
    #[test]
    fn recorder_never_exceeds_limit() {
        let mut r = Recorder::new(48000);
        let _ = r.push(&vec![0.; 48000 * 200], true);
        assert!(r.sent <= MAX_BYTES / 2);
    }
}
