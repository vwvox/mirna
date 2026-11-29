//! Short teacher clips of a lesson, cut from its recording for the phones:
//! a review on the phone plays them without the whole recording.

use std::path::Path;
use std::time::Duration;

use anlg_audio_utils::Source;

/// Longest clip cut, whatever was asked.
const MAX_CLIP_MS: u64 = 60_000;

/// Cuts `[start_ms, end_ms)` of `audio` into a mono MP3 at `out`: one side of
/// a call recorded on the Mac (`channel` 0 the mic, 1 the call), or both
/// mixed. Returns the file's size and SHA-256.
pub(crate) fn cut_clip(
    audio: &Path,
    start_ms: u64,
    end_ms: u64,
    channel: Option<u8>,
    out: &Path,
) -> Result<(u64, String), String> {
    if end_ms <= start_ms {
        return Err("empty clip".into());
    }
    let length = (end_ms - start_ms).min(MAX_CLIP_MS);
    let decoder = anlg_audio_utils::source_from_path(audio).map_err(|error| error.to_string())?;
    let sample_rate: u32 = decoder.sample_rate().into();
    let channels: u16 = decoder.channels().into();
    let channels = usize::from(channels.max(1));
    let samples: Vec<f32> = decoder
        .skip_duration(Duration::from_millis(start_ms))
        .take_duration(Duration::from_millis(length))
        .collect();
    if samples.is_empty() {
        return Err("no audio in that stretch".into());
    }
    let mono: Vec<f32> = samples
        .chunks(channels)
        .map(|frame| match channel {
            Some(side) if usize::from(side) < frame.len() => frame[usize::from(side)],
            _ => frame.iter().sum::<f32>() / frame.len() as f32,
        })
        .collect();
    let mut encoder =
        anlg_mp3::MonoStreamEncoder::new(sample_rate).map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    encoder
        .encode_f32(&mono, &mut bytes)
        .map_err(|error| error.to_string())?;
    encoder
        .flush(&mut bytes)
        .map_err(|error| error.to_string())?;
    if let Some(dir) = out.parent() {
        std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    }
    let partial = out.with_extension("part");
    std::fs::write(&partial, &bytes).map_err(|error| error.to_string())?;
    std::fs::rename(&partial, out).map_err(|error| error.to_string())?;
    let sha256 = anlg_phone_link::sha256_file(out).map_err(|error| error.to_string())?;
    Ok((bytes.len() as u64, sha256))
}

