package app.mirna.dictation

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.concurrent.Executors

private const val MAX_DICTATION_MS = 10 * 60 * 1000L
private const val NOTICE_MS = 6_000L
private const val NOTICE_WITH_ACTION_MS = 10_000L
private const val KEEP_FOR_RETRY_MS = 2 * 60 * 1000L
/** How long to wait for the live stream's last words before uploading the recording instead. */
private const val LIVE_FINISH_MS = 5_000L

/**
 * One dictation at a time: listen, transcribe, tidy with the Mac's rules, type into the field.
 * Tap the bubble to talk (tap again or Done to finish); touch and hold it to see the dictations.
 */
class DictationController(private val service: DictationService) : BubbleActions {
  private val main = Handler(Looper.getMainLooper())
  private val worker = Executors.newSingleThreadExecutor { Thread(it, "mirna-dictation") }
  val bubble = Bubble(service, this)

  private var recorder: Recorder? = null
  /** The live stream to the speech provider for the dictation in progress, when it streams. */
  @Volatile private var live: LiveTranscription? = null
  private var field: Field? = null
  private var config = DictationConfig.EMPTY
  private var operation = 0
  private var cancel: Cancel? = null
  private var stoppedAt = 0L
  private var noticeAction: (() -> Unit)? = null
  private var retry: (() -> Unit)? = null
  private val autoStop = Runnable { finish() }
  private val dropRetry = Runnable { retry = null }
  private val endNotice = Runnable { settle() }

  private val busy: Boolean
    get() = bubble.state.let { it is BubbleState.Listening || it is BubbleState.Working }

  /** Called by the service whenever the keyboard or focus changes. */
  fun present(keyboardTop: Int?) {
    keyboardTop?.let(bubble::setKeyboardTop)
    when (bubble.state) {
      is BubbleState.Listening,
      is BubbleState.Working,
      is BubbleState.Notice,
      BubbleState.Done -> return
      else -> bubble.show(if (keyboardTop != null) BubbleState.Idle else BubbleState.Hidden)
    }
  }

  fun release() {
    cancelAll()
    main.removeCallbacksAndMessages(null)
    bubble.release()
    worker.shutdownNow()
  }

  override fun tap() {
    when (bubble.state) {
      BubbleState.Idle -> start()
      is BubbleState.Listening -> finish()
      else -> {}
    }
  }

  override fun longPress() {
    if (bubble.state != BubbleState.Idle) return
    DictationLog.event("dictation_history_opened")
    open(DictationStore.load(service).historyUrl)
  }

  override fun cancel() {
    DictationLog.event("dictation_cancelled")
    cancelAll()
    settle()
  }

  override fun finish() {
    main.removeCallbacks(autoStop)
    val rec = recorder ?: return
    recorder = null
    stoppedAt = SystemClock.elapsedRealtime()
    val pcm = rec.stop()
    bubble.hapticStop()
    val audioMs = Speech.durationMs(pcm)
    DictationLog.event(
      "dictation_capture_finished",
      mapOf("audio_ms" to audioMs, "silenced" to rec.silenced, "debug_input" to (Recorder.debugInput(service) != null)),
    )
    if (rec.silenced == true) {
      live?.cancel()
      live = null
      notice(
        "Android paused the microphone",
        "Open Mirna once, then try again. If it keeps happening, let Mirna run in the background.",
        "Open Mirna",
      ) { openMirna() }
      return
    }
    process(pcm, field, config, live)
  }

  override fun noticeAction() {
    val action = noticeAction
    noticeAction = null
    main.removeCallbacks(endNotice)
    bubble.show(BubbleState.Hidden)
    action?.invoke() ?: settle()
  }

  override fun dismissNotice() {
    main.removeCallbacks(endNotice)
    settle()
  }

