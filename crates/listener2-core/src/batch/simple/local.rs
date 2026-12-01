use std::fs::File;
use std::io::{BufReader, BufWriter};
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::{Stream, StreamExt};
use owhisper_interface::batch_stream::BatchStreamEvent;
use tracing::Instrument;

use anlg_audio_chunking::{AudioChunk, SpeechChunkExt, SpeechChunkingConfig};
use anlg_audio_utils::Source;
use anlg_transcribe_core::TARGET_SAMPLE_RATE;

use super::super::{
    BatchParams, BatchRunMode, BatchRunOutput, format_user_friendly_error, log_batch_failure,
    session_span,
};
use crate::{BatchEvent, BatchRuntime};

pub(super) const SONIQO_PARAKEET_MAX_CHUNK_SAMPLES: usize = TARGET_SAMPLE_RATE as usize * 59 / 2;
pub(super) const SONIQO_DIARIZATION_MAX_SAMPLES: usize = TARGET_SAMPLE_RATE as usize * 10 * 60;
pub(super) const SONIQO_PROGRESS_PLANNED: f64 = 0.05;
const SONIQO_PROGRESS_RANGE: f64 = 0.90;
pub(super) const SONIQO_PROGRESS_MAX: f64 = 0.95;
pub(super) const SONIQO_DIRECT_MIC_MIN_RMS: f64 = 0.0008;
pub(super) const MAX_LOCAL_BATCH_CHANNELS: usize = 8;
const SONIQO_SPEECH_REDEMPTION_TIME: Duration = Duration::from_millis(150);
pub(super) const LOCAL_BATCH_CANCELLED: &str = "Local transcription was cancelled.";
/// Language identification listens to 3-second blocks of speech, at most 60 s
/// per channel spread across the recording, and needs at least 9 s of speech.
pub(super) const SONIQO_LANGUAGE_ID_BLOCK_SAMPLES: usize = TARGET_SAMPLE_RATE as usize * 3;
pub(super) const SONIQO_LANGUAGE_ID_MIN_BLOCKS: usize = 3;
pub(super) const SONIQO_LANGUAGE_ID_MAX_BLOCKS: usize = 20;
const SONIQO_LANGUAGE_ID_SILENCE_RMS: f64 = 0.005;

#[derive(Debug)]
pub(in crate::batch) struct ResampledChannelFile {
    pub(in crate::batch) file: tempfile::NamedTempFile,
    pub(in crate::batch) sample_count: usize,
}

#[cfg(test)]
pub(super) fn resample_audio_to_channel_files<S>(
    source_path: &str,
    source: S,
) -> std::result::Result<Vec<ResampledChannelFile>, String>
where
    S: Source,
{
    resample_audio_to_channel_files_until(source_path, source, || false)
}

pub(in crate::batch) fn resample_audio_to_channel_files_until<S, F>(
    source_path: &str,
    source: S,
    mut is_cancelled: F,
) -> std::result::Result<Vec<ResampledChannelFile>, String>
where
    S: Source,
    F: FnMut() -> bool,
{
    if is_cancelled() {
        return Err(LOCAL_BATCH_CANCELLED.to_string());
    }

    let channel_count = u16::from(source.channels()) as usize;
    if channel_count > MAX_LOCAL_BATCH_CHANNELS {
        return Err(format!(
            "Local transcription supports at most {MAX_LOCAL_BATCH_CHANNELS} audio channels; the recording declares {channel_count}."
        ));
    }
    let parent = Path::new(source_path).parent();
    let mut files = (0..channel_count)
        .map(|_| create_channel_tempfile(parent))
        .collect::<std::io::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: TARGET_SAMPLE_RATE,
        bits_per_sample: 32,
        sample_format: hound::SampleFormat::Float,
    };
    let mut writers = files
        .iter()
        .map(|file| {
            file.reopen()
                .map(BufWriter::new)
                .map_err(anlg_audio_utils::Error::from)
                .and_then(|file| hound::WavWriter::new(file, spec).map_err(Into::into))
        })
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e: anlg_audio_utils::Error| e.to_string())?;
    let mut stereo_difference = 0.0f64;
    let mut stereo_samples = 0usize;

    let info = anlg_audio_utils::for_each_resampled_channel_block::<_, anlg_audio_utils::Error>(
        source,
        TARGET_SAMPLE_RATE,
        |channels| {
            if is_cancelled() {
                return Err(std::io::Error::other(LOCAL_BATCH_CANCELLED).into());
            }
            for (writer, channel) in writers.iter_mut().zip(channels) {
                for sample in *channel {
                    writer.write_sample(*sample)?;
                }
            }
            if channels.len() == 2 {
                stereo_difference += channels[0]
                    .iter()
                    .zip(channels[1])
                    .map(|(left, right)| f64::from((left - right).abs()))
                    .sum::<f64>();
                stereo_samples += channels[0].len().min(channels[1].len());
            }
            Ok(())
        },
    )
    .map_err(|e| e.to_string())?;

    for writer in writers {
        writer.finalize().map_err(|e| e.to_string())?;
    }

    if is_cancelled() {
        return Err(LOCAL_BATCH_CANCELLED.to_string());
    }

    if files.len() == 2
        && stereo_samples > 0
        && stereo_difference / (stereo_samples as f64) < 0.0005
    {
        files.truncate(1);
    }

    Ok(files
        .into_iter()
        .map(|file| ResampledChannelFile {
            file,
            sample_count: info.frame_count,
        })
        .collect())
}

fn create_channel_tempfile(parent: Option<&Path>) -> std::io::Result<tempfile::NamedTempFile> {
    if let Some(parent) = parent
        && crate::batch::upload::is_recovery_directory(parent)
    {
        return tempfile::Builder::new()
            .prefix("anarlog_channel_")
            .suffix(".wav")
            .tempfile_in(parent);
    }
    let in_parent = parent.and_then(|parent| {
        tempfile::Builder::new()
            .prefix("anarlog_channel_")
            .suffix(".wav")
            .tempfile_in(parent)
            .ok()
    });
    match in_parent {
        Some(file) => Ok(file),
        None => tempfile::Builder::new()
            .prefix("anarlog_channel_")
            .suffix(".wav")
            .tempfile(),
    }
}

