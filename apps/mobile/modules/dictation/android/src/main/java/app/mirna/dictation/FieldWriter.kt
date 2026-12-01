package app.mirna.dictation

import android.accessibilityservice.AccessibilityService
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.os.PersistableBundle
import android.util.Log
import android.view.accessibility.AccessibilityNodeInfo

/** The field a dictation goes into, as it was when the person started speaking. */
class Field(
  val node: AccessibilityNodeInfo,
  val packageName: String,
  /** The field's text, or null when the app doesn't share it. */
  val text: String?,
  val selectionStart: Int,
  val selectionEnd: Int,
  /** How the text was read, for the log: text, empty, hint, checked, placeholder, unsure or unknown. */
  val reading: String,
) {
  val before: String?
    get() = text?.substring(0, selectionStart.coerceIn(0, text.length))

  val selection: String?
    get() =
      text?.takeIf { selectionEnd > selectionStart }?.substring(
        selectionStart.coerceIn(0, text.length),
        selectionEnd.coerceIn(0, text.length),
      )

  /**
   * Whether the whole field can be rewritten safely: a plain text box (EditText, or a Compose
   * field reported as one) shares all of its text. Web pages and custom editors may share only
   * part of it, so they take a paste at the caret instead.
   */
  val rewritable: Boolean
    get() = text != null && (node.className?.toString()?.endsWith("EditText") == true)
}

enum class Delivery {
  /** Typed into the field and read back. */
  Typed,
  /** Pasted at the caret (the words are also left on the clipboard). */
  Pasted,
  /** The field was gone or refused: the words are on the clipboard. */
  Copied,
  /** Nothing to type. */
  Nothing,
}

object FieldWriter {
  /** The editable field Android last reported focus or caret movement in. */
  @Volatile var lastFocused: AccessibilityNodeInfo? = null

  /** The focused text field, or null when there's none or it's a password. */
  fun capture(service: AccessibilityService): Field? {
    val node = focusedEditable(service) ?: return null
    return read(node)
  }