  private fun start() {
    config = DictationStore.load(service)
    val speech = config.speech
    if (speech == null) {
      notice("Set up dictation first", "Choose a speech provider and add its key in Mirna › Settings › Dictation.", "Open Mirna") {
        openMirna()
      }
      return
    }
    if (service.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      notice("Mirna can't use the microphone", "Allow the microphone for Mirna, then try again.", "Open Mirna") {
        openMirna()
      }
      return
    }
    main.removeCallbacks(dropRetry)
    retry = null
    field = FieldWriter.capture(service)
    val stream = if (LiveTranscription.supports(speech)) LiveTranscription(speech, config.language, config.terms) else null
    val rec =
      Recorder(
        service,
        onLevel = { level -> main.post { bubble.level(level) } },
        onAudio = stream?.let { s -> { pcm: ByteArray -> s.audio(pcm) } },
      )
    if (!rec.start()) {
      notice("The microphone didn't open", "Another app may be using it. Try again in a moment.", null, null)
      return
    }
    recorder = rec
    stream?.start()
    live = stream
    // Set up the connections the words will need while the person is still speaking.
    if (stream == null) Http.warm(speech.baseUrl)
    config.polish?.takeIf { config.cleanup || config.voiceEdit }?.let { Http.warm(it.baseUrl) }
    bubble.show(BubbleState.Listening(SystemClock.elapsedRealtime()))
    bubble.hapticStart()
    main.postDelayed(autoStop, MAX_DICTATION_MS)
    DictationLog.event(
      "dictation_started",
      mapOf(
        "field" to (field != null),
        "readable" to (field?.text != null),
        "field_read" to field?.reading,
        "speech" to speech.provider,
        "polish" to (if (config.cleanup) config.polish?.provider else null),
      ),
    )
  }

  /** [stream]: the live stream that heard this recording, if any; without it the recording is uploaded. */
  private fun process(pcm: ByteArray, target: Field?, config: DictationConfig, stream: LiveTranscription? = null) {
    val speech = config.speech ?: return settle()
    val token = Cancel()
    cancel = token
    val op = ++operation
    bubble.show(BubbleState.Working("Transcribing with ${speech.label}", cloud = true))
    worker.execute {
      val trimmed = Speech.trim(pcm)
      if (trimmed == null) {
        // Nothing was said: no notice, as on the Mac.
        stream?.cancel()
        DictationLog.event("dictation_no_speech", mapOf("audio_ms" to Speech.durationMs(pcm)))
        main.post { if (op == operation) settle() }
        return@execute
      }
      val heardAt = SystemClock.elapsedRealtime()
      // The live stream has heard all but the last moment; if it failed, upload as before.
      val streamed = stream?.finish(LIVE_FINISH_MS)?.takeIf { it.isNotBlank() }
      if (stream != null && streamed == null && !token.cancelled) {
        DictationLog.event(
          "dictation_live_fallback",
          mapOf(
            "kind" to (stream.failure?.kind?.name?.lowercase() ?: "empty"),
            "status" to (stream.failure?.status ?: 0),
            "connect_ms" to stream.connectMs,
          ),
          "warning",
        )
      }
      if (token.cancelled) return@execute
      val wav = if (streamed == null) Speech.wav(trimmed) else null
      val text =
        try {
          streamed ?: SpeechToText.transcribe(speech, wav!!, config.language, config.terms, token)
        } catch (failure: ProviderFailure) {
          DictationLog.event(
            "dictation_failed",
            mapOf("step" to "speech", "kind" to failure.kind.name.lowercase(), "status" to failure.status, "provider" to speech.provider),
            "warning",
          )
          main.post { if (op == operation) failed(failure, speech, pcm, target, config) }
          return@execute
        } catch (_: Throwable) {
          main.post { if (op == operation) failed(ProviderFailure(FailureKind.Failed), speech, pcm, target, config) }
          return@execute
        }
      DictationLog.event(
        "dictation_transcript_ready",
        mapOf(
          "stop_to_transcript_ms" to SystemClock.elapsedRealtime() - stoppedAt,
          "request_ms" to SystemClock.elapsedRealtime() - heardAt,
          "speech_ms" to Speech.durationMs(trimmed),
          "streamed" to (streamed != null),
          "connect_ms" to stream?.connectMs,
          "upload_bytes" to (wav?.size ?: 0),
          "provider" to speech.provider,
          "empty" to text.isBlank(),
        ),
      )
      if (token.cancelled) return@execute
      if (text.isBlank()) {
        main.post { if (op == operation) settle() }
        return@execute
      }
      val selection = target?.selection?.takeIf { config.voiceEdit }
      val polish = config.polish
      if (polish != null && (config.cleanup || selection != null)) {
        main.post {
          if (op == operation) bubble.show(BubbleState.Working("Polishing with ${polish.label}", cloud = true))
        }
      }
      val refined = Refine.run(config, "android-$op", text, selection, target?.before, Styles.forPackage(target?.packageName, config), token)
      if (token.cancelled || op != operation) return@execute
      val started = SystemClock.elapsedRealtime()
      val delivery =
        when (refined) {
          is Refined.Type -> FieldWriter.write(service, target, refined.text, replaceSelection = false)
          is Refined.Edited -> FieldWriter.write(service, target, refined.text, replaceSelection = true)
          else -> Delivery.Nothing
        }
      val insertMs = SystemClock.elapsedRealtime() - started
      main.post { if (op == operation) deliver(refined, delivery, insertMs, target, config) }
    }
  }

