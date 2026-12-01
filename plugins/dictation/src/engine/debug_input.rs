//! Debug builds only: a WAV file that stands in for the microphone, so a dictation can be
//! driven end to end into real apps without anyone speaking. Release builds never have it.
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use futures_util::stream;

use super::wav::SAMPLE_RATE;

/// Mirna's data folder holds this file only while someone is testing dictation.
pub const FILE_NAME: &str = "debug-dictation-input.wav";

/// The file as a live microphone: its 16 kHz mono samples in real time, then silence.
pub fn open(path: &Path, chunk_size: usize) -> Option<anlg_audio::CaptureStream> {
    let mut reader = hound::WavReader::open(path).ok()?;
    let spec = reader.spec();
    if spec.sample_rate != SAMPLE_RATE || spec.channels != 1 {
        tracing::warn!(?spec, "dictation_debug_input_unsupported");
        return None;
    }
    let samples: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Int => reader
            .samples::<i16>()
            .filter_map(Result::ok)
            .map(|sample| f32::from(sample) / f32::from(i16::MAX))
            .collect(),
        hound::SampleFormat::Float => reader.samples::<f32>().filter_map(Result::ok).collect(),
    };
    tracing::warn!(
        audio_ms = samples.len() as u64 * 1000 / u64::from(SAMPLE_RATE),
        "dictation_debug_input_used"
    );
    let frame = Duration::from_millis(chunk_size as u64 * 1000 / u64::from(SAMPLE_RATE));
    let frames = stream::unfold(0_usize, move |position| {
        let chunk: Vec<f32> = (position..position + chunk_size)
            .map(|index| samples.get(index).copied().unwrap_or(0.0))
            .collect();
        async move {
            tokio::time::sleep(frame).await;
            Some((
                Ok(anlg_audio::CaptureFrame {
                    raw_mic: Arc::from(chunk),
                    raw_speaker: Arc::from([]),
                    aec_mic: None,
                }),
                position + chunk_size,
            ))
        }
    });
    Some(anlg_audio::CaptureStream::new(frames))
}
