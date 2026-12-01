package app.mirna.dictation

import org.json.JSONArray
import org.json.JSONObject

/** Speech-to-text providers dictation can call from the phone, with the person's own key. */
object SpeechToText {
  val SUPPORTED = setOf("groq", "openai", "deepgram", "elevenlabs", "mistral", "together", "custom")

  /**
   * The words in [wav], in [language] (dictation never guesses the language, like on the Mac),
   * spelling [terms] as given where the provider takes hints.
   */
  fun transcribe(endpoint: Endpoint, wav: ByteArray, language: String, terms: List<String>, cancel: Cancel): String {
    val lang = language.substringBefore('-').lowercase()
    val timeout = 45_000
    return when (endpoint.provider) {
      "deepgram" -> {
        val reply =
          Http.post(
            "${endpoint.baseUrl}/listen?${deepgramQuery(endpoint, language, terms)}",
            mapOf("Authorization" to "Token ${endpoint.apiKey}"),
            "audio/wav",
            wav,
            timeout,
            cancel,
          )
        reply
          .optJSONObject("results")
          ?.optJSONArray("channels")
          ?.optJSONObject(0)
          ?.optJSONArray("alternatives")
          ?.optJSONObject(0)
          ?.optString("transcript", "")
          ?: throw ProviderFailure(FailureKind.Failed)
      }
      "elevenlabs" -> {
        val form =
          Multipart()
            .field("model_id", endpoint.model.ifEmpty { "scribe_v2" })
            .field("language_code", lang)
            .field("tag_audio_events", "false")
            .file("file", "dictation.wav", "audio/wav", wav)
        val reply =
          Http.post(
            "${endpoint.baseUrl}/v1/speech-to-text",
            mapOf("xi-api-key" to endpoint.apiKey),
            form.contentType,
            form.bytes(),
            timeout,
            cancel,
          )
        reply.optString("text", "")
      }
      else -> {
        // OpenAI's /audio/transcriptions, which Groq, Mistral, Together and most others copy.
        val form =
          Multipart()
            .field("model", endpoint.model)
            .field("language", lang)
            .field("response_format", "json")
            .field("temperature", "0")
        if (terms.isNotEmpty() && endpoint.provider != "mistral") {
          form.field("prompt", terms.joinToString(", ").take(600))
        }
        form.file("file", "dictation.wav", "audio/wav", wav)
        val reply =
          Http.post(
            "${endpoint.baseUrl}/audio/transcriptions",
            mapOf("Authorization" to "Bearer ${endpoint.apiKey}"),
            form.contentType,
            form.bytes(),
            timeout,
            cancel,
          )
        reply.optString("text", "")
      }
    }.trim()
  }

  /** Deepgram's options, the same for an upload and a live stream. */
  fun deepgramQuery(endpoint: Endpoint, language: String, terms: List<String>): String {
    val lang = language.substringBefore('-').lowercase()
    val query = StringBuilder("model=${enc(endpoint.model)}&smart_format=true&punctuate=true&language=${enc(lang)}")
    val keyParam = if (endpoint.model.startsWith("nova-3")) "keyterm" else "keywords"
    terms.take(50).forEach { query.append("&$keyParam=${enc(it)}") }
    return query.toString()
  }

  private fun enc(value: String) = java.net.URLEncoder.encode(value, "UTF-8")
}

/** Text models that tidy a dictation, with the person's own key. */
object TextModel {
  /**
   * The reply to one cleanup or edit call. Cleanup is a short rewrite the person waits for, so a
   * model that thinks first is asked not to where the provider allows it (DeepSeek, as on the Mac).
   */
  fun ask(endpoint: Endpoint, system: String, prompt: String, timeoutMs: Int, cancel: Cancel): String {
    return when (endpoint.provider) {
      "anthropic" -> {
        val body =
          JSONObject()
            .put("model", endpoint.model)
            .put("max_tokens", 4096)
            .put("system", system)
            .put("messages", JSONArray().put(JSONObject().put("role", "user").put("content", prompt)))
        val reply =
          Http.postJson(
            "${endpoint.baseUrl}/messages",
            mapOf("x-api-key" to endpoint.apiKey, "anthropic-version" to "2023-06-01"),
            body,
            timeoutMs,
            cancel,
          )
        val content = reply.optJSONArray("content") ?: throw ProviderFailure(FailureKind.Failed)
        (0 until content.length())
          .mapNotNull { content.optJSONObject(it) }
          .filter { it.optString("type") == "text" }
          .joinToString("") { it.optString("text") }
      }
      "google_generative_ai" -> {
        val model = endpoint.model.removePrefix("models/")
        val body =
          JSONObject()
            .put("systemInstruction", JSONObject().put("parts", JSONArray().put(JSONObject().put("text", system))))
            .put(
              "contents",
              JSONArray().put(
                JSONObject().put("role", "user").put("parts", JSONArray().put(JSONObject().put("text", prompt)))
              ),
            )
        val reply =
          Http.postJson(
            "${endpoint.baseUrl}/models/${java.net.URLEncoder.encode(model, "UTF-8")}:generateContent",
            mapOf("x-goog-api-key" to endpoint.apiKey),
            body,
            timeoutMs,
            cancel,
          )
        val parts =
          reply
            .optJSONArray("candidates")
            ?.optJSONObject(0)
            ?.optJSONObject("content")
            ?.optJSONArray("parts") ?: throw ProviderFailure(FailureKind.Failed)
        (0 until parts.length())
          .mapNotNull { parts.optJSONObject(it) }
          .filter { !it.optBoolean("thought", false) }
          .joinToString("") { it.optString("text") }
      }
      else -> {
        val body =
          JSONObject()
            .put("model", endpoint.model.ifEmpty { "default" })
            .put("stream", false)
            .put(
              "messages",
              JSONArray()
                .put(JSONObject().put("role", "system").put("content", system))
                .put(JSONObject().put("role", "user").put("content", prompt)),
            )
        if (endpoint.provider == "deepseek") body.put("thinking", JSONObject().put("type", "disabled"))
        val reply =
          Http.postJson(
            "${endpoint.baseUrl}/chat/completions",
            mapOf("Authorization" to "Bearer ${endpoint.apiKey}"),
            body,
            timeoutMs,
            cancel,
          )
        reply
          .optJSONArray("choices")
          ?.optJSONObject(0)
          ?.optJSONObject("message")
          ?.optString("content", "") ?: throw ProviderFailure(FailureKind.Failed)
      }
    }
  }
}
