package app.mirna.dictation

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.sqrt

const val SAMPLE_RATE = 16_000
private const val FRAME_SAMPLES = SAMPLE_RATE / 50 // 20 ms

/**
 * Captures 16 kHz mono speech for one dictation. [onLevel] gets a 0–1 loudness about 50 times a
 * second, on the capture thread.
 *
 * On the emulator only, while `debug-dictation-input.wav` (16 kHz mono) sits in the app's
 * external files folder, the file is played in real time instead of the microphone, so dictation
 * can be tested end to end without anyone speaking. Real phones always use the microphone.
 */
class Recorder(
  private val context: Context,
  private val onLevel: (Float) -> Unit,
  /** Each 20 ms of audio as it's heard, for streaming it. */
  private val onAudio: ((ByteArray) -> Unit)? = null,
) {
  private val pcm = ByteArrayOutputStream(SAMPLE_RATE * 2 * 30)
  @Volatile private var running = false
  private var thread: Thread? = null
  private var record: AudioRecord? = null
  private var startedAt = 0L

  /** Whether Android silenced the microphone for Mirna (it does so for apps it considers idle). */
  @Volatile var silenced: Boolean? = null
    private set

  val elapsedMs: Long
    get() = if (startedAt == 0L) 0 else SystemClock.elapsedRealtime() - startedAt

  @SuppressLint("MissingPermission")
  fun start(): Boolean {
    val debug = debugInput(context)
    startedAt = SystemClock.elapsedRealtime()
    running = true
    if (debug != null) {
      thread = Thread({ playFile(debug) }, "mirna-dictation-debug-input").apply { start() }
      return true
    }
    val minBuffer =
      AudioRecord.getMinBufferSize(
        SAMPLE_RATE,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
      )
    val size = max(minBuffer, SAMPLE_RATE * 2 / 5)
    val sources = listOf(MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC)
    for (source in sources) {
      val candidate =
        try {
          AudioRecord(source, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size)
        } catch (_: Throwable) {
          null
        }
      if (candidate == null || candidate.state != AudioRecord.STATE_INITIALIZED) {
        candidate?.release()
        continue
      }
      try {
        candidate.startRecording()
      } catch (_: Throwable) {
        candidate.release()
        continue
      }
      if (candidate.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
        candidate.release()
        continue
      }
      record = candidate
      thread = Thread({ capture(candidate) }, "mirna-dictation-capture").apply { start() }
      return true
    }
    running = false
    return false
  }

  /** Stops and returns the 16-bit little-endian PCM heard so far. */
  fun stop(): ByteArray {
    running = false
    thread?.join(1_000)
    thread = null
    release()
    return synchronized(pcm) { pcm.toByteArray() }
  }

  fun cancel() {
    running = false
    thread?.join(500)
    thread = null
    release()
    synchronized(pcm) { pcm.reset() }
  }

  private fun release() {
    record?.let {
      try {
        it.stop()
      } catch (_: Throwable) {}
      it.release()
    }
    record = null
  }

  private fun capture(record: AudioRecord) {
    val buffer = ShortArray(FRAME_SAMPLES)
    val bytes = ByteArray(FRAME_SAMPLES * 2)
    var checkedSilence = false
    while (running) {
      val read = record.read(buffer, 0, buffer.size)
      if (read <= 0) {
        if (read < 0) break
        continue
      }
      append(buffer, read, bytes)
      if (!checkedSilence && elapsedMs > 400) {
        checkedSilence = true
        silenced = clientSilenced(record)
      }
    }
  }

  private fun clientSilenced(record: AudioRecord): Boolean? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
    return try {
      val manager = context.getSystemService(AudioManager::class.java)
      manager.activeRecordingConfigurations
        .firstOrNull { it.clientAudioSessionId == record.audioSessionId }
        ?.isClientSilenced
    } catch (_: Throwable) {
      null
    }
  }

  private fun append(samples: ShortArray, count: Int, scratch: ByteArray) {
    var sum = 0.0
    for (i in 0 until count) {
      val s = samples[i].toInt()
      scratch[i * 2] = (s and 0xff).toByte()
      scratch[i * 2 + 1] = ((s shr 8) and 0xff).toByte()
      sum += (s * s).toDouble()
    }
    synchronized(pcm) { pcm.write(scratch, 0, count * 2) }
    onAudio?.invoke(scratch.copyOf(count * 2))
    val rms = sqrt(sum / count) / 32768.0
    // -55 dBFS (quiet room) to -10 dBFS (close, loud speech) mapped to 0–1.
    val db = if (rms > 0) 20 * log10(rms) else -100.0
    onLevel(((db + 55) / 45).coerceIn(0.0, 1.0).toFloat())
  }

  private fun playFile(file: File) {
    val samples = ShortArray(FRAME_SAMPLES)
    val scratch = ByteArray(FRAME_SAMPLES * 2)
    try {
      RandomAccessFile(file, "r").use { input ->
        input.seek(44)
        val raw = ByteArray(FRAME_SAMPLES * 2)
        var next = SystemClock.elapsedRealtime()
        while (running) {
          val read = input.read(raw)
          val count = if (read > 0) read / 2 else FRAME_SAMPLES
          for (i in 0 until count) {
            samples[i] =
              if (read > 0) ((raw[i * 2].toInt() and 0xff) or (raw[i * 2 + 1].toInt() shl 8)).toShort()
              else 0
          }
          append(samples, count, scratch)
          next += 20
          val wait = next - SystemClock.elapsedRealtime()
          if (wait > 0) Thread.sleep(wait)
        }
      }
    } catch (_: Throwable) {}
  }

  companion object {
    /** Test hooks run on the emulator only, never on a phone. */
    fun debugInputAllowed(): Boolean =
      Build.HARDWARE == "ranchu" || Build.HARDWARE == "goldfish" || Build.FINGERPRINT.contains("generic")

    fun debugInput(context: Context): File? {
      if (!debugInputAllowed()) return null
      return context.getExternalFilesDir(null)?.let { File(it, "debug-dictation-input.wav") }?.takeIf { it.isFile }
    }
  }
}

