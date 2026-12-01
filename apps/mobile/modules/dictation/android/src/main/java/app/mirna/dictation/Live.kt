package app.mirna.dictation

import android.os.SystemClock
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * Streams the recording to Deepgram while the person speaks, so the words are ready a moment
 * after they stop instead of after the whole recording has been uploaded. When anything goes
 * wrong, [finish] says so and the recording is uploaded as before, so nothing is lost.
 */
class LiveTranscription(private val endpoint: Endpoint, language: String, terms: List<String>) {
  private val url =
    endpoint.baseUrl.trimEnd('/').replaceFirst(Regex("^https://"), "wss://").replaceFirst(Regex("^http://"), "ws://") +
      "/listen?" + SpeechToText.deepgramQuery(endpoint, language, terms) + "&encoding=linear16&sample_rate=16000&channels=1"
  private val queue = LinkedBlockingQueue<ByteArray>()
  private val pending = ByteArrayOutputStream(PIECE_BYTES * 2)
  private val words = mutableListOf<String>()
  private val ended = CountDownLatch(1)
  private val startedAt = SystemClock.elapsedRealtime()
  @Volatile private var socket: WebSocket? = null
  @Volatile private var closing = false

  /** Why streaming stopped early, for the log; null while it's fine. */
  @Volatile var failure: ProviderFailure? = null
    private set

  /** How long the connection took to open, or -1 if it never did. */
  @Volatile var connectMs = -1L
    private set

  fun start() {
    Thread({ run() }, "mirna-dictation-live").start()
  }

  /** Called with each 20 ms of audio; sent in 100 ms pieces. */
  fun audio(pcm: ByteArray) {
    if (failure != null) return
    synchronized(pending) {
      pending.write(pcm, 0, pcm.size)
      if (pending.size() >= PIECE_BYTES) {
        queue.put(pending.toByteArray())
        pending.reset()
      }
    }
  }

  /**
   * Asks Deepgram for the rest of the words and waits up to [timeoutMs] for them. Null when
   * streaming failed or ran late: the caller then uploads the recording instead.
   */
  fun finish(timeoutMs: Long): String? {
    synchronized(pending) {
      if (pending.size() > 0) queue.put(pending.toByteArray())
      pending.reset()
    }
    queue.put(END)
    val done = ended.await(timeoutMs, TimeUnit.MILLISECONDS)
    if (!done) fail(ProviderFailure(FailureKind.Timeout))
    socket?.close()
    if (failure != null) return null
    return synchronized(words) { words.joinToString(" ") }
  }

  fun cancel() {
    fail(ProviderFailure(FailureKind.Cancelled))
    socket?.close()
  }

  private fun run() {
    val ws =
      try {
        WebSocket.connect(url, mapOf("Authorization" to "Token ${endpoint.apiKey}"), CONNECT_MS)
      } catch (error: ProviderFailure) {
        fail(error)
        return
      } catch (_: Throwable) {
        fail(ProviderFailure(FailureKind.Failed))
        return
      }
    socket = ws
    connectMs = SystemClock.elapsedRealtime() - startedAt
    if (failure != null) {
      ws.close()
      return
    }
    Thread({ read(ws) }, "mirna-dictation-live-read").start()
    try {
      while (failure == null) {
        val piece = queue.take()
        if (piece === END) {
          if (failure != null) return
          closing = true
          ws.sendText("""{"type":"CloseStream"}""")
          return
        }
        ws.sendBinary(piece)
      }
    } catch (_: Throwable) {
      fail(ProviderFailure(if (closing) FailureKind.Failed else FailureKind.Offline))
    }
  }

  /** Keeps the final words; Deepgram closes the connection once it has sent the last of them. */
  private fun read(ws: WebSocket) {
    try {
      while (true) {
        val message = ws.receive() ?: break
        val reply = JSONObject(message)
        if (reply.optString("type") == "Results" && reply.optBoolean("is_final")) {
          val text =
            reply
              .optJSONObject("channel")
              ?.optJSONArray("alternatives")
              ?.optJSONObject(0)
              ?.optString("transcript", "")
              ?.trim()
              .orEmpty()
          if (text.isNotEmpty()) synchronized(words) { words.add(text) }
        }
      }
      // Closed before Mirna asked for the end: Deepgram gave up on the stream.
      if (!closing) fail(ProviderFailure(FailureKind.Failed))
    } catch (_: Throwable) {
      fail(ProviderFailure(if (closing) FailureKind.Failed else FailureKind.Offline))
    } finally {
      ended.countDown()
    }
  }

  private fun fail(error: ProviderFailure) {
    if (failure == null) failure = error
    queue.clear()
    queue.put(END)
    ended.countDown()
  }

  companion object {
    private const val PIECE_BYTES = 3_200
    private const val CONNECT_MS = 8_000
    private val END = ByteArray(0)

    fun supports(endpoint: Endpoint) = endpoint.provider == "deepgram"
  }
}
