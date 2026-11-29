//! The on-device model behind search by meaning: multilingual-e5-small
//! (MIT licence, about 120 MB quantized), which puts English, Portuguese,
//! Chinese and some 90 other languages in one space, so a question in English
//! finds a passage said in Chinese. It downloads from Hugging Face only when
//! the person asks for it.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::{Error, Result};

pub const EMBED_MODEL_ID: &str = "multilingual-e5-small-q8";
const REPO: &str = "Xenova/multilingual-e5-small";
const REVISION: &str = "761b726dd34fb83930e26aab4e9ac3899aa1fa78";
const MAX_PASSAGE_TOKENS: usize = 256;
const MAX_QUERY_TOKENS: usize = 96;
const BATCH: usize = 8;

struct RemoteFile {
    remote: &'static str,
    local: &'static str,
    sha256: &'static str,
    bytes: u64,
}

const FILES: [RemoteFile; 2] = [
    RemoteFile {
        remote: "onnx/model_quantized.onnx",
        local: "model_quantized.onnx",
        sha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
        bytes: 118_308_185,
    },
    RemoteFile {
        remote: "tokenizer.json",
        local: "tokenizer.json",
        sha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
        bytes: 17_082_730,
    },
];

pub struct ModelFiles {
    pub model: PathBuf,
    pub tokenizer: PathBuf,
}

/// Where the model lives inside Mirna's models folder.
pub fn model_dir(models_root: &Path) -> PathBuf {
    models_root.join("embed").join(EMBED_MODEL_ID)
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    pub downloaded: bool,
    pub size_bytes: f64,
}

pub fn model_status(dir: &Path) -> ModelStatus {
    let downloaded = FILES.iter().all(|file| {
        std::fs::metadata(dir.join(file.local)).is_ok_and(|meta| meta.len() == file.bytes)
    });
    ModelStatus {
        downloaded,
        size_bytes: FILES.iter().map(|file| file.bytes as f64).sum(),
    }
}

impl ModelFiles {
    pub fn in_dir(dir: &Path) -> Option<Self> {
        model_status(dir).downloaded.then(|| ModelFiles {
            model: dir.join(FILES[0].local),
            tokenizer: dir.join(FILES[1].local),
        })
    }
}

/// Downloads the pinned files, checking each one's SHA-256 before it is put
/// in place. `progress` counts bytes received across both files.
pub async fn download_model(dir: &Path, progress: Arc<AtomicU64>) -> Result<()> {
    tokio::fs::create_dir_all(dir).await?;
    let client = reqwest::Client::new();
    for file in &FILES {
        let target = dir.join(file.local);
        if std::fs::metadata(&target).is_ok_and(|meta| meta.len() == file.bytes) {
            progress.fetch_add(file.bytes, Ordering::Relaxed);
            continue;
        }
        let url = format!("https://huggingface.co/{REPO}/resolve/{REVISION}/{}", file.remote);
        let response = client
            .get(&url)
            .send()
            .await
            .and_then(|response| response.error_for_status())
            .map_err(|error| Error::Download(error.to_string()))?;
        let partial = dir.join(format!("{}.partial", file.local));
        let mut out = tokio::fs::File::create(&partial).await?;
        let mut hasher = Sha256::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|error| Error::Download(error.to_string()))?;
            hasher.update(&chunk);
            out.write_all(&chunk).await?;
            progress.fetch_add(chunk.len() as u64, Ordering::Relaxed);
        }
        out.flush().await?;
        drop(out);
        let digest = hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        if digest != file.sha256 {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(Error::Download(format!(
                "{} did not match its checksum",
                file.local
            )));
        }
        tokio::fs::rename(&partial, &target).await?;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmbedKind {
    Query,
    Passage,
}

pub struct Embedder {
    #[cfg(feature = "embed")]
    inner: embedder_impl::Inner,
}

impl Embedder {
    pub fn load(files: &ModelFiles) -> Result<Self> {
        #[cfg(feature = "embed")]
        {
            Ok(Embedder {
                inner: embedder_impl::Inner::load(files)?,
            })
        }
        #[cfg(not(feature = "embed"))]
        {
            let _ = files;
            Err(Error::Model("built without the embedding model".into()))
        }
    }

    /// One L2-normalized 384-number vector per text.
    pub fn embed(&self, texts: &[&str], kind: EmbedKind) -> Result<Vec<Vec<f32>>> {
        #[cfg(feature = "embed")]
        {
            let mut out = Vec::with_capacity(texts.len());
            for batch in texts.chunks(BATCH) {
                out.extend(self.inner.embed_batch(batch, kind)?);
            }
            Ok(out)
        }
        #[cfg(not(feature = "embed"))]
        {
            let _ = (texts, kind);
            Err(Error::Model("built without the embedding model".into()))
        }
    }
}

#[cfg(feature = "embed")]
mod embedder_impl {
    use std::sync::Mutex;

    use anlg_onnx::ort::session::Session;
    use anlg_onnx::ort::value::Tensor;
    use tokenizers::Tokenizer;

    use super::*;

    pub(super) struct Inner {
        session: Mutex<Session>,
        tokenizer: Tokenizer,
        token_type_ids: bool,
        output: String,
    }