pub(in crate::batch) async fn run_apple_speech_batch(
    runtime: Arc<dyn BatchRuntime>,
    params: BatchParams,
    listen_params: owhisper_interface::ListenParams,
) -> crate::Result<BatchRunOutput> {
    let span = session_span(&params.session_id);

    async {
        let locale = anlg_transcribe_speechanalyzer::resolve_session_locale(
            &listen_params.languages,
        )
        .ok_or_else(|| crate::BatchFailure::DirectRequestFailed {
            provider: "apple-speech".to_string(),
            message:
                "Add this language in System Settings > General > Language & Region to transcribe it with Apple Speech."
                    .to_string(),
        })?;
        let file_path = params.file_path.clone();
        let started_at = Instant::now();

        tracing::info!(
            anarlog.stt.provider.name = "apple-speech",
            anarlog.stt.language = %locale,
            "apple_speech_batch_start"
        );

        let session_id = params.session_id.clone();
        let progress_runtime = runtime.clone();
        let transcribed = tokio::task::spawn_blocking(move || {
            let progress = SoniqoProgressReporter {
                runtime: progress_runtime,
                session_id,
            };
            transcribe_apple_speech_file(&file_path, &locale, Some(&progress))
        })
        .await
        .map_err(|e| crate::BatchFailure::DirectRequestFailed {
            provider: "apple-speech".to_string(),
            message: format!("Apple Speech transcription task failed: {e}"),
        })?
        .map_err(|e| {
            let message = format_user_friendly_error(&e);
            log_batch_failure("apple_speech_batch", &e);
            crate::BatchFailure::DirectRequestFailed {
                provider: "apple-speech".to_string(),
                message,
            }
        })?;

        tracing::info!(
            anarlog.stt.provider.name = "apple-speech",
            elapsed_ms = started_at.elapsed().as_millis() as u64,
            transcript.channel_count = transcribed.len(),
            "apple_speech_batch_completed"
        );

        Ok(BatchRunOutput {
            session_id: params.session_id,
            mode: BatchRunMode::Direct,
            response: anlg_transcribe_speechanalyzer::batch_response_from_transcripts(transcribed),
        })
    }
    .instrument(span)
    .await
}

/// Transcribes each recorded channel separately so mic and system audio stay attributable.
fn transcribe_apple_speech_file(
    file_path: &str,
    locale: &str,
    progress: Option<&SoniqoProgressReporter>,
) -> std::result::Result<Vec<anlg_transcribe_speechanalyzer::FileTranscript>, String> {
    ensure_local_batch_running(progress)?;
    let source = anlg_audio_utils::source_from_path(file_path).map_err(|e| e.to_string())?;
    let channels = resample_audio_to_channel_files_until(file_path, source, || {
        local_batch_is_cancelled(progress)
    })?;
    ensure_local_batch_running(progress)?;

    if let Some(progress) = progress {
        progress.emit(SONIQO_PROGRESS_PLANNED);
    }

    let total = channels.len().max(1);
    let mut transcripts = Vec::with_capacity(channels.len());

    for (index, channel) in channels.into_iter().enumerate() {
        ensure_local_batch_running(progress)?;
        let transcript =
            anlg_transcribe_speechanalyzer::transcribe_file(channel.file.path(), locale)
                .map_err(|e| e.to_string())?;
        ensure_local_batch_running(progress)?;
        transcripts.push(transcript);

        if let Some(progress) = progress {
            progress.emit(soniqo_batch_progress(index + 1, total));
        }
    }

    Ok(transcripts)
}

pub(in crate::batch) async fn run_soniqo_batch(
    runtime: Arc<dyn BatchRuntime>,
    params: BatchParams,
    listen_params: owhisper_interface::ListenParams,
) -> crate::Result<BatchRunOutput> {
    let span = session_span(&params.session_id);

    async {
        let model = listen_params
            .model
            .as_deref()
            .ok_or_else(|| crate::BatchFailure::DirectRequestFailed {
                provider: "soniqo".to_string(),
                message: "Missing Soniqo model.".to_string(),
            })?
            .parse::<anlg_transcribe_soniqo::SoniqoModel>()
            .map_err(|e| crate::BatchFailure::DirectRequestFailed {
                provider: "soniqo".to_string(),
                message: e.to_string(),
            })?
            .batch_model();

        let file_path = params.file_path.clone();
        let file_extension = Path::new(&file_path)
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or_default()
            .to_string();
        let language = listen_params
            .languages
            .first()
            .map(anlg_language::Language::bcp47_code);
        let language_hint = soniqo_language_hint(language.as_deref());
        let num_speakers = listen_params.num_speakers;
        let check_language = model.needs_language_check(params.trust_languages, &params.languages);
        let language_label = language.as_deref().unwrap_or("auto").to_string();
        let language_hint_label = language_hint.as_deref().unwrap_or("auto").to_string();
        let started_at = Instant::now();

        tracing::info!(
            anarlog.stt.provider.name = "soniqo",
            anarlog.stt.model = %model,
            anarlog.stt.language = %language_label,
            anarlog.stt.language_hint = %language_hint_label,
            file.extension = %file_extension,
            "soniqo_batch_start"
        );

        let session_id = params.session_id.clone();
        let async_runtime = tokio::runtime::Handle::current();
        let SoniqoFileTranscription {
            transcripts: transcribed,
            routing,
            echo,
        } = tokio::task::spawn_blocking(move || {
            let progress = SoniqoProgressReporter {
                runtime,
                session_id,
            };
            transcribe_soniqo_file(
                model,
                &file_path,
                language_hint.as_deref(),
                num_speakers,
                check_language,
                Some(&progress),
                &async_runtime,
            )
        })
        .await
        .map_err(|_e| {
            tracing::error!(
                anarlog.stt.provider.name = "soniqo",
                anarlog.stt.model = %model,
                error.type = "local_task_join_failed",
                "soniqo_batch_task_join_failed"
            );
            crate::BatchFailure::DirectRequestFailed {
                provider: "soniqo".to_string(),
                message: "Soniqo transcription task failed.".to_string(),
            }
        })?
        .map_err(|e| {
            let message = format_user_friendly_error(&e);
            log_batch_failure("soniqo_batch", &e);
            crate::BatchFailure::DirectRequestFailed {
                provider: "soniqo".to_string(),
                message,
            }
        })?;

        tracing::info!(
            anarlog.stt.provider.name = "soniqo",
            anarlog.stt.model = %routing.model,
            anarlog.stt.requested_model = %model,
            elapsed_ms = started_at.elapsed().as_millis() as u64,
            transcript.channel_count = transcribed.len(),
            "soniqo_batch_completed"
        );

        let mut response =
            anlg_transcribe_soniqo::batch_response_from_channels(routing.model, transcribed);
        response.metadata["soniqo_routing"] = routing.to_json();
        if let Some(echo) = echo {
            response.metadata["mic_echo"] = echo.to_json();
        }

        Ok(BatchRunOutput {
            session_id: params.session_id,
            mode: BatchRunMode::Direct,
            response,
        })
    }
    .instrument(span)
    .await
}