  private fun deliver(refined: Refined, delivery: Delivery, insertMs: Long, target: Field?, config: DictationConfig) {
    cancel = null
    val words =
      when (refined) {
        is Refined.Type -> refined.text
        is Refined.Edited -> refined.text
        is Refined.EditFailed -> {
          DictationLog.event("dictation_delivered", mapOf("outcome" to "editFailed", "reason" to refined.reason))
          notice("Couldn't edit the selection", editFailure(refined.reason, config), null, null)
          return
        }
        Refined.Cancelled,
        Refined.Empty -> return settle()
      }
    DictationLog.event(
      "dictation_delivered",
      mapOf(
        "stop_to_text_ms" to SystemClock.elapsedRealtime() - stoppedAt,
        "insert_ms" to insertMs,
        "outcome" to
          when (refined) {
            is Refined.Type -> if (refined.cleaned) "cleaned" else "raw"
            else -> "edited"
          },
        "reason" to (refined as? Refined.Type)?.reason,
        "delivery" to delivery.name.lowercase(),
        "chars" to words.length,
      ),
    )
    if (config.keepRecent) Recent.add(service, words, appLabel(target?.packageName), delivery)
    val rawBecause = (refined as? Refined.Type)?.takeIf { !it.cleaned && config.cleanup }?.reason
    val polisher = config.polish?.label
    when {
      delivery == Delivery.Copied ->
        notice("Copied", "The field closed, so your words are on the clipboard. Long-press a text field to paste them.", null, null)
      rawBecause == "timedOut" && polisher != null -> notice("Typed as spoken", "$polisher took too long to polish it.", null, null)
      rawBecause == "failed" && polisher != null ->
        notice("Typed as spoken", "$polisher didn't answer, so your words went in unpolished.", null, null)
      else -> {
        bubble.show(BubbleState.Done)
        main.postDelayed({ if (bubble.state == BubbleState.Done) settle() }, 700)
      }
    }
  }

  private fun failed(failure: ProviderFailure, speech: Endpoint, pcm: ByteArray, target: Field?, config: DictationConfig) {
    cancel = null
    if (failure.kind == FailureKind.Cancelled) return settle()
    // Titles start with the provider's name, which for a custom one is "your provider".
    val name = speech.label.replaceFirstChar { it.uppercase() }
    retry = { process(pcm, target, config) }
    main.removeCallbacks(dropRetry)
    main.postDelayed(dropRetry, KEEP_FOR_RETRY_MS)
    when (failure.kind) {
      FailureKind.Key ->
        notice("$name refused the key", "Check it in Mirna › Settings › Dictation.", "Open Mirna") { openMirna() }
      FailureKind.Offline ->
        notice("No connection", "Mirna keeps your recording for two minutes. Try again when you're back online.", "Try again") {
          runRetry()
        }
      FailureKind.Busy -> notice("$name is busy", "It may be out of quota. Try again in a moment.", "Try again") { runRetry() }
      FailureKind.Timeout -> notice("$name took too long", "Your recording is kept for two minutes.", "Try again") { runRetry() }
      else -> notice("$name couldn't transcribe it", "Your recording is kept for two minutes.", "Try again") { runRetry() }
    }
  }

