import { convertFileSrc } from "@tauri-apps/api/core";
import { create } from "zustand";

import { commands as fsSyncCommands } from "@anlg/plugin-fs-sync";

import type { ClipRange } from "./clips";
import { clipBytes, type Mp3Frames, mp3Frames } from "./mp3-frames";

import { routeCentered, shouldResumeBeforePlay } from "~/audio-player/playback";
import { playableBlob } from "~/audio-player/waveform";

type Entry = { timer: number | null; id: string | null; stop: () => void };
let current: Entry | null = null;
/** The blob a clip is playing from with the media element, kept until it ends. */
let elementUrl: string | null = null;

/** Which clip is playing, by the id its caller gave, so its button can stop it. */
export const usePlayingClip = create<{ id: string | null }>(() => ({
  id: null,
}));

// Recordings are loaded whole, as the note's player does, so Web Audio may
// route them; only the last few lessons are kept, as they run to tens of MB.
const KEEP_RECORDINGS = 2;
const urls = new Map<string, Promise<string | null>>();

async function loadSessionAudio(sessionId: string): Promise<string | null> {
  const result = await fsSyncCommands.audioPath(sessionId);
  if (result.status === "error") return null;
  const url = convertFileSrc(result.data);
  try {
    const response = await fetch(url);
    if (response.ok) {
      const playable = playableBlob(new Audio(), await response.blob(), url);
      if (playable) return URL.createObjectURL(playable);
    }
  } catch {
    // Played straight from the file below, as recorded.
  }
  return url;
}

/**
 * A URL for a note's recording: a same-origin blob when it could be loaded,
 * else the file itself, which plays as recorded.
 */
export function sessionAudioUrl(sessionId: string): Promise<string | null> {
  const cached = urls.get(sessionId);
  if (cached) {
    urls.delete(sessionId);
    urls.set(sessionId, cached);
    return cached;
  }
  const loading = loadSessionAudio(sessionId);
  urls.set(sessionId, loading);
  void loading.then((url) => {
    if (!url && urls.get(sessionId) === loading) urls.delete(sessionId);
  });
  for (const [oldest, old] of urls) {
    if (urls.size <= KEEP_RECORDINGS) break;
    urls.delete(oldest);
    void old.then((url) => {
      if (url?.startsWith("blob:") && elementUrl !== url) {
        URL.revokeObjectURL(url);
      }
    });
  }
  return loading;
}

let context: AudioContext | null = null;
let contextUnavailable = false;

/** A running audio context for clips, or null when Web Audio can't play now. */
async function runningContext(): Promise<AudioContext | null> {
  if (!context && !contextUnavailable) {
    try {
      context = new AudioContext();
    } catch {
      contextUnavailable = true;
    }
  }
  if (!context) return null;
  if (shouldResumeBeforePlay(context)) {
    await Promise.race([
      context.resume().catch(() => {}),
      new Promise((resolve) => window.setTimeout(resolve, 300)),
    ]);
  }
  return context.state === "running" ? context : null;
}

export function stopClip() {
  if (!current) return;
  if (current.timer !== null) window.clearTimeout(current.timer);
  current.stop();
  current = null;
  usePlayingClip.setState({ id: null });
}

// The recording's bytes and where its frames start, so a clip is decoded
// from its own frames; like the blob URLs, only the last two are kept.
type Recording = { bytes: ArrayBuffer; frames: Mp3Frames };
const recordings = new Map<string, Promise<Recording | null>>();

async function loadRecording(sessionId: string): Promise<Recording | null> {
  const result = await fsSyncCommands.audioPath(sessionId);
  if (result.status === "error") return null;
  try {
    const response = await fetch(convertFileSrc(result.data));
    if (!response.ok) return null;
    const bytes = await response.arrayBuffer();
    const frames = mp3Frames(bytes);
    return frames ? { bytes, frames } : null;
  } catch {
    return null;
  }
}

function sessionRecording(sessionId: string): Promise<Recording | null> {
  const cached = recordings.get(sessionId);
  if (cached) {
    recordings.delete(sessionId);
    recordings.set(sessionId, cached);
    return cached;
  }
  const loading = loadRecording(sessionId);
  recordings.set(sessionId, loading);
  void loading.then((recording) => {
    if (!recording && recordings.get(sessionId) === loading) {
      recordings.delete(sessionId);
    }
  });
  for (const oldest of recordings.keys()) {
    if (recordings.size <= KEEP_RECORDINGS) break;
    recordings.delete(oldest);
  }
  return loading;
}

/**
 * Jumps to a time and waits until the jump has landed. Playing before then
 * made WebKit hold the clock back for most of a second while the clip's
 * timer ran on, so every clip lost its last 0.7 to 0.9 s.
 */
function seekTo(audio: HTMLAudioElement, seconds: number): Promise<void> {
  return new Promise((resolve) => {
    if (!audio.seeking && Math.abs(audio.currentTime - seconds) < 0.001) {
      resolve();
      return;
    }
    const done = () => {
      window.clearTimeout(timer);
      audio.removeEventListener("seeked", done);
      resolve();
    };
    const timer = window.setTimeout(done, 1500);
    audio.addEventListener("seeked", done);
    audio.currentTime = seconds;
  });
}