fn transcribe_soniqo_file(
    model: anlg_transcribe_soniqo::SoniqoModel,
    file_path: &str,
    language: Option<&str>,
    num_speakers: Option<u32>,
    check_language: bool,
    progress: Option<&SoniqoProgressReporter>,
    async_runtime: &tokio::runtime::Handle,
) -> std::result::Result<SoniqoFileTranscription, String> {
    ensure_local_batch_running(progress)?;
    let source = anlg_audio_utils::source_from_path(file_path).map_err(|e| e.to_string())?;
    let channel_count = u16::from(source.channels()).max(1) as usize;
    let sample_rate = u32::from(source.sample_rate());
    let duration_ms = source
        .total_duration()
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64);

    tracing::info!(
        anarlog.stt.provider.name = "soniqo",
        anarlog.stt.model = %model,
        anarlog.stt.language = %language.unwrap_or("auto"),
        audio.channel_count = channel_count,
        audio.sample_rate_hz = sample_rate,
        audio.duration_ms = duration_ms.unwrap_or_default(),
        audio.duration_known = duration_ms.is_some(),
        "soniqo_audio_file_loaded"
    );

    let resample_started_at = Instant::now();
    let mut channel_files = resample_audio_to_channel_files_until(file_path, source, || {
        local_batch_is_cancelled(progress)
    })?;
    ensure_local_batch_running(progress)?;
    let resampled_sample_count = channel_files
        .iter()
        .map(|channel| channel.sample_count)
        .sum::<usize>();
    tracing::info!(
        anarlog.stt.provider.name = "soniqo",
        anarlog.stt.model = %model,
        elapsed_ms = resample_started_at.elapsed().as_millis() as u64,
        audio.source_sample_rate_hz = sample_rate,
        audio.target_sample_rate_hz = TARGET_SAMPLE_RATE,
        audio.resampled_sample_count = resampled_sample_count,
        "soniqo_audio_resampled"
    );

    tracing::info!(
        anarlog.stt.provider.name = "soniqo",
        anarlog.stt.model = %model,
        audio.source_channel_count = channel_count,
        audio.transcribed_channel_count = channel_files.len(),
        "soniqo_channels_prepared"
    );

    let transcribed_channel_count = channel_files.len();
    let channel_sample_counts = channel_files
        .iter()
        .map(|channel| channel.sample_count)
        .collect::<Vec<_>>();
    let diarization_within_limit =
        soniqo_diarization_plan_within_limit(&channel_sample_counts, num_speakers);
    let diarization_num_speakers = if diarization_within_limit {
        num_speakers
    } else {
        None
    };
    if !diarization_within_limit {
        tracing::warn!(
            anarlog.stt.provider.name = "soniqo",
            anarlog.stt.model = %model,
            audio.duration_seconds = channel_sample_counts.iter().copied().max().unwrap_or_default()
                as f64
                / TARGET_SAMPLE_RATE as f64,
            diarization.max_duration_seconds =
                SONIQO_DIARIZATION_MAX_SAMPLES / TARGET_SAMPLE_RATE as usize,
            "soniqo_diarization_skipped_for_long_recording"
        );
    }
    if let Some(progress) = progress {
        progress.emit(soniqo_batch_progress(0, transcribed_channel_count));
    }

    // Mic first, Mac audio second: silence what the mic heard from the speakers.
    let echo = if channel_files.len() == 2 {
        ensure_local_batch_running(progress)?;
        let started_at = Instant::now();
        match super::echo::remove_mic_echo(&channel_files[0], &channel_files[1]) {
            Ok((cleaned, report)) => {
                tracing::info!(
                    mic_speech_seconds = report.mic_speech_seconds,
                    removed_seconds = report.removed_seconds,
                    removed_windows = report.removed_windows,
                    usual_delay_ms = report.usual_delay_ms.unwrap_or_default(),
                    elapsed_ms = started_at.elapsed().as_millis() as u64,
                    "soniqo_mic_echo_checked"
                );
                if let Some(cleaned) = cleaned {
                    channel_files[0] = cleaned;
                }
                Some(report)
            }
            Err(error) => {
                tracing::warn!(error = %error, "soniqo_mic_echo_check_failed");
                None
            }
        }
    } else {
        None
    };

    let routing = if check_language {
        route_soniqo_recording(model, &channel_files, progress)?
    } else {
        tracing::info!(
            anarlog.stt.provider.name = "soniqo",
            anarlog.stt.model = %model,
            "soniqo_language_check_skipped"
        );
        SoniqoRouting::unrouted(model)
    };
    let transcription_model = routing.model;
    // Mirna's language setting is usually the app's language, not the
    // meeting's. Qwen3-ASR detects each sentence's language itself (and handles
    // people switching between languages), so a hint would only force, say, a
    // Mandarin lesson into English.
    let transcription_language = if soniqo_detects_language(transcription_model) {
        None
    } else {
        language
    };

    let mut channel_results = Vec::with_capacity(transcribed_channel_count);
    let mut channel_speaker_segments = Vec::with_capacity(transcribed_channel_count);
    for (channel_index, channel) in channel_files.into_iter().enumerate() {
        ensure_local_batch_running(progress)?;
        let speaker_segments = match soniqo_diarization_speaker_count(
            diarization_num_speakers,
            transcribed_channel_count,
            channel_index,
        ) {
            Some(speaker_count) => diarize_soniqo_channel_file(
                model,
                channel_index,
                &channel,
                speaker_count,
                progress,
            )?,
            None => Vec::new(),
        };
        let plan = soniqo_channel_plan(
            transcription_model,
            channel_index,
            channel,
            transcribed_channel_count == 2 && channel_index == 0,
        );
        let channel_result = transcribe_soniqo_channel_chunks(
            transcription_model,
            plan,
            transcription_language,
            progress,
            async_runtime,
        );
        ensure_local_batch_running(progress)?;
        channel_results.push(channel_result);
        channel_speaker_segments.push(speaker_segments);

        if let Some(progress) = progress {
            progress.emit(soniqo_batch_progress(
                channel_index + 1,
                transcribed_channel_count,
            ));
        }
    }

    let mut transcripts = collect_soniqo_channel_transcripts(channel_results)?;
    for (transcript, speaker_segments) in transcripts
        .iter_mut()
        .zip(channel_speaker_segments.into_iter())
    {
        transcript.speaker_segments = speaker_segments;
    }
    Ok(SoniqoFileTranscription {
        transcripts,
        routing,
        echo,
    })
}