  private fun runRetry() {
    val again = retry ?: return settle()
    retry = null
    again()
  }

  private fun editFailure(reason: String?, config: DictationConfig): String =
    when (reason) {
      "noModel" -> "Editing by voice needs a polish provider in Mirna › Settings › Dictation."
      "timedOut" -> "${config.polish?.label ?: "The model"} took too long. The selection is unchanged."
      else -> "The selection is unchanged."
    }

  private fun notice(title: String, body: String?, action: String?, run: (() -> Unit)?) {
    cancelAll()
    noticeAction = run
    bubble.show(BubbleState.Notice(title, body, action))
    main.removeCallbacks(endNotice)
    main.postDelayed(endNotice, if (action != null) NOTICE_WITH_ACTION_MS else NOTICE_MS)
  }

  /** Back to the plain bubble, or hidden, depending on the keyboard now. */
  private fun settle() {
    main.removeCallbacks(endNotice)
    noticeAction = null
    bubble.show(BubbleState.Hidden)
    service.refresh()
  }

  private fun cancelAll() {
    main.removeCallbacks(autoStop)
    recorder?.cancel()
    recorder = null
    live?.cancel()
    live = null
    cancel?.cancel()
    cancel = null
    operation++
  }

  private fun openMirna() = open(DictationStore.load(service).settingsUrl)

  /** Opens [url] in Mirna, or just opens Mirna when there's no link. */
  private fun open(url: String) {
    val intent =
      if (url.isNotEmpty()) Intent(Intent.ACTION_VIEW, Uri.parse(url)).setPackage(service.packageName)
      else service.packageManager.getLaunchIntentForPackage(service.packageName)
    try {
      intent?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)?.let(service::startActivity)
    } catch (_: Throwable) {
      service.packageManager.getLaunchIntentForPackage(service.packageName)?.let {
        service.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      }
    }
    settle()
  }

  private fun appLabel(packageName: String?): String {
    packageName ?: return ""
    return try {
      val info = service.packageManager.getApplicationInfo(packageName, 0)
      service.packageManager.getApplicationLabel(info).toString()
    } catch (_: Throwable) {
      packageName
    }
  }
}

/** Which writing style a dictation uses, by the kind of app it goes into (as on the Mac). */
object Styles {
  private val categories =
    mapOf(
      "personal" to
        setOf(
          "com.whatsapp",
          "com.whatsapp.w4b",
          "org.telegram.messenger",
          "org.telegram.messenger.web",
          "org.thoughtcrime.securesms",
          "com.google.android.apps.messaging",
          "com.samsung.android.messaging",
          "com.android.mms",
          "com.facebook.orca",
          "com.instagram.android",
          "com.discord",
          "jp.naver.line.android",
          "com.viber.voip",
          "com.snapchat.android",
        ),
      "work" to
        setOf(
          "com.Slack",
          "com.microsoft.teams",
          "com.mattermost.rn",
          "us.zoom.videomeetings",
          "com.google.android.apps.dynamite",
        ),
      "email" to
        setOf(
          "com.google.android.gm",
          "com.microsoft.office.outlook",
          "com.readdle.spark",
          "ch.protonmail.android",
          "me.proton.android.mail",
          "com.samsung.android.email.provider",
          "com.yahoo.mobile.client.android.mail",
          "com.fastmail.app",
        ),
    )

  fun category(packageName: String?): String {
    packageName ?: return "other"
    return categories.entries.firstOrNull { packageName in it.value }?.key ?: "other"
  }

  fun forPackage(packageName: String?, config: DictationConfig): String =
    config.styles[category(packageName)]?.takeIf { it in setOf("formal", "casual", "veryCasual") } ?: "formal"
}