  fun focusedEditable(service: AccessibilityService): AccessibilityNodeInfo? {
    val node =
      try {
        service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
          ?: service.windows
            .filter { it.type == android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION }
            .sortedByDescending { it.isFocused }
            .firstNotNullOfOrNull { it.root?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) }
      } catch (_: Throwable) {
        null
      }
    if (node != null && node.isEditable && !node.isPassword) return node
    // The node from the last focus event, if it still has focus.
    val last = lastFocused ?: return null
    val alive = try { last.refresh() } catch (_: Throwable) { false }
    if (!alive || !last.isFocused || !last.isEditable || last.isPassword) return null
    return last
  }

  private fun read(node: AccessibilityNodeInfo): Field {
    val showingHint = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && node.isShowingHintText
    // An empty text box reports no text at all rather than "".
    val plainBox = node.className?.toString()?.endsWith("EditText") == true
    var text = if (showingHint) "" else node.text?.toString() ?: if (plainBox) "" else null
    var reading =
      when {
        showingHint -> "hint"
        text == null -> "unknown"
        text.isEmpty() -> "empty"
        else -> "text"
      }
    var start = node.textSelectionStart
    var end = node.textSelectionEnd
    // A caret at the very start (or none) is where an empty field's placeholder would be.
    if (!text.isNullOrEmpty() && !showingHint && start <= 0 && end <= 0) {
      if (node.hintText?.toString() == text) {
        text = ""
        reading = "hint"
      } else {
        text = confirmText(node, text, start, end, plainBox)
        reading =
          when (text) {
            null -> "unsure"
            "" -> "placeholder"
            else -> "checked"
          }
      }
    }
    if (Log.isLoggable("MirnaDictation", Log.DEBUG)) {
      // Never the text itself: only its shape.
      Log.d(
        "MirnaDictation",
        "field ${node.className} chars=${node.text?.length} hint=${node.hintText?.length} showingHint=$showingHint " +
          "selection=${node.textSelectionStart},${node.textSelectionEnd} " +
          "canSelect=${node.actionList.any { it.id == AccessibilityNodeInfo.ACTION_SET_SELECTION }} read=$reading",
      )
    }
    val length = text?.length ?: 0
    if (start < 0 || end < 0 || start > length || end > length) {
      start = length
      end = length
    }
    return Field(node, node.packageName?.toString() ?: "", text, minOf(start, end), maxOf(start, end), reading)
  }

  /**
   * Some apps (WhatsApp) report an empty field's placeholder ("Message") as its text without
   * saying it's a hint, and the words then went in after it. A plain text box offers moving the
   * caret only through text that's really there, so no caret moves on offer means it's empty
   * underneath. When the app didn't say where the caret is, moving it to the end of what was
   * reported (where the words would go anyway) tells the same. An unsure reading is null: the
   * words are then pasted at the caret, which never rewrites what's in the field.
   */
  private fun confirmText(node: AccessibilityNodeInfo, text: String, start: Int, end: Int, plainBox: Boolean): String? {
    if (node.actionList.none { it.id == AccessibilityNodeInfo.ACTION_SET_SELECTION }) return if (plainBox) "" else null
    if ((start < 0 || end < 0) && !select(node, text.length)) return null
    return text
  }

  private fun select(node: AccessibilityNodeInfo, at: Int): Boolean {
    val args = Bundle()
    args.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, at)
    args.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, at)
    return try {
      node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, args)
    } catch (_: Throwable) {
      false
    }
  }

  /**
   * Runs off the main thread: it may wait a moment for the app to show the words.
   *
   * Types [words] into [field], fitted at the caret with the Mac's spacing and casing rules. When
   * [replaceSelection] the words take the place of the selected text instead, and only if the
   * selection is still what it was.
   */
  fun write(service: AccessibilityService, field: Field?, words: String, replaceSelection: Boolean): Delivery {
    if (words.isEmpty()) return Delivery.Nothing
    val node = current(service, field) ?: return copy(service, words)
    val now = read(node)
    if (replaceSelection) {
      if (now.selection == null || now.selection != field?.selection) return copy(service, words)
      return setText(service, now, now.selectionStart, now.selectionEnd, words) ?: paste(service, node, words)
    }
    val collapsed = now.selectionStart == now.selectionEnd
    val fit = DictationCore.fitToCaret(words, now.before, canJoin = collapsed)
    // Without a join, or where the join can't go over the period, it's a sentence of its own.
    val plain = if (fit.join) DictationCore.fitToCaret(words, now.before, false).text else fit.text
    if (fit.join && now.before?.endsWith(".") == true && now.selectionStart > 0) {
      setText(service, now, now.selectionStart - 1, now.selectionEnd, fit.text)?.let {
        return it
      }
    }
    return setText(service, now, now.selectionStart, now.selectionEnd, plain) ?: paste(service, node, plain)
  }

  /** The node to write into: the captured field if it's still there and focused, else the field now focused in the same app. */
  private fun current(service: AccessibilityService, field: Field?): AccessibilityNodeInfo? {
    if (field != null) {
      val alive = try { field.node.refresh() } catch (_: Throwable) { false }
      if (alive && field.node.isFocused && field.node.isEditable) return field.node
    }
    val focused = focusedEditable(service) ?: return null
    if (field != null && focused.packageName?.toString() != field.packageName) return null
    return focused
  }

  private fun setText(service: AccessibilityService, field: Field, start: Int, end: Int, typed: String): Delivery? {
    if (!field.rewritable) return null
    val text = field.text ?: return null
    val updated = text.substring(0, start) + typed + text.substring(end)
    val args = Bundle()
    args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, updated)
    if (!field.node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) {
      Log.d("MirnaDictation", "set text refused")
      return null
    }
    val caret = start + typed.length
    val selection = Bundle()
    selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, caret)
    selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, caret)
    // Compose apps apply the change on their next frame, so the words may take a moment to show.
    var after: String? = null
    for (attempt in 0 until 12) {
      if (attempt > 0) Thread.sleep(50)
      field.node.refresh()
      after = field.node.text?.toString()
      // Some apps format what's typed (a phone number, an emoji); the words being there is enough.
      if (after == updated || after?.contains(typed.trim()) == true) {
        field.node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, selection)
        return Delivery.Typed
      }
    }
    Log.d("MirnaDictation", "set text not read back (${after?.length} chars)")
    return null
  }

  private fun paste(service: AccessibilityService, node: AccessibilityNodeInfo, typed: String): Delivery {
    if (!putOnClipboard(service, typed)) return Delivery.Copied
    return if (node.performAction(AccessibilityNodeInfo.ACTION_PASTE)) Delivery.Pasted else Delivery.Copied
  }

  private fun copy(service: AccessibilityService, words: String): Delivery {
    putOnClipboard(service, words.trim())
    return Delivery.Copied
  }

  /** Puts the words on the clipboard, marked sensitive so Android doesn't show them in its preview. */
  fun putOnClipboard(context: Context, words: String): Boolean =
    try {
      val clip = ClipData.newPlainText("Mirna dictation", words)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
      }
      context.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
      true
    } catch (_: Throwable) {
      false
    }
}