pub(super) struct SoniqoFileTranscription {
    transcripts: Vec<anlg_transcribe_soniqo::FileTranscript>,
    routing: SoniqoRouting,
    echo: Option<super::echo::EchoReport>,
}

pub(super) fn soniqo_detects_language(model: anlg_transcribe_soniqo::SoniqoModel) -> bool {
    matches!(
        model,
        anlg_transcribe_soniqo::SoniqoModel::Qwen3Small
            | anlg_transcribe_soniqo::SoniqoModel::Qwen3Large
    )
}

/// Which engine transcribed a recording, and why.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct SoniqoRouting {
    pub(super) requested_model: anlg_transcribe_soniqo::SoniqoModel,
    pub(super) model: anlg_transcribe_soniqo::SoniqoModel,
    /// Top language guesses per channel, likeliest first; empty when that
    /// channel had too little speech to tell.
    pub(super) predictions_by_channel: Vec<Vec<anlg_transcribe_soniqo::LanguagePrediction>>,
    /// A language Parakeet doesn't know was heard, but Qwen3-ASR isn't downloaded.
    pub(super) qwen3_suggested: bool,
}

impl SoniqoRouting {
    fn unrouted(model: anlg_transcribe_soniqo::SoniqoModel) -> Self {
        Self {
            requested_model: model,
            model,
            predictions_by_channel: Vec::new(),
            qwen3_suggested: false,
        }
    }

    /// The language that decided the engine: the one that rerouted the
    /// recording, otherwise the most confident top guess.
    pub(super) fn language(&self) -> Option<&str> {
        let rerouting = self
            .predictions_by_channel
            .iter()
            .filter(|predictions| {
                anlg_transcribe_soniqo::route_batch_model(self.requested_model, predictions)
                    != self.requested_model
            })
            .find_map(|predictions| anlg_transcribe_soniqo::routing_language(predictions));
        rerouting
            .or_else(|| {
                self.predictions_by_channel
                    .iter()
                    .filter_map(|predictions| predictions.first())
                    .max_by(|a, b| a.probability.total_cmp(&b.probability))
            })
            .map(|prediction| prediction.code.as_str())
    }

