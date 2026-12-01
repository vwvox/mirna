package app.mirna.dictation

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONArray
import org.json.JSONObject

/** One provider connection: where to send, which model, and the person's own key. */
data class Endpoint(
  val provider: String,
  val baseUrl: String,
  val model: String,
  val apiKey: String,
) {
  /** The provider's name for notices, never its key. */
  val label: String
    get() = PROVIDER_NAMES[provider] ?: provider.replaceFirstChar { it.uppercase() }
}

/**
 * What the person chose in Settings › Dictation, sent from the app with [DictationStore.save].
 * The service reads it at the start of every dictation, so a change applies to the next one.
 */
data class DictationConfig(
  val bubble: Boolean,
  /** The one language dictation listens for (the Mac's rule: never detected). */
  val language: String,
  val terms: List<String>,
  /** Phrases said and what to type for them, from Settings › Dictionary (`{from, to}` each). */
  val replacements: List<Pair<String, String>>,
  val cleanup: Boolean,
  val voiceEdit: Boolean,
  val styles: Map<String, String>,
  val instructions: String,
  val haptics: Boolean,
  val keepRecent: Boolean,
  /** Opens Settings › Dictation in the app, for notices that need the person there. */
  val settingsUrl: String,
  /** Opens the person's dictation history in the app (a double-tap on the bubble). */
  val historyUrl: String,
  val speech: Endpoint?,
  val polish: Endpoint?,
) {
  companion object {
    val EMPTY =
      DictationConfig(
        bubble = true,
        language = "en",
        terms = emptyList(),
        replacements = emptyList(),
        cleanup = false,
        voiceEdit = false,
        styles = emptyMap(),
        instructions = "",
        haptics = true,
        keepRecent = true,
        settingsUrl = "",
        historyUrl = "",
        speech = null,
        polish = null,
      )
  }
}

internal val PROVIDER_NAMES =
  mapOf(
    "openai" to "OpenAI",
    "groq" to "Groq",
    "deepgram" to "Deepgram",
    "elevenlabs" to "ElevenLabs",
    "mistral" to "Mistral",
    "together" to "Together AI",
    "custom" to "your provider",
    "deepseek" to "DeepSeek",
    "anthropic" to "Anthropic",
    "google_generative_ai" to "Gemini",
    "openrouter" to "OpenRouter",
    "cerebras" to "Cerebras",
    "xai" to "xAI",
    "fireworks" to "Fireworks AI",
    "moonshot" to "Moonshot AI",
    "zai" to "Z.AI",
    "siliconflow" to "SiliconFlow",
    "alibaba_cloud" to "Alibaba Cloud",
    "venice" to "Venice",
  )

/**
 * Keeps the dictation settings on this phone. API keys are encrypted with a key that never
 * leaves Android's keystore; everything else is plain app-private preferences.
 */
object DictationStore {
  private const val PREFS = "mirna_dictation"
  private const val CONFIG = "config"
  private const val KEY_ALIAS = "mirna.dictation.secrets"

  @Volatile private var cached: DictationConfig? = null
  private val listeners = mutableSetOf<() -> Unit>()

  fun addListener(listener: () -> Unit) = synchronized(listeners) { listeners.add(listener) }

  fun removeListener(listener: () -> Unit) = synchronized(listeners) { listeners.remove(listener) }

  /** Saves the app's JSON (see `modules/dictation/index.ts`); keys go into the encrypted slots. */
  fun save(context: Context, json: String) {
    val input = JSONObject(json)
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val stored = JSONObject(input.toString())
    for (slot in listOf("speech", "polish")) {
      val endpoint = stored.optJSONObject(slot) ?: continue
      val key = endpoint.optString("apiKey", "")
      endpoint.remove("apiKey")
      prefs.edit().putString("secret.$slot", if (key.isEmpty()) null else encrypt(key)).apply()
    }
    if (stored.optJSONObject("speech") == null) prefs.edit().remove("secret.speech").apply()
    if (stored.optJSONObject("polish") == null) prefs.edit().remove("secret.polish").apply()
    prefs.edit().putString(CONFIG, stored.toString()).apply()
    cached = null
    synchronized(listeners) { listeners.toList() }.forEach { it() }
  }

