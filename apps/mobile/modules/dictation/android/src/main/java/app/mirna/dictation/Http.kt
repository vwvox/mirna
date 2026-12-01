package app.mirna.dictation

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.util.UUID
import org.json.JSONObject

/** Why a provider call didn't give text. Never carries what the provider said back. */
enum class FailureKind {
  /** No connection, or it dropped. */
  Offline,
  /** The key was refused (401/403). */
  Key,
  /** The provider is busy or out of quota (429). */
  Busy,
  /** Took too long. */
  Timeout,
  /** Any other refusal or an answer Mirna couldn't read. */
  Failed,
  Cancelled,
}

class ProviderFailure(val kind: FailureKind, val status: Int = 0) : Exception("provider call failed: $kind $status")

/** Lets the person's cancel stop a request in flight. */
class Cancel {
  @Volatile var cancelled = false
    private set
  @Volatile private var connection: HttpURLConnection? = null

  fun attach(c: HttpURLConnection) {
    connection = c
    if (cancelled) c.disconnect()
  }

  fun cancel() {
    cancelled = true
    try {
      connection?.disconnect()
    } catch (_: Throwable) {}
  }
}

class Multipart {
  private val boundary = "mirna-" + UUID.randomUUID().toString()
  private val body = ByteArrayOutputStream()

  val contentType: String
    get() = "multipart/form-data; boundary=$boundary"

  fun field(name: String, value: String): Multipart {
    body.write("--$boundary\r\nContent-Disposition: form-data; name=\"$name\"\r\n\r\n$value\r\n".toByteArray())
    return this
  }

  fun file(name: String, filename: String, type: String, bytes: ByteArray): Multipart {
    body.write(
      "--$boundary\r\nContent-Disposition: form-data; name=\"$name\"; filename=\"$filename\"\r\nContent-Type: $type\r\n\r\n"
        .toByteArray()
    )
    body.write(bytes)
    body.write("\r\n".toByteArray())
    return this
  }

  fun bytes(): ByteArray {
    val out = ByteArrayOutputStream(body.size() + 64)
    body.writeTo(out)
    out.write("--$boundary--\r\n".toByteArray())
    return out.toByteArray()
  }
}

object Http {
  /** Posts [body] and returns the JSON reply. Only HTTPS, except the emulator's own host in tests. */
  fun post(
    url: String,
    headers: Map<String, String>,
    contentType: String,
    body: ByteArray,
    timeoutMs: Int,
    cancel: Cancel,
  ): JSONObject {
    if (cancel.cancelled) throw ProviderFailure(FailureKind.Cancelled)
    val target = URL(url)
    if (target.protocol != "https") {
      if (target.host == "10.0.2.2" && Recorder.debugInputAllowed()) {
        return emulatorHost(target, headers, contentType, body, timeoutMs)
      }
      throw ProviderFailure(FailureKind.Failed)
    }
    val connection =
      try {
        target.openConnection() as HttpURLConnection
      } catch (_: IOException) {
        throw ProviderFailure(FailureKind.Offline)
      }
    cancel.attach(connection)
    try {
      connection.requestMethod = "POST"
      connection.instanceFollowRedirects = false
      connection.connectTimeout = minOf(timeoutMs, 10_000)
      connection.readTimeout = timeoutMs
      connection.doOutput = true
      connection.setFixedLengthStreamingMode(body.size)
      connection.setRequestProperty("Content-Type", contentType)
      connection.setRequestProperty("Accept", "application/json")
      headers.forEach { (k, v) -> connection.setRequestProperty(k, v) }
      connection.outputStream.use { it.write(body) }
      val status = connection.responseCode
      val stream = if (status in 200..299) connection.inputStream else connection.errorStream
      val text = stream?.use { readBounded(it) } ?: ""
      if (status !in 200..299) {
        throw ProviderFailure(
          when (status) {
            401,
            403 -> FailureKind.Key
            429 -> FailureKind.Busy
            408,
            504 -> FailureKind.Timeout
            else -> FailureKind.Failed
          },
          status,
        )
      }
      return try {
        JSONObject(text)
      } catch (_: Throwable) {
        throw ProviderFailure(FailureKind.Failed, status)
      }
    } catch (failure: ProviderFailure) {
      throw failure
    } catch (_: SocketTimeoutException) {
      throw ProviderFailure(if (cancel.cancelled) FailureKind.Cancelled else FailureKind.Timeout)
    } catch (_: IOException) {
      throw ProviderFailure(if (cancel.cancelled) FailureKind.Cancelled else FailureKind.Offline)
    } finally {
      connection.disconnect()
    }
  }