/**
 * Plays a clip from its own frames, decoded, so it starts and ends on the
 * exact sample. Null when they can't be decoded.
 */
async function playDecoded(
  entry: Entry,
  recording: Recording,
  context: AudioContext,
  clip: ClipRange,
  playbackRate: number,
): Promise<boolean | null> {
  const startSec = clip.startMs / 1000;
  const { from, to, offsetSec } = clipBytes(
    recording.frames,
    startSec,
    clip.endMs / 1000,
  );
  let buffer: AudioBuffer;
  try {
    buffer = await context.decodeAudioData(recording.bytes.slice(from, to));
  } catch {
    return null;
  }
  if (current !== entry) return false;
  const length = Math.min(
    (clip.endMs - clip.startMs) / 1000,
    buffer.duration - offsetSec,
  );
  if (!(length > 0)) return null;
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.value = playbackRate;
  const route = routeCentered(context, source, clip.channel ?? null);
  // A few milliseconds of fade, so the cut ends don't click.
  const at = context.currentTime + 0.01;
  const ends = at + length / playbackRate;
  const gain = route.output.gain;
  gain.setValueAtTime(0, at);
  gain.linearRampToValueAtTime(1, at + 0.005);
  gain.setValueAtTime(1, Math.max(at + 0.005, ends - 0.01));
  gain.linearRampToValueAtTime(0, ends);
  source.onended = () => {
    if (current === entry) stopClip();
  };
  source.start(at, offsetSec, length);
  entry.stop = () => {
    source.onended = null;
    try {
      source.stop();
    } catch {
      // Never started.
    }
    route.disconnect();
  };
  return true;
}

/**
 * Plays a clip with the media element, for a recording that isn't an MP3.
 * It stops where the recording reaches the clip's end rather than after the
 * clip's length on the clock, since playback can start late.
 */
async function playFromElement(
  entry: Entry,
  sessionId: string,
  context: AudioContext | null,
  clip: ClipRange,
  playbackRate: number,
): Promise<boolean> {
  const url = await sessionAudioUrl(sessionId);
  if (!url || current !== entry) return false;
  const audio = new Audio(url);
  audio.playbackRate = playbackRate;
  let disconnect: (() => void) | null = null;
  elementUrl = url;
  entry.stop = () => {
    audio.pause();
    disconnect?.();
    if (elementUrl === url) elementUrl = null;
  };
  audio.addEventListener("ended", () => {
    if (current === entry) stopClip();
  });
  await new Promise<void>((resolve, reject) => {
    audio.addEventListener("loadedmetadata", () => resolve(), { once: true });
    audio.addEventListener("error", () => reject(new Error("audio")), {
      once: true,
    });
  }).catch(() => null);
  if (current !== entry) return false;
  // A file from another origin would play silent through Web Audio.
  if (context && url.startsWith("blob:")) {
    try {
      disconnect = routeCentered(
        context,
        context.createMediaElementSource(audio),
        clip.channel ?? null,
      ).disconnect;
    } catch {
      // Plays as recorded.
    }
  }
  const endSec = clip.endMs / 1000;
  await seekTo(audio, clip.startMs / 1000);
  if (current !== entry) return false;
  try {
    await audio.play();
  } catch {
    if (current === entry) stopClip();
    return false;
  }
  const giveUpAt =
    performance.now() +
    ((endSec - clip.startMs / 1000) / playbackRate + 5) * 1000;
  const watch = () => {
    if (current !== entry) return;
    const left = (endSec - audio.currentTime) / playbackRate;
    if (left <= 0.015 || audio.paused || performance.now() > giveUpAt) {
      stopClip();
      return;
    }
    entry.timer = window.setTimeout(watch, Math.min(250, left * 1000));
  };
  watch();
  return true;
}

/**
 * Plays a stretch of a note's recording outside its note, for practice, the
 * course view, reviews and the study sheet, in both ears: only the clip's own
 * side of a call recorded on the Mac, so the student's voice doesn't come in
 * over the teacher's. Only one clip plays at a time.
 *
 * The clip is decoded from its own frames of the recording and played from
 * that, not by jumping the media element to it: in WebKit, routed through Web
 * Audio, the element's clock stalls when it starts and then runs most of a
 * second behind what is heard, so clips lost their ends or ran into the next
 * words.
 */
export async function playSessionClip(
  sessionId: string,
  clip: ClipRange,
  playbackRate = 1,
  id: string | null = null,
): Promise<boolean> {
  stopClip();
  const entry: Entry = { timer: null, id, stop: () => {} };
  current = entry;
  usePlayingClip.setState({ id });
  const [recording, context] = await Promise.all([
    sessionRecording(sessionId),
    runningContext(),
  ]);
  if (current !== entry) return false;
  if (recording && context) {
    const played = await playDecoded(
      entry,
      recording,
      context,
      clip,
      playbackRate,
    );
    if (played !== null) {
      if (!played && current === entry) stopClip();
      return played;
    }
  }
  if (current !== entry) return false;
  const played = await playFromElement(
    entry,
    sessionId,
    context,
    clip,
    playbackRate,
  );
  if (!played && current === entry) stopClip();
  return played;
}
