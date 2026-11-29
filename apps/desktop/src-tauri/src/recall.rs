//! Keeps the "Mirna remembers" passages in step with the notes, embeds them
//! once the on-device model is downloaded, and answers searches from ⌘K and
//! chat.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const WATCHED_TABLES: &[&str] = &[
    "sessions",
    "transcripts",
    "session_documents",
    "humans",
    "session_participants",
];
const DEBOUNCE: Duration = Duration::from_secs(3);
const IDLE_RECHECK: Duration = Duration::from_secs(120);
const EMBED_BATCH: u32 = 32;

pub struct RecallState {
    db: Arc<anlg_db_core::Db>,
    models_root: PathBuf,
    embedder: RwLock<Option<Arc<anlg_recall::Embedder>>>,
    downloading: AtomicBool,
    downloaded_bytes: Arc<AtomicU64>,
    last_error: Mutex<Option<String>>,
    wake: tokio::sync::Notify,
}

impl RecallState {
    fn model_dir(&self) -> PathBuf {
        anlg_recall::model_dir(&self.models_root)
    }

    fn embedder(&self) -> Option<Arc<anlg_recall::Embedder>> {
        self.embedder.read().ok().and_then(|guard| guard.clone())
    }

    fn load_embedder(&self) {
        if self.embedder().is_some() {
            return;
        }
        let Some(files) = anlg_recall::ModelFiles::in_dir(&self.model_dir()) else {
            return;
        };
        match anlg_recall::Embedder::load(&files) {
            Ok(embedder) => {
                if let Ok(mut guard) = self.embedder.write() {
                    *guard = Some(Arc::new(embedder));
                }
            }
            Err(error) => {
                tracing::warn!(%error, "recall_model_load_failed");
                self.set_error(Some(error.to_string()));
            }
        }
    }

    fn set_error(&self, error: Option<String>) {
        if let Ok(mut guard) = self.last_error.lock() {
            *guard = error;
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RecallStatus {
    pub model_downloaded: bool,
    pub model_loaded: bool,
    pub model_size_bytes: f64,
    pub downloading: bool,
    pub downloaded_bytes: f64,
    pub error: Option<String>,
    pub notes: u32,
    pub passages: u32,
    pub embedded: u32,
}

pub fn spawn(app: AppHandle, db: Arc<anlg_db_core::Db>) {
    let models_root = app
        .path()
        .app_data_dir()
        .map(|dir| dir.join("models"))
        .unwrap_or_else(|_| PathBuf::from("models"));
    app.manage(RecallState {
        db: db.clone(),
        models_root,
        embedder: RwLock::new(None),
        downloading: AtomicBool::new(false),
        downloaded_bytes: Arc::new(AtomicU64::new(0)),
        last_error: Mutex::new(None),
        wake: tokio::sync::Notify::new(),
    });
    tauri::async_runtime::spawn(async move {
        run(app, db).await;
    });
}

async fn wait_for_database(app: &AppHandle) -> bool {
    loop {
        if let Some(runtime) = app.try_state::<tauri_plugin_db::ManagedState>() {
            return runtime.wait_until_ready().await.is_ok();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn run(app: AppHandle, db: Arc<anlg_db_core::Db>) {
    let mut changes = db.change_notifier().subscribe();
    if !wait_for_database(&app).await {
        return;
    }
    let state = app.state::<RecallState>();
    // Loading the model reads 120 MB; keep it off the async workers.
    {
        let app = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            app.state::<RecallState>().load_embedder();
        })
        .await;
    }

    loop {
        match anlg_recall::index_changed_sessions(db.pool()).await {
            Ok(report) if report.notes_indexed > 0 || report.notes_removed > 0 => {
                tracing::info!(
                    notes = report.notes_indexed,
                    removed = report.notes_removed,
                    passages = report.passages_written,
                    "recall_indexed"
                );
            }
            Ok(_) => {}
            Err(error) => tracing::warn!(%error, "recall_index_failed"),
        }
        if let Some(embedder) = state.embedder() {
            loop {
                let pool = db.pool().clone();
                let embedder = embedder.clone();
                // Embedding is CPU work; run it on a blocking thread.
                let done = tauri::async_runtime::spawn_blocking(move || {
                    tauri::async_runtime::block_on(anlg_recall::embed_missing(
                        &pool,
                        &embedder,
                        EMBED_BATCH,
                    ))
                })
                .await;
                match done {
                    Ok(Ok(0)) => break,
                    Ok(Ok(_)) => tokio::time::sleep(Duration::from_millis(20)).await,
                    Ok(Err(error)) => {
                        tracing::warn!(%error, "recall_embed_failed");
                        break;
                    }
                    Err(_) => break,
                }
            }
        }

        tokio::select! {
            change = changes.recv() => {
                match change {
                    Ok(change) if WATCHED_TABLES.contains(&change.table.as_str()) => {
                        tokio::time::sleep(DEBOUNCE).await;
                        while changes.try_recv().is_ok() {}
                    }
                    Ok(_) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = state.wake.notified() => {}
            _ = tokio::time::sleep(IDLE_RECHECK) => {}
        }
    }
}

pub async fn search<R: tauri::Runtime>(
    app: &AppHandle<R>,
    input: anlg_recall::SearchInput,
) -> Result<anlg_recall::SearchResult, String> {
    let state = app.state::<RecallState>();
    let pool = state.db.pool().clone();
    let embedder = state.embedder();
    // The query embedding and sentence picking are CPU work.
    tauri::async_runtime::spawn_blocking(move || {
        tauri::async_runtime::block_on(anlg_recall::search(&pool, embedder.as_deref(), input))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

pub async fn status<R: tauri::Runtime>(
    app: &AppHandle<R>) -> Result<RecallStatus, String> {
    let state = app.state::<RecallState>();
    let model = anlg_recall::model_status(&state.model_dir());
    let counts = anlg_recall::passage_counts(state.db.pool())
        .await
        .unwrap_or_default();
    Ok(RecallStatus {
        model_downloaded: model.downloaded,
        model_loaded: state.embedder().is_some(),
        model_size_bytes: model.size_bytes,
        downloading: state.downloading.load(Ordering::Relaxed),
        downloaded_bytes: state.downloaded_bytes.load(Ordering::Relaxed) as f64,
        error: state.last_error.lock().ok().and_then(|guard| guard.clone()),
        notes: counts.notes,
        passages: counts.passages,
        embedded: counts.embedded,
    })
}

/// Starts the model download, if it isn't on this Mac yet. Progress shows in
/// `status`; once it lands, the indexer embeds every passage.
pub fn download_model<R: tauri::Runtime>(
    app: &AppHandle<R>) {
    let state = app.state::<RecallState>();
    if state.downloading.swap(true, Ordering::SeqCst) {
        return;
    }
    state.downloaded_bytes.store(0, Ordering::Relaxed);
    state.set_error(None);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<RecallState>();
        let dir = state.model_dir();
        let result = anlg_recall::download_model(&dir, state.downloaded_bytes.clone()).await;
        match result {
            Ok(()) => {
                let app_for_load = app.clone();
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    app_for_load.state::<RecallState>().load_embedder();
                })
                .await;
                state.wake.notify_one();
            }
            Err(error) => {
                tracing::warn!(%error, "recall_model_download_failed");
                state.set_error(Some(error.to_string()));
            }
        }
        state.downloading.store(false, Ordering::SeqCst);
    });
}
