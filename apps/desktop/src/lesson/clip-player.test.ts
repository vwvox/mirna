import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const routes = vi.hoisted(() => [] as { channel: number | null }[]);

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@anlg/plugin-fs-sync", () => ({
  commands: {
    audioPath: (sessionId: string) =>
      Promise.resolve({ status: "ok", data: `/vault/${sessionId}/audio.mp3` }),
  },
}));
vi.mock("~/audio-player/playback", () => ({
  shouldResumeBeforePlay: () => false,
  routeCentered: (
    _context: unknown,
    _source: unknown,
    channel: number | null,
  ) => {
    routes.push({ channel });
    return {
      output: {
        gain: {
          setValueAtTime: () => {},
          linearRampToValueAtTime: () => {},
        },
      },
      disconnect: () => {},
    };
  },
}));
vi.mock("~/audio-player/waveform", () => ({
  playableBlob: (_media: unknown, blob: Blob) => blob,
}));

import { playSessionClip, stopClip, usePlayingClip } from "./clip-player";

// A recording as Mirna makes them: MPEG-2 Layer III frames of 288 bytes,
// 36 ms each, 1000 of them.
const FRAME = 288;
function mp3(frames: number): ArrayBuffer {
  const bytes = new Uint8Array(frames * FRAME);
  for (let index = 0; index < frames; index++) {
    bytes.set([0xff, 0xf3, 0x88, 0xc4], index * FRAME);
  }
  return bytes.buffer;
}

type FakeSource = {
  buffer: { duration: number } | null;
  playbackRate: { value: number };
  onended: (() => void) | null;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
};
const sources: FakeSource[] = [];
const decoded: number[] = [];

class FakeContext {
  state = "running";
  currentTime = 5;
  decodeAudioData(bytes: ArrayBuffer) {
    decoded.push(bytes.byteLength);
    return Promise.resolve({ duration: (bytes.byteLength / FRAME) * 0.036 });
  }
  createBufferSource() {
    const source: FakeSource = {
      buffer: null,
      playbackRate: { value: 1 },
      onended: null,
      start: vi.fn(),
      stop: vi.fn(),
    };
    sources.push(source);
    return source;
  }
  createMediaElementSource() {
    return {};
  }
}

let recording: ArrayBuffer = mp3(1000);

beforeAll(() => {
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve({
        ok: true,
        arrayBuffer: () => Promise.resolve(recording.slice(0)),
        blob: () => Promise.resolve(new Blob([recording])),
      }),
    ),
  );
});

afterEach(() => {
  stopClip();
  sources.length = 0;
  decoded.length = 0;
  routes.length = 0;
  recording = mp3(1000);
});

describe("the clip player", () => {
  it("plays a clip from its own frames, from its start to its end", async () => {
    expect(
      await playSessionClip(
        "lesson-a",
        { startMs: 10_000, endMs: 12_000, channel: 1 },
        1,
        "teacher",
      ),
    ).toBe(true);
    // Decoded from 4 frames before 10 s to 2 after 12 s, not the whole hour.
    expect(decoded).toEqual([(Math.ceil(12 / 0.036) + 2 - 273) * FRAME]);
    const [source] = sources;
    const [, offset, length] = source!.start.mock.calls[0]!;
    expect(offset).toBeCloseTo(10 - 273 * 0.036, 6);
    expect(length).toBeCloseTo(2, 6);
    // Only the teacher's side.
    expect(routes).toEqual([{ channel: 1 }]);
    expect(usePlayingClip.getState().id).toBe("teacher");

    source!.onended!();
    expect(usePlayingClip.getState().id).toBeNull();
  });

  it("stops one clip when another starts", async () => {
    await playSessionClip("lesson-b", { startMs: 1_000, endMs: 2_000 }, 1, "a");
    await playSessionClip("lesson-b", { startMs: 5_000, endMs: 6_000 }, 1, "b");
    expect(sources[0]!.stop).toHaveBeenCalled();
    expect(sources[1]!.stop).not.toHaveBeenCalled();
    expect(usePlayingClip.getState().id).toBe("b");
  });

  it("plays slowed clips for as long as they take", async () => {
    await playSessionClip(
      "lesson-c",
      { startMs: 1_000, endMs: 3_000 },
      0.75,
      "slow",
    );
    expect(sources[0]!.playbackRate.value).toBe(0.75);
    // The length is in the recording's time; the source stretches it.
    expect(sources[0]!.start.mock.calls[0]![2]).toBeCloseTo(2, 6);
  });

  it("jumps first and plays after, for a recording that isn't an MP3", async () => {
    recording = new Uint8Array(4_000).fill(0x20).buffer;
    const steps: string[] = [];
    class FakeAudio extends EventTarget {
      currentTime = 0;
      paused = true;
      playbackRate = 1;
      seeking = false;
      constructor(public src: string) {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata")));
        let at = 0;
        Object.defineProperty(this, "currentTime", {
          get: () => at,
          set: (value: number) => {
            steps.push(`jump ${value}`);
            at = value;
            queueMicrotask(() => this.dispatchEvent(new Event("seeked")));
          },
        });
      }
      play() {
        steps.push("play");
        this.paused = false;
        return Promise.resolve();
      }
      pause() {
        this.paused = true;
      }
    }
    vi.stubGlobal("Audio", FakeAudio);
    vi.stubGlobal("URL", { ...URL, createObjectURL: () => "blob:clip" });
    expect(
      await playSessionClip(
        "lesson-d",
        { startMs: 3_000, endMs: 4_000 },
        1,
        "x",
      ),
    ).toBe(true);
    expect(sources).toEqual([]);
    expect(steps).toEqual(["jump 3", "play"]);
  });
});