    fn model_error(error: impl std::fmt::Display) -> Error {
        Error::Model(error.to_string())
    }

    impl Inner {
        pub(super) fn load(files: &ModelFiles) -> Result<Self> {
            let bytes = std::fs::read(&files.model)?;
            let session = anlg_onnx::load_model_from_bytes(&bytes).map_err(model_error)?;
            let token_type_ids = session
                .inputs
                .iter()
                .any(|input| input.name == "token_type_ids");
            let output = session
                .outputs
                .iter()
                .find(|output| output.name == "last_hidden_state")
                .or_else(|| session.outputs.first())
                .map(|output| output.name.clone())
                .ok_or_else(|| Error::Model("the model has no outputs".into()))?;
            let mut tokenizer = Tokenizer::from_file(&files.tokenizer).map_err(model_error)?;
            tokenizer.with_padding(None);
            let _ = tokenizer.with_truncation(None);
            Ok(Inner {
                session: Mutex::new(session),
                tokenizer,
                token_type_ids,
                output,
            })
        }

        pub(super) fn embed_batch(&self, texts: &[&str], kind: EmbedKind) -> Result<Vec<Vec<f32>>> {
            let (prefix, max_tokens) = match kind {
                EmbedKind::Query => ("query: ", MAX_QUERY_TOKENS),
                EmbedKind::Passage => ("passage: ", MAX_PASSAGE_TOKENS),
            };
            let inputs: Vec<String> = texts.iter().map(|text| format!("{prefix}{text}")).collect();
            let encodings = self
                .tokenizer
                .encode_batch(inputs, true)
                .map_err(model_error)?;
            let mut rows: Vec<Vec<i64>> = encodings
                .iter()
                .map(|encoding| encoding.get_ids().iter().map(|id| *id as i64).collect())
                .collect();
            for row in &mut rows {
                if row.len() > max_tokens {
                    let last = *row.last().unwrap_or(&2);
                    row.truncate(max_tokens - 1);
                    row.push(last);
                }
            }
            let batch = rows.len();
            let seq = rows.iter().map(Vec::len).max().unwrap_or(1).max(1);
            let mut ids = vec![1i64; batch * seq];
            let mut mask = vec![0i64; batch * seq];
            for (i, row) in rows.iter().enumerate() {
                for (j, id) in row.iter().enumerate() {
                    ids[i * seq + j] = *id;
                    mask[i * seq + j] = 1;
                }
            }
            let mut feeds = vec![
                (
                    "input_ids",
                    Tensor::from_array((vec![batch, seq], ids))
                        .map_err(model_error)?
                        .into_dyn(),
                ),
                (
                    "attention_mask",
                    Tensor::from_array((vec![batch, seq], mask.clone()))
                        .map_err(model_error)?
                        .into_dyn(),
                ),
            ];
            if self.token_type_ids {
                feeds.push((
                    "token_type_ids",
                    Tensor::from_array((vec![batch, seq], vec![0i64; batch * seq]))
                        .map_err(model_error)?
                        .into_dyn(),
                ));
            }
            let mut session = self
                .session
                .lock()
                .map_err(|_| Error::Model("the model is unavailable".into()))?;
            let outputs = session.run(feeds).map_err(model_error)?;
            let (shape, data) = outputs[self.output.as_str()]
                .try_extract_tensor::<f32>()
                .map_err(model_error)?;
            let dims: Vec<usize> = shape.iter().map(|dim| *dim as usize).collect();
            if dims.len() != 3 || dims[0] != batch || dims[1] != seq {
                return Err(Error::Model(format!("unexpected output shape {dims:?}")));
            }
            let hidden = dims[2];
            let mut vectors = Vec::with_capacity(batch);
            for i in 0..batch {
                let mut sum = vec![0f32; hidden];
                let mut count = 0f32;
                for t in 0..seq {
                    if mask[i * seq + t] == 0 {
                        continue;
                    }
                    count += 1.0;
                    let base = (i * seq + t) * hidden;
                    for (k, value) in sum.iter_mut().enumerate() {
                        *value += data[base + k];
                    }
                }
                let count = count.max(1.0);
                for value in &mut sum {
                    *value /= count;
                }
                let norm = sum.iter().map(|v| v * v).sum::<f32>().sqrt().max(1e-12);
                for value in &mut sum {
                    *value /= norm;
                }
                vectors.push(sum);
            }
            Ok(vectors)
        }
    }
}

pub(crate) fn to_blob(vector: &[f32]) -> Vec<u8> {
    vector.iter().flat_map(|value| value.to_le_bytes()).collect()
}

pub(crate) fn from_blob(blob: &[u8]) -> Vec<f32> {
    blob.chunks_exact(4)
        .map(|bytes| f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vectors_round_trip_through_blobs() {
        let vector = vec![0.5f32, -1.25, 3.0];
        assert_eq!(from_blob(&to_blob(&vector)), vector);
    }

    #[test]
    fn missing_files_mean_not_downloaded() {
        let dir = tempfile::tempdir().unwrap();
        let status = model_status(dir.path());
        assert!(!status.downloaded);
        assert!(status.size_bytes > 100_000_000.0);
        assert!(ModelFiles::in_dir(dir.path()).is_none());
    }
}
