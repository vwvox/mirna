import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@anlg/plugin-dictation", () => ({
  commands: {
    copyDictationText: vi.fn(async () => ({ status: "ok", data: null })),
  },
}));

import { commands } from "@anlg/plugin-dictation";

import { NO_SPEECH_MESSAGE } from "./engine";
import {
  copyLastDictation,
  dismissDictationNotice,
  noticeForError,
  noticeForRawWords,
  showDictationNotice,
} from "./notice";
import { getDictationPanelState } from "./panel";
import { useDictationStatus } from "./state";

describe("dictation notices", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useDictationStatus.setState(useDictationStatus.getInitialState());
  });
  afterEach(() => vi.useRealTimers());

  it("says nothing for a press that heard nothing", () => {
    expect(noticeForError(NO_SPEECH_MESSAGE)).toBeNull();
  });

  it("offers the words for copying when they couldn't be typed", () => {
    expect(
      noticeForError(
        "Couldn't insert the text. It's saved in Settings > Dictation.",
      ),
    ).toMatchObject({ title: "Couldn't type into this field", copy: true });
  });

  it("says plainly when there was no field to type into", () => {
    expect(
      noticeForError(
        "Focus an editable text field and enable Mirna in System Settings > Privacy & Security > Accessibility. Password fields are excluded.",
      ),
    ).toMatchObject({ title: "No text field to type into", copy: false });
  });

  it("says why the words went in unpolished, naming who was polishing", () => {
    expect(noticeForRawWords("timedOut", "DeepSeek")?.body).toMatch(
      /DeepSeek took too long/u,
    );
    expect(noticeForRawWords("cleanupOff", "DeepSeek")).toBeNull();
    expect(noticeForRawWords("timedOut", null)).toBeNull();
  });

  it("shows a notice in the pill once the dictation has ended, then lets it go", () => {
    showDictationNotice({ title: "Typed as spoken", body: null, copy: false });
    const state = getDictationPanelState();
    expect(state?.dictation?.notice).toEqual({
      title: "Typed as spoken",
      copy: false,
    });
    expect(state?.sessionId).toMatch(/^notice:/u);

    vi.advanceTimersByTime(6_000);
    expect(useDictationStatus.getState().notice).toBeNull();
    expect(getDictationPanelState()).toBeNull();
  });

  it("never covers a dictation that is listening", () => {
    showDictationNotice({ title: "Earlier problem", body: null, copy: false });
    useDictationStatus.setState({ phase: "recording", owner: "op" });
    expect(getDictationPanelState()?.dictation?.notice).toBeUndefined();
  });

  it("copies the last words on request and says where they are", async () => {
    useDictationStatus.setState({ lastTranscript: "Remind me on Monday." });
    showDictationNotice({ title: "Couldn't type", body: null, copy: true });
    await copyLastDictation();
    expect(commands.copyDictationText).toHaveBeenCalledWith(
      "Remind me on Monday.",
    );
    expect(useDictationStatus.getState().notice?.title).toBe("Copied");
    dismissDictationNotice();
    expect(useDictationStatus.getState().notice).toBeNull();
  });
});