  fun load(context: Context): DictationConfig {
    debugConfig(context)?.let {
      return it
    }
    cached?.let {
      return it
    }
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val raw = prefs.getString(CONFIG, null) ?: return DictationConfig.EMPTY
    val config =
      try {
        parse(JSONObject(raw)) { slot -> prefs.getString("secret.$slot", null)?.let(::decrypt) }
      } catch (_: Throwable) {
        DictationConfig.EMPTY
      }
    cached = config
    return config
  }

  /**
   * On the emulator only: `debug-dictation-config.json` in the app's external files folder
   * replaces the saved settings (keys inline), so tests can point dictation at a local stand-in
   * for the providers without real keys. Real phones never read it.
   */
  private fun debugConfig(context: Context): DictationConfig? {
    if (!Recorder.debugInputAllowed()) return null
    val file = context.getExternalFilesDir(null)?.let { java.io.File(it, "debug-dictation-config.json") } ?: return null
    if (!file.isFile) return null
    return try {
      val json = JSONObject(file.readText())
      parse(json) { slot -> json.optJSONObject(slot)?.optString("apiKey", "")?.ifEmpty { null } }
    } catch (_: Throwable) {
      null
    }
  }

  private fun parse(json: JSONObject, secret: (String) -> String?): DictationConfig {
    fun endpoint(slot: String): Endpoint? {
      val value = json.optJSONObject(slot) ?: return null
      val key = secret(slot) ?: return null
      val provider = value.optString("provider", "")
      if (provider.isEmpty()) return null
      return Endpoint(
        provider = provider,
        baseUrl = value.optString("baseUrl", "").trimEnd('/'),
        model = value.optString("model", ""),
        apiKey = key,
      )
    }
    val styles = mutableMapOf<String, String>()
    json.optJSONObject("styles")?.let { s -> s.keys().forEach { styles[it] = s.optString(it) } }
    return DictationConfig(
      bubble = json.optBoolean("bubble", true),
      language = json.optString("language", "en").ifEmpty { "en" },
      terms = json.optJSONArray("terms").strings(),
      replacements = json.optJSONArray("replacements").replacements(),
      cleanup = json.optBoolean("cleanup", false),
      voiceEdit = json.optBoolean("voiceEdit", false),
      styles = styles,
      instructions = json.optString("instructions", ""),
      haptics = json.optBoolean("haptics", true),
      keepRecent = json.optBoolean("keepRecent", true),
      settingsUrl = json.optString("settingsUrl", ""),
      historyUrl = json.optString("historyUrl", ""),
      speech = endpoint("speech"),
      polish = endpoint("polish"),
    )
  }

  private fun secretKey(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let {
      return it
    }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
      KeyGenParameterSpec.Builder(
          KEY_ALIAS,
          KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
    )
    return generator.generateKey()
  }

  private fun encrypt(plain: String): String {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, secretKey())
    val sealed = cipher.iv + cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
    return Base64.encodeToString(sealed, Base64.NO_WRAP)
  }

  private fun decrypt(sealed: String): String? =
    try {
      val bytes = Base64.decode(sealed, Base64.NO_WRAP)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(128, bytes, 0, 12))
      String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8)
    } catch (_: Throwable) {
      null
    }
}

internal fun JSONArray?.replacements(): List<Pair<String, String>> {
  this ?: return emptyList()
  return (0 until length()).mapNotNull { index ->
    val entry = optJSONObject(index) ?: return@mapNotNull null
    val from = entry.optString("from", "")
    val to = entry.optString("to", "")
    if (from.isBlank() || to.isEmpty()) null else from to to
  }
}

internal fun JSONArray?.strings(): List<String> {
  if (this == null) return emptyList()
  return (0 until length()).mapNotNull { optString(it, null)?.takeIf(String::isNotBlank) }
}