/// One step of a walk review: Mirna says something, leaves room to answer
/// out loud, then the answer plays.
pub(crate) enum WalkPiece<'a> {
    /// The English, a pause, then the teacher saying it.
    Say { prompt: &'a str, clip: ClipRange },
    /// The teacher, a pause, then the English meaning.
    Meaning { clip: ClipRange, answer: &'a str },
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ClipRange {
    pub start_ms: u64,
    pub end_ms: u64,
    pub channel: Option<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct WalkTimes {
    pub start_ms: u64,
    pub prompt_end_ms: u64,
    pub turn_end_ms: u64,
    pub end_ms: u64,
}

const GAP_MS: u64 = 1_200;
const TARGET_RMS: f32 = 0.08;

/// Says `text` with the Mac's own voice (no network), as mono samples.
fn speak(text: &str, rate: u32, voice: Option<&str>) -> Result<Vec<f32>, String> {
    let dir = tempfile::tempdir().map_err(|error| error.to_string())?;
    let wav = dir.path().join("say.wav");
    let mut command = std::process::Command::new("/usr/bin/say");
    if let Some(voice) = voice.filter(|voice| !voice.trim().is_empty()) {
        command.args(["-v", voice]);
    }
    let status = command
        .arg("-o")
        .arg(&wav)
        .args(["--file-format=WAVE", &format!("--data-format=LEI16@{rate}")])
        .arg("--")
        .arg(text)
        .status()
        .map_err(|error| format!("the Mac couldn't speak: {error}"))?;
    if !status.success() {
        return Err("the Mac couldn't speak the prompt".into());
    }
    let mut reader = hound::WavReader::open(&wav).map_err(|error| error.to_string())?;
    let channels = usize::from(reader.spec().channels.max(1));
    let samples: Vec<f32> = reader
        .samples::<i16>()
        .filter_map(Result::ok)
        .map(|sample| sample as f32 / 32_768.0)
        .collect();
    Ok(samples
        .chunks(channels)
        .map(|frame| frame.iter().sum::<f32>() / frame.len() as f32)
        .collect())
}

/// Evens out loudness so the Mac's voice and a quiet call recording sit at
/// the same level.
fn level(samples: &mut [f32]) {
    let rms = (samples.iter().map(|s| s * s).sum::<f32>() / samples.len().max(1) as f32).sqrt();
    if rms < 1e-4 {
        return;
    }
    let gain = (TARGET_RMS / rms).min(8.0);
    for sample in samples.iter_mut() {
        *sample = (*sample * gain).clamp(-0.98, 0.98);
    }
}

fn read_clip(audio: &Path, range: ClipRange) -> Result<(Vec<f32>, u32), String> {
    let decoder = anlg_audio_utils::source_from_path(audio).map_err(|error| error.to_string())?;
    let rate: u32 = decoder.sample_rate().into();
    let channels: u16 = decoder.channels().into();
    let channels = usize::from(channels.max(1));
    let length = range.end_ms.saturating_sub(range.start_ms).min(MAX_CLIP_MS);
    let samples: Vec<f32> = decoder
        .skip_duration(Duration::from_millis(range.start_ms))
        .take_duration(Duration::from_millis(length))
        .collect();
    let mono = samples
        .chunks(channels)
        .map(|frame| match range.channel {
            Some(side) if usize::from(side) < frame.len() => frame[usize::from(side)],
            _ => frame.iter().sum::<f32>() / frame.len() as f32,
        })
        .collect();
    Ok((mono, rate))
}

fn ms(samples: usize, rate: u32) -> u64 {
    samples as u64 * 1000 / u64::from(rate.max(1))
}

/// Builds the whole walk review as one mono MP3: an intro, then each piece
/// with its pause, so it plays straight through with the screen off.
/// Returns the file's size, SHA-256, the intro's end and each step's times.
pub(crate) fn build_walk(
    audio: &Path,
    intro: &str,
    pieces: &[WalkPiece<'_>],
    voice: Option<&str>,
    out: &Path,
) -> Result<(u64, String, u64, Vec<WalkTimes>), String> {
    let rate = {
        let decoder =
            anlg_audio_utils::source_from_path(audio).map_err(|error| error.to_string())?;
        let rate: u32 = decoder.sample_rate().into();
        rate
    };
    let silence = |ms: u64| vec![0f32; (u64::from(rate) * ms / 1000) as usize];
    let mut track: Vec<f32> = Vec::new();
    let mut said = speak(intro, rate, voice)?;
    level(&mut said);
    track.extend(said);
    track.extend(silence(800));
    let intro_end = ms(track.len(), rate);
    let mut times = Vec::with_capacity(pieces.len());
    for piece in pieces {
        let start = ms(track.len(), rate);
        let (first, second, turn) = match piece {
            WalkPiece::Say { prompt, clip } => {
                let mut prompt = speak(prompt, rate, voice)?;
                level(&mut prompt);
                let (mut answer, _) = read_clip(audio, *clip)?;
                level(&mut answer);
                let turn = (ms(answer.len(), rate) * 16 / 10 + 1_500).clamp(3_500, 9_000);
                (prompt, answer, turn)
            }
            WalkPiece::Meaning { clip, answer } => {
                let (mut heard, _) = read_clip(audio, *clip)?;
                level(&mut heard);
                let mut meaning = speak(answer, rate, voice)?;
                level(&mut meaning);
                (heard, meaning, 4_500)
            }
        };
        if first.is_empty() || second.is_empty() {
            return Err("a walk review step had no audio".into());
        }
        track.extend(first);
        let prompt_end = ms(track.len(), rate);
        track.extend(silence(turn));
        let turn_end = ms(track.len(), rate);
        track.extend(second);
        let end = ms(track.len(), rate);
        track.extend(silence(GAP_MS));
        times.push(WalkTimes {
            start_ms: start,
            prompt_end_ms: prompt_end,
            turn_end_ms: turn_end,
            end_ms: end,
        });
    }
    let mut encoder = anlg_mp3::MonoStreamEncoder::new(rate).map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    encoder
        .encode_f32(&track, &mut bytes)
        .map_err(|error| error.to_string())?;
    encoder
        .flush(&mut bytes)
        .map_err(|error| error.to_string())?;
    if let Some(dir) = out.parent() {
        std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    }
    let partial = out.with_extension("part");
    std::fs::write(&partial, &bytes).map_err(|error| error.to_string())?;
    std::fs::rename(&partial, out).map_err(|error| error.to_string())?;
    let sha256 = anlg_phone_link::sha256_file(out).map_err(|error| error.to_string())?;
    Ok((bytes.len() as u64, sha256, intro_end, times))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_stereo_wav(path: &Path, seconds: u32) {
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: 16_000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(path, spec).unwrap();
        for index in 0..(16_000 * seconds) {
            // A tone on the call side, silence on the mic side.
            let tone = ((index as f32) * 0.05).sin() * 8_000.0;
            writer.write_sample(0i16).unwrap();
            writer.write_sample(tone as i16).unwrap();
        }
        writer.finalize().unwrap();
    }

    #[test]
    fn cuts_one_side_of_a_call_into_a_small_mp3() {
        let dir = tempfile::tempdir().unwrap();
        let audio = dir.path().join("audio.wav");
        write_stereo_wav(&audio, 4);
        let out = dir.path().join("clips").join("c1000-3000-1.mp3");
        let (size, sha256) = cut_clip(&audio, 1_000, 3_000, Some(1), &out).unwrap();
        assert!(out.exists());
        assert_eq!(size, std::fs::metadata(&out).unwrap().len());
        assert_eq!(sha256.len(), 64);
        // Two seconds of 64 kbps mono is about 16 KB.
        assert!(size > 4_000 && size < 40_000, "{size}");
        assert!(!out.with_extension("part").exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn builds_a_walk_review_with_the_macs_voice_and_the_teacher() {
        let dir = tempfile::tempdir().unwrap();
        let audio = dir.path().join("audio.wav");
        write_stereo_wav(&audio, 6);
        let out = dir.path().join("clips").join("walk-1.mp3");
        let clip = ClipRange { start_ms: 1_000, end_ms: 2_500, channel: Some(1) };
        let (size, sha256, intro_end, times) = build_walk(
            &audio,
            "Walk review.",
            &[
                WalkPiece::Say { prompt: "Noodles.", clip },
                WalkPiece::Meaning { clip, answer: "It means noodles." },
            ],
            None,
            &out,
        )
        .unwrap();
        assert!(out.exists() && size > 10_000);
        assert_eq!(sha256.len(), 64);
        assert!(intro_end > 500);
        assert_eq!(times.len(), 2);
        assert!(times[0].start_ms >= intro_end);
        assert!(times[0].prompt_end_ms < times[0].turn_end_ms);
        // The pause is long enough to say the answer.
        assert!(times[0].turn_end_ms - times[0].prompt_end_ms >= 3_500);
        assert!(times[1].start_ms > times[0].end_ms);
    }

    #[test]
    fn refuses_an_empty_stretch() {
        let dir = tempfile::tempdir().unwrap();
        let audio = dir.path().join("audio.wav");
        write_stereo_wav(&audio, 1);
        let out = dir.path().join("x.mp3");
        assert!(cut_clip(&audio, 2_000, 2_000, None, &out).is_err());
        assert!(cut_clip(&audio, 5_000, 6_000, None, &out).is_err());
    }
}
