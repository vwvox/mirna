package app.mirna.dictation

import android.util.Base64
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URI
import java.security.MessageDigest
import java.security.SecureRandom
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * A small WebSocket client (RFC 6455): enough to stream audio to a provider and read its JSON
 * replies. Only wss://, with the system's certificate and host name checks, except plain ws:// to
 * the emulator's own host in tests (the app's network policy forbids plain HTTP, and a raw socket
 * is the only way to reach the test stand-in).
 */
class WebSocket private constructor(private val socket: Socket) {
  private val input = BufferedInputStream(socket.getInputStream())
  private val output = socket.getOutputStream()
  private val writeLock = Any()
  private val random = SecureRandom()

  fun sendText(text: String) = send(0x1, text.toByteArray())

  fun sendBinary(bytes: ByteArray) = send(0x2, bytes)

  /** The next text message, or null once the server has closed the connection. */
  fun receive(): String? {
    val message = ByteArrayOutputStream()
    var text = false
    while (true) {
      val first = input.read()
      if (first < 0) return null
      val second = byte()
      val fin = first and 0x80 != 0
      val opcode = first and 0x0f
      var length = (second and 0x7f).toLong()
      if (length == 126L) {
        length = ((byte() shl 8) or byte()).toLong()
      } else if (length == 127L) {
        length = 0
        repeat(8) { length = (length shl 8) or byte().toLong() }
      }
      if (length > MAX_MESSAGE) throw ProviderFailure(FailureKind.Failed)
      val mask = if (second and 0x80 != 0) ByteArray(4) { byte().toByte() } else null
      val payload = ByteArray(length.toInt())
      var read = 0
      while (read < payload.size) {
        val n = input.read(payload, read, payload.size - read)
        if (n < 0) throw EOFException()
        read += n
      }
      if (mask != null) for (i in payload.indices) payload[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()
      when (opcode) {
        0x8 -> {
          try {
            send(0x8, payload.copyOf(minOf(2, payload.size)))
          } catch (_: Throwable) {}
          return null
        }
        0x9 -> send(0xA, payload)
        0xA -> {}
        0x0, 0x1, 0x2 -> {
          if (opcode != 0x0) {
            message.reset()
            text = opcode == 0x1
          }
          message.write(payload)
          if (message.size() > MAX_MESSAGE) throw ProviderFailure(FailureKind.Failed)
          if (fin) {
            if (text) return message.toString("UTF-8")
            message.reset()
          }
        }
        else -> throw ProviderFailure(FailureKind.Failed)
      }
    }
  }

  /** Says goodbye and closes the connection; safe to call more than once, from any thread. */
  fun close() {
    try {
      send(0x8, byteArrayOf(0x03, 0xE8.toByte()))
    } catch (_: Throwable) {}
    try {
      socket.close()
    } catch (_: Throwable) {}
  }

  private fun byte(): Int {
    val b = input.read()
    if (b < 0) throw EOFException()
    return b
  }

  /** Client frames are always masked, as the protocol requires. */
  private fun send(opcode: Int, payload: ByteArray) {
    val mask = ByteArray(4).also(random::nextBytes)
    val head = ByteArrayOutputStream(14)
    head.write(0x80 or opcode)
    val n = payload.size
    when {
      n < 126 -> head.write(0x80 or n)
      n < 65536 -> {
        head.write(0x80 or 126)
        head.write(n shr 8)
        head.write(n and 0xff)
      }
      else -> {
        head.write(0x80 or 127)
        for (i in 7 downTo 0) head.write(((n.toLong() shr (8 * i)) and 0xff).toInt())
      }
    }
    head.write(mask, 0, 4)
    val masked = ByteArray(n) { (payload[it].toInt() xor mask[it and 3].toInt()).toByte() }
    synchronized(writeLock) {
      output.write(head.toByteArray())
      output.write(masked)
      output.flush()
    }
  }

  private fun handshake(host: String, port: Int, secure: Boolean, target: String, headers: Map<String, String>) {
    val key = Base64.encodeToString(ByteArray(16).also(random::nextBytes), Base64.NO_WRAP)
    val hostHeader = if (port == (if (secure) 443 else 80)) host else "$host:$port"
    val request =
      StringBuilder("GET $target HTTP/1.1\r\nHost: $hostHeader\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n")
        .append("Sec-WebSocket-Key: $key\r\nSec-WebSocket-Version: 13\r\n")
    headers.forEach { (name, value) -> request.append("$name: $value\r\n") }
    request.append("\r\n")
    output.write(request.toString().toByteArray())
    output.flush()
    val head = readHead().split("\r\n")
    val status = head.first().split(' ').getOrNull(1)?.toIntOrNull() ?: 0
    if (status != 101) {
      throw ProviderFailure(
        when (status) {
          401,
          403 -> FailureKind.Key
          429 -> FailureKind.Busy
          else -> FailureKind.Failed
        },
        status,
      )
    }
    val accept = head.firstOrNull { it.startsWith("sec-websocket-accept:", ignoreCase = true) }?.substringAfter(':')?.trim()
    val expected = Base64.encodeToString(MessageDigest.getInstance("SHA-1").digest((key + GUID).toByteArray()), Base64.NO_WRAP)
    if (accept != expected) throw ProviderFailure(FailureKind.Failed, status)
  }

  private fun readHead(): String {
    val out = ByteArrayOutputStream()
    var matched = 0
    while (matched < 4) {
      val b = byte()
      out.write(b)
      matched =
        when {
          b == END[matched].toInt() -> matched + 1
          b == '\r'.code -> 1
          else -> 0
        }
      if (out.size() > 16 * 1024) throw ProviderFailure(FailureKind.Failed)
    }
    return out.toString("ISO-8859-1")
  }

  companion object {
    private const val GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    private const val MAX_MESSAGE = 1 shl 20
    private val END = byteArrayOf('\r'.code.toByte(), '\n'.code.toByte(), '\r'.code.toByte(), '\n'.code.toByte())

    /** Opens the connection; reads then wait as long as it takes (closing it ends them). */
    fun connect(url: String, headers: Map<String, String>, timeoutMs: Int): WebSocket {
      val uri =
        try {
          URI(url)
        } catch (_: Throwable) {
          throw ProviderFailure(FailureKind.Failed)
        }
      val host = uri.host ?: throw ProviderFailure(FailureKind.Failed)
      val secure =
        when {
          uri.scheme == "wss" -> true
          uri.scheme == "ws" && host == "10.0.2.2" && Recorder.debugInputAllowed() -> false
          else -> throw ProviderFailure(FailureKind.Failed)
        }
      val port = if (uri.port > 0) uri.port else if (secure) 443 else 80
      var socket: Socket? = null
      try {
        socket = open(host, port, secure, timeoutMs)
        socket.soTimeout = timeoutMs
        val ws = WebSocket(socket)
        ws.handshake(host, port, secure, uri.rawPath + (uri.rawQuery?.let { "?$it" } ?: ""), headers)
        socket.soTimeout = 0
        return ws
      } catch (failure: ProviderFailure) {
        socket?.close()
        throw failure
      } catch (_: SocketTimeoutException) {
        socket?.close()
        throw ProviderFailure(FailureKind.Timeout)
      } catch (_: IOException) {
        socket?.close()
        throw ProviderFailure(FailureKind.Offline)
      }
    }

    private fun open(host: String, port: Int, secure: Boolean, timeoutMs: Int): Socket {
      val raw = Socket()
      raw.tcpNoDelay = true
      raw.connect(InetSocketAddress(host, port), timeoutMs)
      if (!secure) return raw
      val ssl = (SSLSocketFactory.getDefault() as SSLSocketFactory).createSocket(raw, host, port, true) as SSLSocket
      ssl.sslParameters = ssl.sslParameters.apply { serverNames = listOf(SNIHostName(host)) }
      ssl.soTimeout = timeoutMs
      ssl.startHandshake()
      // SSLSocket checks the certificate chain but not that it belongs to this host.
      if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(host, ssl.session)) {
        ssl.close()
        throw ProviderFailure(FailureKind.Failed)
      }
      return ssl
    }
  }
}