  /**
   * Tests on the emulator only: plain HTTP to the Mac running the test stand-in for providers
   * (10.0.2.2). Android's network policy rightly forbids plain HTTP for the app, so this talks
   * over a socket. Real phones never get here.
   */
  private fun emulatorHost(
    target: URL,
    headers: Map<String, String>,
    contentType: String,
    body: ByteArray,
    timeoutMs: Int,
  ): JSONObject {
    try {
      java.net.Socket().use { socket ->
        socket.connect(java.net.InetSocketAddress(target.host, target.port), 5_000)
        socket.soTimeout = timeoutMs
        val head = StringBuilder("POST ${target.file} HTTP/1.1\r\nHost: ${target.host}:${target.port}\r\n")
        head.append("Content-Type: $contentType\r\nContent-Length: ${body.size}\r\nConnection: close\r\n")
        headers.forEach { (k, v) -> head.append("$k: $v\r\n") }
        head.append("\r\n")
        socket.getOutputStream().apply {
          write(head.toString().toByteArray())
          write(body)
          flush()
        }
        val response = readBounded(socket.getInputStream())
        val status = response.substringAfter(' ').take(3).toIntOrNull() ?: 0
        val text = response.substringAfter("\r\n\r\n")
        if (status !in 200..299) {
          throw ProviderFailure(if (status == 401 || status == 403) FailureKind.Key else FailureKind.Failed, status)
        }
        return JSONObject(text)
      }
    } catch (failure: ProviderFailure) {
      throw failure
    } catch (_: SocketTimeoutException) {
      throw ProviderFailure(FailureKind.Timeout)
    } catch (_: Throwable) {
      throw ProviderFailure(FailureKind.Offline)
    }
  }

  /**
   * Opens a connection to [url]'s host in the background while the person is still speaking, so
   * the request that follows reuses it instead of setting one up (DNS, TCP and TLS) after they stop.
   * Sends no key and nothing they said.
   */
  fun warm(url: String) {
    val target =
      try {
        URL(url)
      } catch (_: Throwable) {
        return
      }
    if (target.protocol != "https") return
    Thread({
      try {
        val connection = target.openConnection() as HttpURLConnection
        connection.requestMethod = "HEAD"
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 5_000
        connection.readTimeout = 5_000
        connection.responseCode
        // Closing the stream (not disconnecting) hands the connection back to the pool for reuse.
        (if (connection.responseCode < 400) connection.inputStream else connection.errorStream)?.close()
      } catch (_: Throwable) {}
    }, "mirna-dictation-warm").start()
  }

  fun postJson(url: String, headers: Map<String, String>, json: JSONObject, timeoutMs: Int, cancel: Cancel) =
    post(url, headers, "application/json", json.toString().toByteArray(), timeoutMs, cancel)

  private fun readBounded(input: java.io.InputStream): String {
    val out = ByteArrayOutputStream()
    val buffer = ByteArray(8192)
    while (true) {
      val n = input.read(buffer)
      if (n < 0) break
      out.write(buffer, 0, n)
      if (out.size() > 4 * 1024 * 1024) throw ProviderFailure(FailureKind.Failed)
    }
    return out.toString("UTF-8")
  }
}