    /// Saved with the transcript as `metadata_json.engine`; the desktop reads
    /// the guesses to offer Qwen3-ASR when the language was unclear.
    pub(super) fn to_json(&self) -> serde_json::Value {
        let guess = |prediction: &anlg_transcribe_soniqo::LanguagePrediction| {
            serde_json::json!({
                "code": prediction.code,
                "probability": prediction.probability,
            })
        };
        serde_json::json!({
            "requested_model": self.requested_model.to_string(),
            "model": self.model.to_string(),
            "language": self.language(),
            "languages_by_channel": self
                .predictions_by_channel
                .iter()
                .map(|predictions| predictions.first().map(guess))
                .collect::<Vec<_>>(),
            "predictions_by_channel": self
                .predictions_by_channel
                .iter()
                .map(|predictions| {
                    predictions
                        .iter()
                        .map(|prediction| {
                            let mut value = guess(prediction);
                            value["parakeet_knows"] = serde_json::Value::Bool(
                                anlg_transcribe_soniqo::parakeet_knows_language(&prediction.code),
                            );
                            value
                        })
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>(),
            "qwen3_suggested": self.qwen3_suggested,
        })
    }
}

/// Picks the engine for the whole recording. Parakeet only knows 25 European
/// languages, so when any channel speaks another language, or mixes one into
/// English (a Mandarin lesson, say), the recording goes to Qwen3-ASR, which
/// also handles the English around it. One engine per recording keeps both
/// sides of a conversation consistent.
pub(super) fn soniqo_recording_route(
    model: anlg_transcribe_soniqo::SoniqoModel,
    predictions_by_channel: Vec<Vec<anlg_transcribe_soniqo::LanguagePrediction>>,
    qwen3_downloaded: bool,
) -> SoniqoRouting {
    let wants_qwen3 = predictions_by_channel
        .iter()
        .any(|predictions| anlg_transcribe_soniqo::route_batch_model(model, predictions) != model);
    let mut routing = SoniqoRouting {
        predictions_by_channel,
        ..SoniqoRouting::unrouted(model)
    };
    if wants_qwen3 {
        if qwen3_downloaded {
            routing.model = anlg_transcribe_soniqo::SoniqoModel::Qwen3Small;
        } else {
            routing.qwen3_suggested = true;
        }
    }
    routing
}

fn route_soniqo_recording(
    model: anlg_transcribe_soniqo::SoniqoModel,
    channel_files: &[ResampledChannelFile],
    progress: Option<&SoniqoProgressReporter>,
) -> std::result::Result<SoniqoRouting, String> {
    if model != anlg_transcribe_soniqo::SoniqoModel::ParakeetBatch {
        return Ok(SoniqoRouting::unrouted(model));
    }

    let mut predictions_by_channel = Vec::with_capacity(channel_files.len());
    for (channel_index, channel) in channel_files.iter().enumerate() {
        ensure_local_batch_running(progress)?;
        predictions_by_channel.push(identify_soniqo_channel_language(channel_index, channel));
    }

    let qwen3_downloaded = anlg_transcribe_soniqo::is_model_downloaded(
        anlg_transcribe_soniqo::SoniqoModel::Qwen3Small,
    )
    .unwrap_or(false);
    let routing = soniqo_recording_route(model, predictions_by_channel, qwen3_downloaded);
    tracing::info!(
        anarlog.stt.provider.name = "soniqo",
        anarlog.stt.requested_model = %routing.requested_model,
        anarlog.stt.model = %routing.model,
        languages = ?routing
            .predictions_by_channel
            .iter()
            .map(|predictions| predictions.first().map(|p| (p.code.as_str(), p.probability)))
            .collect::<Vec<_>>(),
        predictions = ?routing
            .predictions_by_channel
            .iter()
            .map(|predictions| {
                predictions
                    .iter()
                    .map(|p| (p.code.as_str(), p.probability))
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>(),
        qwen3_suggested = routing.qwen3_suggested,
        "soniqo_recording_routed"
    );
    Ok(routing)
}

/// The first language, across the recording's channels, that the English-only
/// live model could not have transcribed. None when every channel is English
/// or had too little speech to tell.
pub(in crate::batch) fn recording_non_english_language(
    file_path: &str,
) -> std::result::Result<Option<anlg_transcribe_soniqo::LanguagePrediction>, String> {
    let source = anlg_audio_utils::source_from_path(file_path).map_err(|e| e.to_string())?;
    let channel_files = resample_audio_to_channel_files_until(file_path, source, || false)?;
    Ok(channel_files
        .iter()
        .enumerate()
        .find_map(|(channel_index, channel)| {
            let predictions = identify_soniqo_channel_language(channel_index, channel);
            anlg_transcribe_soniqo::non_english_language(&predictions).cloned()
        }))
}

/// The channel's top language guesses, likeliest first, or none when it had
/// too little speech to tell.
fn identify_soniqo_channel_language(
    channel_index: usize,
    channel: &ResampledChannelFile,
) -> Vec<anlg_transcribe_soniqo::LanguagePrediction> {
    let started_at = Instant::now();
    let excerpt = match soniqo_language_id_excerpt(channel.file.path()) {
        Ok(Some(excerpt)) => excerpt,
        Ok(None) => return Vec::new(),
        Err(error) => {
            tracing::warn!(channel.index = channel_index, error = %error, "soniqo_language_id_read_failed");
            return Vec::new();
        }
    };
    match anlg_transcribe_soniqo::identify_language(&excerpt) {
        Ok(mut predictions) => {
            predictions.truncate(anlg_transcribe_soniqo::LANGUAGE_ROUTING_GUESSES);
            let top = predictions.first();
            tracing::info!(
                channel.index = channel_index,
                excerpt.seconds = excerpt.len() as f64 / TARGET_SAMPLE_RATE as f64,
                language = top.map(|p| p.code.as_str()).unwrap_or("unknown"),
                probability = top.map(|p| p.probability).unwrap_or_default(),
                predictions = ?predictions
                    .iter()
                    .map(|p| (p.code.as_str(), p.probability))
                    .collect::<Vec<_>>(),
                elapsed_ms = started_at.elapsed().as_millis() as u64,
                "soniqo_language_identified"
            );
            predictions
        }
        Err(error) => {
            tracing::warn!(channel.index = channel_index, error = %error, "soniqo_language_id_failed");
            Vec::new()
        }
    }
}

/// Up to a minute of a channel's speech, sampled evenly across the recording,
/// read in two passes so long recordings never sit in memory whole.
fn soniqo_language_id_excerpt(path: &Path) -> std::result::Result<Option<Vec<f32>>, String> {
    let mut speech_blocks = Vec::new();
    for_each_soniqo_block(path, SONIQO_LANGUAGE_ID_BLOCK_SAMPLES, |index, block| {
        if soniqo_block_has_speech(block) {
            speech_blocks.push(index);
        }
    })?;
    let Some(picked) = pick_language_id_blocks(&speech_blocks) else {
        return Ok(None);
    };
    let mut excerpt = Vec::with_capacity(picked.len() * SONIQO_LANGUAGE_ID_BLOCK_SAMPLES);
    for_each_soniqo_block(path, SONIQO_LANGUAGE_ID_BLOCK_SAMPLES, |index, block| {
        if picked.binary_search(&index).is_ok() {
            excerpt.extend_from_slice(block);
        }
    })?;
    Ok(Some(excerpt))
}

fn for_each_soniqo_block(
    path: &Path,
    block_samples: usize,
    mut visit: impl FnMut(usize, &[f32]),
) -> std::result::Result<(), String> {
    let mut reader = hound::WavReader::open(path).map_err(|e| e.to_string())?;
    let mut block = Vec::with_capacity(block_samples);
    let mut index = 0;
    for sample in reader.samples::<f32>() {
        block.push(sample.map_err(|e| e.to_string())?);
        if block.len() == block_samples {
            visit(index, &block);
            block.clear();
            index += 1;
        }
    }
    Ok(())
}

/// A block counts as speech when at least half of its 100 ms frames are above
/// the silence floor. The saved mic is zeroed between utterances, so this
/// skips the gaps.
pub(super) fn soniqo_block_has_speech(block: &[f32]) -> bool {
    let frame = TARGET_SAMPLE_RATE as usize / 10;
    let frames = block.len().div_ceil(frame);
    if frames == 0 {
        return false;
    }
    let loud = block
        .chunks(frame)
        .filter(|frame| audio_rms(frame) >= SONIQO_LANGUAGE_ID_SILENCE_RMS)
        .count();
    loud * 2 >= frames
}

/// Indices of the speech blocks to listen to, spread evenly, or None when
/// there's too little speech to tell the language.
pub(super) fn pick_language_id_blocks(speech_blocks: &[usize]) -> Option<Vec<usize>> {
    if speech_blocks.len() < SONIQO_LANGUAGE_ID_MIN_BLOCKS {
        return None;
    }
    if speech_blocks.len() <= SONIQO_LANGUAGE_ID_MAX_BLOCKS {
        return Some(speech_blocks.to_vec());
    }
    Some(
        (0..SONIQO_LANGUAGE_ID_MAX_BLOCKS)
            .map(|i| speech_blocks[i * speech_blocks.len() / SONIQO_LANGUAGE_ID_MAX_BLOCKS])
            .collect(),
    )
}

struct SoniqoProgressReporter {
    runtime: Arc<dyn BatchRuntime>,
    session_id: String,
}

impl SoniqoProgressReporter {
    fn emit(&self, percentage: f64) {
        self.runtime.emit(BatchEvent::BatchResponseStreamed {
            session_id: self.session_id.clone(),
            event: BatchStreamEvent::Progress {
                percentage,
                partial_text: None,
            },
        });
    }

    fn is_cancelled(&self) -> bool {
        self.runtime.is_cancelled()
    }
}

fn local_batch_is_cancelled(progress: Option<&SoniqoProgressReporter>) -> bool {
    progress.is_some_and(SoniqoProgressReporter::is_cancelled)
}

fn ensure_local_batch_running(
    progress: Option<&SoniqoProgressReporter>,
) -> std::result::Result<(), String> {
    if local_batch_is_cancelled(progress) {
        Err(LOCAL_BATCH_CANCELLED.to_string())
    } else {
        Ok(())
    }
}

struct SoniqoChannelPlan {
    channel_index: usize,
    duration_seconds: f64,
    is_direct_mic: bool,
    chunk_strategy: SoniqoChunkStrategy,
    channel: ResampledChannelFile,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SoniqoChunkStrategy {
    Fixed { max_samples: usize },
    SpeechAware,
}

pub(super) struct FixedSoniqoFileChunkIterator {
    reader: hound::WavReader<BufReader<File>>,
    _file: tempfile::NamedTempFile,
    max_samples: usize,
    next_start: usize,
    finished: bool,
}

impl FixedSoniqoFileChunkIterator {
    pub(super) fn new(
        file: tempfile::NamedTempFile,
        max_samples: usize,
    ) -> std::result::Result<Self, String> {
        let reader = hound::WavReader::open(file.path()).map_err(|e| e.to_string())?;
        Ok(Self {
            reader,
            _file: file,
            max_samples,
            next_start: 0,
            finished: false,
        })
    }
}

impl Iterator for FixedSoniqoFileChunkIterator {
    type Item = std::result::Result<AudioChunk, String>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.finished {
            return None;
        }

        let samples = match self
            .reader
            .samples::<f32>()
            .take(self.max_samples)
            .collect::<Result<Vec<_>, _>>()
        {
            Ok(samples) => samples,
            Err(error) => {
                self.finished = true;
                return Some(Err(error.to_string()));
            }
        };
        if samples.is_empty() {
            self.finished = true;
            return None;
        }
        let sample_start = self.next_start;
        let sample_end = sample_start + samples.len();
        self.next_start = sample_end;
        Some(Ok(AudioChunk {
            samples,
            sample_start,
            sample_end,
        }))
    }
}

struct SpeechSoniqoFileChunkIterator {
    chunks: Pin<Box<dyn Stream<Item = Result<AudioChunk, anlg_audio_chunking::Error>>>>,
    async_runtime: tokio::runtime::Handle,
    _file: tempfile::NamedTempFile,
}

impl SpeechSoniqoFileChunkIterator {
    fn new(
        file: tempfile::NamedTempFile,
        async_runtime: &tokio::runtime::Handle,
    ) -> std::result::Result<Self, String> {
        let source = anlg_audio_utils::source_from_path(file.path()).map_err(|e| e.to_string())?;
        let chunks =
            source.speech_chunks(SpeechChunkingConfig::speech(SONIQO_SPEECH_REDEMPTION_TIME));

        Ok(Self {
            chunks: Box::pin(chunks),
            async_runtime: async_runtime.clone(),
            _file: file,
        })
    }
}

impl Iterator for SpeechSoniqoFileChunkIterator {
    type Item = std::result::Result<AudioChunk, String>;

    fn next(&mut self) -> Option<Self::Item> {
        self.async_runtime
            .block_on(self.chunks.as_mut().next())
            .map(|chunk| chunk.map_err(|error| error.to_string()))
    }
}

enum SoniqoFileChunkIterator {
    Fixed(FixedSoniqoFileChunkIterator),
    SpeechAware(SpeechSoniqoFileChunkIterator),
}

impl SoniqoFileChunkIterator {
    fn new(
        file: tempfile::NamedTempFile,
        strategy: SoniqoChunkStrategy,
        async_runtime: &tokio::runtime::Handle,
    ) -> std::result::Result<Self, String> {
        match strategy {
            SoniqoChunkStrategy::Fixed { max_samples } => {
                FixedSoniqoFileChunkIterator::new(file, max_samples).map(Self::Fixed)
            }
            SoniqoChunkStrategy::SpeechAware => {
                SpeechSoniqoFileChunkIterator::new(file, async_runtime).map(Self::SpeechAware)
            }
        }
    }
}

impl Iterator for SoniqoFileChunkIterator {
    type Item = std::result::Result<AudioChunk, String>;

    fn next(&mut self) -> Option<Self::Item> {
        match self {
            Self::Fixed(chunks) => chunks.next(),
            Self::SpeechAware(chunks) => chunks.next(),
        }
    }
}

pub(super) fn soniqo_language_hint(language: Option<&str>) -> Option<String> {
    let language = language?.trim();
    if language.is_empty() {
        return None;
    }

    language
        .split(['-', '_'])
        .next()
        .filter(|value| !value.is_empty())
        .map(|value| value.to_lowercase())
}

pub(super) fn soniqo_batch_progress(completed_chunks: usize, total_chunks: usize) -> f64 {
    if total_chunks == 0 {
        return SONIQO_PROGRESS_PLANNED;
    }

    let ratio = completed_chunks as f64 / total_chunks as f64;
    (SONIQO_PROGRESS_PLANNED + ratio * SONIQO_PROGRESS_RANGE).min(SONIQO_PROGRESS_MAX)
}

pub(super) fn soniqo_diarization_speaker_count(
    num_speakers: Option<u32>,
    channel_count: usize,
    channel_index: usize,
) -> Option<usize> {
    let total = usize::try_from(num_speakers?).ok()?;

    let count = match channel_count {
        1 => total,
        2 if channel_index == 1 => total.saturating_sub(1),
        _ => return None,
    };

    (count >= 2).then_some(count)
}

pub(super) fn collect_soniqo_channel_transcripts<I>(
    transcripts: I,
) -> std::result::Result<Vec<anlg_transcribe_soniqo::FileTranscript>, String>
where
    I: IntoIterator<Item = std::result::Result<anlg_transcribe_soniqo::FileTranscript, String>>,
{
    let mut output = Vec::new();
    let mut successful_channels = 0usize;
    let mut failed_channels = 0usize;

    for transcript in transcripts {
        match transcript {
            Ok(transcript) => {
                successful_channels += 1;
                output.push(transcript);
            }
            Err(_error) => {
                failed_channels += 1;
                tracing::warn!(
                    anarlog.stt.provider.name = "soniqo",
                    error.type = "channel_transcription_failed",
                    "soniqo_channel_transcription_failed"
                );
                output.push(anlg_transcribe_soniqo::FileTranscript::new(
                    String::new(),
                    0.05,
                ));
            }
        }
    }

    if successful_channels == 0 && failed_channels > 0 {
        return Err(format!(
            "Soniqo failed to transcribe all {failed_channels} audio channel(s)."
        ));
    }

    Ok(output)
}

fn soniqo_channel_plan(
    model: anlg_transcribe_soniqo::SoniqoModel,
    channel_index: usize,
    channel: ResampledChannelFile,
    is_direct_mic: bool,
) -> SoniqoChannelPlan {
    let duration_seconds = channel.sample_count as f64 / TARGET_SAMPLE_RATE as f64;
    let sample_count = channel.sample_count;
    let chunk_strategy = soniqo_chunk_strategy(model);
    let (strategy_label, chunk_count) = match chunk_strategy {
        SoniqoChunkStrategy::Fixed { max_samples } => {
            ("fixed", Some(sample_count.div_ceil(max_samples)))
        }
        SoniqoChunkStrategy::SpeechAware => ("speech-aware", None),
    };
    tracing::info!(
        anarlog.stt.provider.name = "soniqo",
        anarlog.stt.model = %model,
        channel.index = channel_index,
        channel.duration_seconds = duration_seconds,
        channel.sample_count = sample_count,
        chunk.strategy = strategy_label,
        chunk.count = chunk_count.unwrap_or_default(),
        chunk.count_known = chunk_count.is_some(),
        "soniqo_channel_chunked"
    );

    SoniqoChannelPlan {
        channel_index,
        duration_seconds,
        is_direct_mic,
        chunk_strategy,
        channel,
    }
}

pub(super) fn soniqo_chunk_strategy(
    model: anlg_transcribe_soniqo::SoniqoModel,
) -> SoniqoChunkStrategy {
    if model.batch_model() == anlg_transcribe_soniqo::SoniqoModel::ParakeetBatch {
        SoniqoChunkStrategy::Fixed {
            max_samples: SONIQO_PARAKEET_MAX_CHUNK_SAMPLES,
        }
    } else {
        SoniqoChunkStrategy::SpeechAware
    }
}

fn diarize_soniqo_channel_file(
    model: anlg_transcribe_soniqo::SoniqoModel,
    channel_index: usize,
    channel: &ResampledChannelFile,
    speaker_count: usize,
    progress: Option<&SoniqoProgressReporter>,
) -> std::result::Result<Vec<anlg_transcribe_soniqo::DiarizationSegment>, String> {
    ensure_local_batch_running(progress)?;
    ensure_soniqo_diarization_within_limit(channel.sample_count)?;
    let mut reader = hound::WavReader::open(channel.file.path()).map_err(|e| e.to_string())?;
    let samples = reader
        .samples::<f32>()
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    ensure_local_batch_running(progress)?;
    let segments = diarize_soniqo_channel(model, channel_index, &samples, speaker_count);
    ensure_local_batch_running(progress)?;
    Ok(segments)
}

pub(super) fn ensure_soniqo_diarization_within_limit(
    sample_count: usize,
) -> std::result::Result<(), String> {
    if sample_count <= SONIQO_DIARIZATION_MAX_SAMPLES {
        return Ok(());
    }
    Err(
        "Soniqo speaker diarization is limited to recordings up to 10 minutes to prevent excessive memory use. Retry without an exact speaker count or use another transcription provider."
            .to_string(),
    )
}

pub(super) fn soniqo_diarization_plan_within_limit(
    channel_sample_counts: &[usize],
    num_speakers: Option<u32>,
) -> bool {
    channel_sample_counts
        .iter()
        .enumerate()
        .all(|(channel_index, sample_count)| {
            match soniqo_diarization_speaker_count(
                num_speakers,
                channel_sample_counts.len(),
                channel_index,
            ) {
                Some(_) => *sample_count <= SONIQO_DIARIZATION_MAX_SAMPLES,
                None => true,
            }
        })
}

fn diarize_soniqo_channel(
    model: anlg_transcribe_soniqo::SoniqoModel,
    channel_index: usize,
    samples: &[f32],
    speaker_count: usize,
) -> Vec<anlg_transcribe_soniqo::DiarizationSegment> {
    let started_at = Instant::now();
    match anlg_transcribe_soniqo::diarize_samples(model, samples, speaker_count) {
        Ok(segments) => {
            tracing::info!(
                anarlog.stt.provider.name = "soniqo",
                anarlog.stt.model = %model,
                channel.index = channel_index,
                speaker.count = speaker_count,
                segment.count = segments.len(),
                elapsed_ms = started_at.elapsed().as_millis() as u64,
                "soniqo_channel_diarization_completed"
            );
            segments
        }
        Err(_error) => {
            tracing::warn!(
                anarlog.stt.provider.name = "soniqo",
                anarlog.stt.model = %model,
                channel.index = channel_index,
                speaker.count = speaker_count,
                elapsed_ms = started_at.elapsed().as_millis() as u64,
                error.type = "local_diarization_failed",
                "soniqo_channel_diarization_failed"
            );
            Vec::new()
        }
    }
}

fn transcribe_soniqo_channel_chunks(
    model: anlg_transcribe_soniqo::SoniqoModel,
    plan: SoniqoChannelPlan,
    language: Option<&str>,
    progress: Option<&SoniqoProgressReporter>,
    async_runtime: &tokio::runtime::Handle,
) -> std::result::Result<anlg_transcribe_soniqo::FileTranscript, String> {
    transcribe_soniqo_channel_chunks_with(
        model,
        plan,
        language,
        progress,
        async_runtime,
        transcribe_soniqo_samples,
    )
}

fn transcribe_soniqo_channel_chunks_with<F>(
    model: anlg_transcribe_soniqo::SoniqoModel,
    plan: SoniqoChannelPlan,
    language: Option<&str>,
    progress: Option<&SoniqoProgressReporter>,
    async_runtime: &tokio::runtime::Handle,
    mut transcribe: F,
) -> std::result::Result<anlg_transcribe_soniqo::FileTranscript, String>
where
    F: FnMut(
        anlg_transcribe_soniqo::SoniqoModel,
        &[f32],
        Option<&str>,
    ) -> std::result::Result<anlg_transcribe_soniqo::FileTranscript, String>,
{
    let mut transcript_chunks = Vec::new();
    let mut successful_chunks = 0usize;
    let mut failed_chunks = 0usize;
    let SoniqoChannelPlan {
        channel_index,
        duration_seconds,
        is_direct_mic,
        chunk_strategy,
        channel,
    } = plan;
    let mut chunks = SoniqoFileChunkIterator::new(channel.file, chunk_strategy, async_runtime)?;
    let mut next_chunk_index = 0usize;

    loop {
        ensure_local_batch_running(progress)?;
        let Some(chunk) = chunks.next() else {
            break;
        };
        ensure_local_batch_running(progress)?;
        let chunk = chunk?;
        let chunk_index = next_chunk_index;
        next_chunk_index += 1;
        let chunk_duration_ms =
            (chunk.sample_end - chunk.sample_start) * 1000 / TARGET_SAMPLE_RATE as usize;
        let chunk_rms = audio_rms(&chunk.samples);
        if is_direct_mic && chunk_rms < SONIQO_DIRECT_MIC_MIN_RMS {
            tracing::info!(
                anarlog.stt.provider.name = "soniqo",
                anarlog.stt.model = %model,
                channel.index = channel_index,
                chunk.index = chunk_index,
                audio.rms = chunk_rms,
                audio.minimum_rms = SONIQO_DIRECT_MIC_MIN_RMS,
                "soniqo_direct_mic_chunk_skipped"
            );
            continue;
        }

        let chunk_started_at = Instant::now();
        tracing::info!(
            anarlog.stt.provider.name = "soniqo",
            anarlog.stt.model = %model,
            channel.index = channel_index,
            chunk.index = chunk_index,
            chunk.sample_start = chunk.sample_start,
            chunk.sample_end = chunk.sample_end,
            chunk.sample_count = chunk.samples.len(),
            chunk.duration_ms = chunk_duration_ms,
            "soniqo_chunk_native_inference_start"
        );

        let transcribed = transcribe(model, &chunk.samples, language);
        ensure_local_batch_running(progress)?;
        let text = match transcribed {
            Ok(transcript) => {
                successful_chunks += 1;
                transcript.text
            }
            Err(_error) => {
                failed_chunks += 1;
                tracing::warn!(
                    anarlog.stt.provider.name = "soniqo",
                    anarlog.stt.model = %model,
                    channel.index = channel_index,
                    chunk.index = chunk_index,
                    elapsed_ms = chunk_started_at.elapsed().as_millis() as u64,
                    error.type = "local_inference_failed",
                    "soniqo_chunk_native_inference_failed"
                );
                continue;
            }
        };

        tracing::info!(
            anarlog.stt.provider.name = "soniqo",
            anarlog.stt.model = %model,
            channel.index = channel_index,
            chunk.index = chunk_index,
            elapsed_ms = chunk_started_at.elapsed().as_millis() as u64,
            transcript.text_chars = text.chars().count(),
            "soniqo_chunk_native_inference_completed"
        );

        let text = text.trim();
        if !text.is_empty() {
            transcript_chunks.push(anlg_transcribe_soniqo::FileTranscriptChunk {
                text: text.to_string(),
                start_seconds: chunk.sample_start as f64 / TARGET_SAMPLE_RATE as f64,
                duration_seconds: (chunk.sample_end - chunk.sample_start) as f64
                    / TARGET_SAMPLE_RATE as f64,
            });
        }
    }

    if successful_chunks == 0 && failed_chunks > 0 {
        return Err(format!(
            "Soniqo failed to transcribe all {failed_chunks} chunk(s) for channel {channel_index}."
        ));
    }

    if failed_chunks > 0 {
        tracing::warn!(
            anarlog.stt.provider.name = "soniqo",
            anarlog.stt.model = %model,
            channel.index = channel_index,
            chunk.success_count = successful_chunks,
            chunk.failed_count = failed_chunks,
            "soniqo_channel_completed_with_chunk_failures"
        );
    }

    if transcript_chunks.is_empty() {
        return Ok(anlg_transcribe_soniqo::FileTranscript::new(
            String::new(),
            duration_seconds,
        ));
    }

    Ok(anlg_transcribe_soniqo::FileTranscript::from_chunks(
        transcript_chunks,
        duration_seconds,
    ))
}

pub(super) fn audio_rms(samples: &[f32]) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }

    let sum_of_squares = samples
        .iter()
        .map(|sample| f64::from(*sample).powi(2))
        .sum::<f64>();
    (sum_of_squares / samples.len() as f64).sqrt()
}

fn transcribe_soniqo_samples(
    model: anlg_transcribe_soniqo::SoniqoModel,
    samples: &[f32],
    language: Option<&str>,
) -> std::result::Result<anlg_transcribe_soniqo::FileTranscript, String> {
    let file = tempfile::Builder::new()
        .prefix("soniqo_channel_")
        .suffix(".wav")
        .tempfile()
        .map_err(|e| e.to_string())?;
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: TARGET_SAMPLE_RATE,
        bits_per_sample: 32,
        sample_format: hound::SampleFormat::Float,
    };

    {
        let mut writer = hound::WavWriter::create(file.path(), spec).map_err(|e| e.to_string())?;
        for sample in samples {
            writer.write_sample(*sample).map_err(|e| e.to_string())?;
        }
        writer.finalize().map_err(|e| e.to_string())?;
    }

    anlg_transcribe_soniqo::transcribe_file(model, file.path(), language).map_err(|e| e.to_string())
}

#[cfg(test)]
mod cancellation_tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;

