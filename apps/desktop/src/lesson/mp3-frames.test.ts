import { describe, expect, it } from "vitest";

import { clipBytes, mp3Frames } from "./mp3-frames";

// MPEG-2 Layer III, 64 kbps, 16 kHz, as Mirna records: 288 bytes, 576 samples.
function frame(fill = 0x11): number[] {
  const bytes = new Array(288).fill(fill);
  bytes.splice(0, 4, 0xff, 0xf3, 0x88, 0xc4);
  return bytes;
}

function infoFrame(): number[] {
  const bytes = frame(0);
  bytes.splice(20, 4, ..."Info".split("").map((c) => c.charCodeAt(0)));
  return bytes;
}

function id3(size: number): number[] {
  return [0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, size, ...new Array(size).fill(0)];
}

const buffer = (bytes: number[]) => new Uint8Array(bytes).buffer;

describe("MP3 frames", () => {
  it("finds where every frame starts", () => {
    const frames = mp3Frames(buffer([...frame(), ...frame(), ...frame()]))!;
    expect([...frames.offsets]).toEqual([0, 288, 576]);
    expect(frames.samplesPerFrame).toBe(576);
    expect(frames.sampleRate).toBe(16_000);
    expect(frames.end).toBe(864);
  });

  it("skips a tag in front, the info frame and stray bytes", () => {
    const bytes = [
      ...id3(20),
      ...infoFrame(),
      ...frame(),
      0x00,
      0x42,
      ...frame(),
    ];
    const frames = mp3Frames(buffer(bytes))!;
    expect([...frames.offsets]).toEqual([30 + 288, 30 + 576 + 2]);
  });

  it("isn't fooled by a file that isn't an MP3", () => {
    expect(
      mp3Frames(buffer([0x52, 0x49, 0x46, 0x46, ...new Array(100).fill(0)])),
    ).toBeNull();
  });

  it("decodes a clip from a few frames before it, and says where it starts", () => {
    const frames = mp3Frames(
      buffer(Array.from({ length: 1000 }, () => frame()).flat()),
    )!;
    // 36 ms a frame: 10 s is in frame 277, decoded from frame 273.
    const { from, to, offsetSec } = clipBytes(frames, 10, 12);
    expect(from).toBe(273 * 288);
    expect(to).toBe((Math.ceil(12 / 0.036) + 2) * 288);
    expect(offsetSec).toBeCloseTo(10 - 273 * 0.036, 6);
    // At the very start there's nothing before it.
    expect(clipBytes(frames, 0.01, 1)).toMatchObject({
      from: 0,
      offsetSec: 0.01,
    });
    // Past the end, it stops at the last frame.
    expect(clipBytes(frames, 35.9, 40).to).toBe(frames.end);
  });
});
