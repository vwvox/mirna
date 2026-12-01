use std::sync::Arc;

use tauri::Manager;

#[tauri::command]
#[specta::specta]
pub(crate) async fn capture_target() -> Result<String, String> {
    crate::insertion::capture().await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn play_dictation_sound(sound: crate::insertion::DictationSound) {
    crate::insertion::play_sound(sound);
}

/// Copies a dictation's words the person asked to copy, on this device only.
#[tauri::command]
#[specta::specta]
pub(crate) async fn copy_dictation_text(text: String) -> Result<(), String> {
    if crate::insertion::copy_text(&text) {
        Ok(())
    } else {
        Err("Couldn't copy the text.".into())
    }
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn dictation_target_app(
    target: String,
) -> Result<Option<crate::insertion::TargetApp>, String> {
    crate::insertion::target_app(target).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn begin_dictation<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: crate::engine::BeginDictation,
    updates: tauri::ipc::Channel<crate::engine::DictationUpdate>,
) -> Result<crate::engine::DictationTicket, crate::engine::DictationError> {
    let audio = app
        .state::<Arc<dyn anlg_audio::AudioProvider>>()
        .inner()
        .clone();
    app.state::<crate::engine::Engine>()
        .begin(request, audio, updates)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn attach_dictation_stream<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    operation_id: String,
    stream: crate::preview::PreviewConfig,
) -> Result<(), crate::engine::DictationError> {
    app.state::<crate::engine::Engine>()
        .attach_stream(&operation_id, stream)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn finish_dictation<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    operation_id: String,
) -> Result<crate::engine::DictationFinish, crate::engine::DictationError> {
    app.state::<crate::engine::Engine>()
        .finish(&operation_id)
        .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn complete_dictation<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    operation_id: String,
    batch_text: Option<String>,
) -> Result<String, crate::engine::DictationError> {
    app.state::<crate::engine::Engine>()
        .complete(&operation_id, batch_text)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn release_dictation<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    operation_id: String,
    keep_for_recovery: bool,
) -> Result<Option<String>, crate::engine::DictationError> {
    app.state::<crate::engine::Engine>()
        .release(&operation_id, keep_for_recovery)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn cancel_dictation<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    operation_id: String,
) -> Result<(), crate::engine::DictationError> {
    app.state::<crate::engine::Engine>()
        .cancel(&operation_id)
        .await;
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn retire_dictations<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    reason: crate::engine::RetireReason,
) -> Result<(), crate::engine::DictationError> {
    crate::insertion::retire_targets(match &reason {
        crate::engine::RetireReason::Meeting => None,
        crate::engine::RetireReason::Account { account_id } => Some(account_id),
    });
    app.state::<crate::engine::Engine>().retire(reason).await;
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn list_dictation_recovery<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
) -> Result<Vec<crate::recovery::DictationRecoveryItem>, crate::engine::DictationError> {
    let engine = app.state::<crate::engine::Engine>();
    engine
        .recovery()?
        .list(&account_id, crate::engine::now_ms())
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn prepare_dictation_recovery_audio<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    id: String,
    policy: crate::engine::DictationPolicy,
) -> Result<String, crate::engine::DictationError> {
    let engine = app.state::<crate::engine::Engine>();
    engine
        .recovery()?
        .prepare_audio(&account_id, &id, &policy, crate::engine::now_ms())
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn save_dictation_recovery_text<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    id: String,
    text: String,
) -> Result<(), crate::engine::DictationError> {
    let engine = app.state::<crate::engine::Engine>();
    engine
        .recovery()?
        .save_text(&account_id, &id, text, crate::engine::now_ms())
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn claim_dictation_recovery<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    id: String,
) -> Result<String, crate::engine::DictationError> {
    let engine = app.state::<crate::engine::Engine>();
    engine
        .recovery()?
        .claim(&account_id, &id, crate::engine::now_ms())
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn discard_dictation_recovery<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    id: String,
) -> Result<(), crate::engine::DictationError> {
    let engine = app.state::<crate::engine::Engine>();
    engine
        .recovery()?
        .discard(&account_id, &id, crate::engine::now_ms())
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn fit_dictation_text(
    text: String,
    before: Option<String>,
    can_join: bool,
) -> dictation_core::CaretFit {
    dictation_core::fit_to_caret(&text, before.as_deref(), can_join)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn prepare_dictation_refinement(
    request: dictation_core::RefineRequest,
) -> dictation_core::RefinePlan {
    let said = request.text.clone();
    let plan = dictation_core::prepare_refinement(request);
    if let dictation_core::RefinePlan::Done { outcome } = &plan {
        log_refinement(outcome, dictation_core::RefineNote::of(&said, outcome));
    }
    plan
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn resolve_dictation_refinement(
    pending: dictation_core::PendingRefinement,
    reply: dictation_core::ModelReply,
) -> dictation_core::RefineOutcome {
    let (outcome, note) = dictation_core::resolve_refinement_noted(pending, reply);
    log_refinement(&outcome, note);
    outcome
}

/// One line per cleanup or voice edit: what was typed (cleaned, or the raw words and why) and
/// whether a self-correction was heard or resolved. Sizes and flags only, never words.
fn log_refinement(outcome: &dictation_core::RefineOutcome, note: dictation_core::RefineNote) {
    use dictation_core::RefineOutcome as Outcome;
    let (result, reason) = match outcome {
        Outcome::Cleaned { .. } => ("cleaned", None),
        Outcome::Raw { reason, .. } => ("raw", Some(reason)),
        Outcome::Edited { .. } => ("edited", None),
        Outcome::EditFailed { reason } => ("editFailed", Some(reason)),
        Outcome::Cancelled => ("cancelled", None),
        Outcome::Empty => ("empty", None),
    };
    tracing::info!(
        result,
        reason = %reason.map(|reason| format!("{reason:?}")).unwrap_or_default(),
        heard_correction = note.heard_correction,
        marked_correction = note.marked_correction,
        said_chars = note.said_chars,
        reply_chars = note.reply_chars,
        typed_chars = note.typed_chars,
        "dictation_refined"
    );
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn suggest_dictation_terms(
    request: dictation_core::SuggestRequest,
) -> Vec<String> {
    dictation_core::suggest_terms(&request)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn rank_dictation_terms(request: dictation_core::RankRequest) -> Vec<String> {
    dictation_core::rank_terms(&request)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn record_dictation_terms(request: dictation_core::RecordRequest) -> String {
    dictation_core::record_terms(request)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn read_dictation_context(
    target: String,
    request: crate::insertion::ContextRequest,
) -> Result<crate::insertion::TargetContext, String> {
    crate::insertion::read_context(target, request).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn insert_dictation<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    target: String,
    request: crate::insertion::InsertRequest,
) -> Result<crate::insertion::InsertOutcome, String> {
    let operation_id = request.operation_id.clone();
    let deliverable = operation_id.clone();
    let checker = app.clone();
    let started = std::time::Instant::now();
    let outcome = crate::insertion::insert_dictation(target, request, move || {
        checker
            .state::<crate::engine::Engine>()
            .deliverable(&deliverable)
    })
    .await;
    app.state::<crate::engine::Engine>().log_delivery(
        &operation_id,
        match &outcome {
            Ok(outcome) => outcome.kind(),
            Err(_) => "failed",
        },
        started.elapsed().as_millis() as u64,
    );
    outcome
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn read_dictation_kept(
    target: String,
    request: crate::insertion::ContextRequest,
    edit_id: String,
) -> Result<Option<String>, String> {
    crate::insertion::read_kept(target, request, edit_id).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn release_dictation_target(target: String) -> Result<(), String> {
    crate::insertion::release_target(target).await
}
