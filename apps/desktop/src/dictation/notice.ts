import { t } from "@lingui/core/macro";

import { commands as dictation } from "@anlg/plugin-dictation";

import { NO_SPEECH_MESSAGE } from "./engine";
import { useDictationStatus, type DictationNotice } from "./state";

// Long enough to read with eyes on the field; longer when there's something to do.
const NOTICE_MS = 6_000;
const NOTICE_WITH_ACTION_MS = 10_000;

let nextNotice = 1;
let clearTimer: ReturnType<typeof setTimeout> | undefined;

/** What the pill says when a dictation ends with `message`, or nothing for a press that heard nothing. */
export function noticeForError(
  message: string,
): Omit<DictationNotice, "id"> | null {
  if (message === NO_SPEECH_MESSAGE) return null;
  if (message.startsWith("Couldn't insert the text"))
    return {
      title: t`Couldn't type into this field`,
      body: t`Your words are kept in Settings › Dictation.`,
      copy: true,
    };
  if (message.startsWith("Couldn't confirm the text was inserted"))
    return {
      title: t`Check the field`,
      body: t`The words may not have landed. They're also in Settings › Dictation.`,
      copy: true,
    };
  if (message.startsWith("Focus an editable text field"))
    return {
      title: t`No text field to type into`,
      body: t`Click into a text field, then hold fn again. Password fields are skipped.`,
      copy: false,
    };
  if (message.startsWith("Enable microphone permission"))
    return {
      title: t`Mirna can't use the microphone`,
      body: t`Allow it in System Settings › Privacy & Security › Microphone.`,
      copy: false,
    };
  if (message.startsWith("Couldn't open the microphone"))
    return {
      title: t`The microphone didn't open`,
      body: t`Check it isn't muted, or pick another in Settings › Dictation.`,
      copy: false,
    };
  return { title: message, body: null, copy: false };
}

/**
 * When cleanup was on but the words went in as spoken, the pill says why, so plain text
 * doesn't look like a bug.
 */
export function noticeForRawWords(
  reason: string | null,
  polisher: string | null,
): Omit<DictationNotice, "id"> | null {
  if (!polisher) return null;
  if (reason === "timedOut")
    return {
      title: t`Typed as spoken`,
      body: t`${polisher} took too long to polish it.`,
      copy: false,
    };
  if (reason === "failed")
    return {
      title: t`Typed as spoken`,
      body: t`${polisher} didn't answer, so your words went in unpolished.`,
      copy: false,
    };
  return null;
}

export function showDictationNotice(notice: Omit<DictationNotice, "id">) {
  clearTimeout(clearTimer);
  const id = nextNotice++;
  useDictationStatus.setState({ notice: { ...notice, id } });
  clearTimer = setTimeout(
    () => dismissDictationNotice(id),
    notice.copy ? NOTICE_WITH_ACTION_MS : NOTICE_MS,
  );
}

export function dismissDictationNotice(id?: number) {
  const current = useDictationStatus.getState().notice;
  if (!current || (id !== undefined && current.id !== id)) return;
  clearTimeout(clearTimer);
  useDictationStatus.setState({ notice: null });
}

/** Copies the last dictation's words, on this Mac only, then says so. */
export async function copyLastDictation() {
  const text = useDictationStatus.getState().lastTranscript;
  if (!text) return dismissDictationNotice();
  try {
    const result = await dictation.copyDictationText(text);
    if (result.status === "error") throw new Error(result.error);
    showDictationNotice({
      title: t`Copied`,
      body: t`On this Mac only. Press ⌘V to paste.`,
      copy: false,
    });
  } catch {
    showDictationNotice({
      title: t`Couldn't copy the text`,
      body: t`It's still in Settings › Dictation.`,
      copy: false,
    });
  }
}