    struct TestRuntime {
        cancelled: Arc<AtomicBool>,
    }

    impl BatchRuntime for TestRuntime {
        fn emit(&self, _event: BatchEvent) {}

        fn is_cancelled(&self) -> bool {
            self.cancelled.load(Ordering::Acquire)
        }
    }

    #[test]
    fn recovery_channel_files_never_fall_back_outside_the_capture_directory() {
        let root = tempfile::tempdir().unwrap();
        let recovery = root.path().join("audio-recovery");
        std::fs::create_dir(&recovery).unwrap();
        let file = create_channel_tempfile(Some(&recovery)).unwrap();
        assert!(file.path().starts_with(&recovery));
        std::fs::remove_dir_all(&recovery).unwrap();
        assert!(create_channel_tempfile(Some(&recovery)).is_err());
    }

    #[tokio::test]
    async fn cancellation_after_native_inference_skips_remaining_chunks() {
        let file = tempfile::Builder::new().suffix(".wav").tempfile().unwrap();
        let mut writer = hound::WavWriter::create(
            file.path(),
            hound::WavSpec {
                channels: 1,
                sample_rate: TARGET_SAMPLE_RATE,
                bits_per_sample: 32,
                sample_format: hound::SampleFormat::Float,
            },
        )
        .unwrap();
        for sample in [0.1f32, 0.2, 0.3] {
            writer.write_sample(sample).unwrap();
        }
        writer.finalize().unwrap();

        let cancelled = Arc::new(AtomicBool::new(false));
        let progress = SoniqoProgressReporter {
            runtime: Arc::new(TestRuntime {
                cancelled: cancelled.clone(),
            }),
            session_id: "cancel-test".to_string(),
        };
        let plan = SoniqoChannelPlan {
            channel_index: 0,
            duration_seconds: 3.0 / TARGET_SAMPLE_RATE as f64,
            is_direct_mic: false,
            chunk_strategy: SoniqoChunkStrategy::Fixed { max_samples: 1 },
            channel: ResampledChannelFile {
                file,
                sample_count: 3,
            },
        };
        let mut calls = 0usize;

        let error = transcribe_soniqo_channel_chunks_with(
            anlg_transcribe_soniqo::SoniqoModel::ParakeetBatch,
            plan,
            None,
            Some(&progress),
            &tokio::runtime::Handle::current(),
            |_, _, _| {
                calls += 1;
                cancelled.store(true, Ordering::Release);
                Ok(anlg_transcribe_soniqo::FileTranscript::new(
                    "first".to_string(),
                    1.0,
                ))
            },
        )
        .expect_err("cancellation should stop before the next chunk");

        assert_eq!(calls, 1);
        assert_eq!(error, LOCAL_BATCH_CANCELLED);
    }
}