/** What was heard, trimmed of the silence around the speech, or null when no one spoke. */
object Speech {
  /**
   * Finds the speech in [pcm]: frames well above the room's own noise. Returns the PCM from
   * 300 ms before the first to 400 ms after the last such frame, or null when there's less than
   * about a fifth of a second of it (a tap with nothing said, which some models fill with a
   * made-up sentence).
   */
  fun trim(pcm: ByteArray): ByteArray? {
    val frameBytes = FRAME_SAMPLES * 2
    val frames = pcm.size / frameBytes
    if (frames < 10) return null
    val levels = DoubleArray(frames)
    for (f in 0 until frames) {
      var sum = 0.0
      val base = f * frameBytes
      for (i in 0 until FRAME_SAMPLES) {
        val s = ((pcm[base + i * 2].toInt() and 0xff) or (pcm[base + i * 2 + 1].toInt() shl 8)).toShort().toInt()
        sum += (s * s).toDouble()
      }
      val rms = sqrt(sum / FRAME_SAMPLES) / 32768.0
      levels[f] = if (rms > 0) 20 * log10(rms) else -100.0
    }
    val floor = levels.sorted()[frames / 10]
    val threshold = max(floor + 12, -55.0)
    val speech = levels.indices.filter { levels[it] > threshold }
    if (speech.size < 10) return null
    val first = max(0, speech.first() - 15)
    val last = minOf(frames, speech.last() + 21)
    return pcm.copyOfRange(first * frameBytes, last * frameBytes)
  }

  fun wav(pcm: ByteArray): ByteArray {
    val out = ByteArrayOutputStream(44 + pcm.size)
    fun int(v: Int) = out.write(byteArrayOf(v.toByte(), (v shr 8).toByte(), (v shr 16).toByte(), (v shr 24).toByte()))
    fun short(v: Int) = out.write(byteArrayOf(v.toByte(), (v shr 8).toByte()))
    out.write("RIFF".toByteArray())
    int(36 + pcm.size)
    out.write("WAVEfmt ".toByteArray())
    int(16)
    short(1)
    short(1)
    int(SAMPLE_RATE)
    int(SAMPLE_RATE * 2)
    short(2)
    short(16)
    out.write("data".toByteArray())
    int(pcm.size)
    out.write(pcm)
    return out.toByteArray()
  }

  fun durationMs(pcm: ByteArray): Long = pcm.size / 2L * 1000 / SAMPLE_RATE
}
