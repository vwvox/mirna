/**
 * Where each frame of an MP3 starts, so a clip can be decoded from just its
 * own frames instead of being played by jumping around the whole recording.
 * The media element can't be trusted for that in WebKit: routed through Web
 * Audio, the time it reports runs most of a second behind what is heard.
 */
export type Mp3Frames = {
  /** Byte offset of each audio frame, in order. */
  offsets: Uint32Array;
  /** Samples per frame (1152 for MPEG-1, 576 for MPEG-2 and 2.5). */
  samplesPerFrame: number;
  sampleRate: number;
  /** Where the audio ends, in bytes. */
  end: number;
};

const KBPS_MPEG1 = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];
const KBPS_MPEG2 = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
];
const RATES: Record<number, [number, number, number]> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

type Header = { length: number; samples: number; rate: number };

function headerAt(bytes: Uint8Array, at: number): Header | null {
  if (at + 4 > bytes.length) return null;
  if (bytes[at] !== 0xff || (bytes[at + 1]! & 0xe0) !== 0xe0) return null;
  const version = (bytes[at + 1]! >> 3) & 3;
  const layer = (bytes[at + 1]! >> 1) & 3;
  const bitrate = bytes[at + 2]! >> 4;
  const rate = (bytes[at + 2]! >> 2) & 3;
  const padding = (bytes[at + 2]! >> 1) & 1;
  // Layer III only; reserved values mean this isn't a header.
  if (version === 1 || layer !== 1 || bitrate === 0 || bitrate === 15) {
    return null;
  }
  if (rate === 3) return null;
  const mpeg1 = version === 3;
  const kbps = (mpeg1 ? KBPS_MPEG1 : KBPS_MPEG2)[bitrate]!;
  const sampleRate = RATES[version]![rate]!;
  return {
    length:
      Math.floor(((mpeg1 ? 144 : 72) * kbps * 1000) / sampleRate) + padding,
    samples: mpeg1 ? 1152 : 576,
    rate: sampleRate,
  };
}

/** A Xing or Info frame describes the file and holds no audio. */
function isInfoFrame(bytes: Uint8Array, at: number, length: number): boolean {
  const end = Math.min(at + Math.min(length, 64), bytes.length - 4);
  for (let index = at + 4; index < end; index++) {
    const tag = String.fromCharCode(
      bytes[index]!,
      bytes[index + 1]!,
      bytes[index + 2]!,
      bytes[index + 3]!,
    );
    if (tag === "Xing" || tag === "Info") return true;
  }
  return false;
}

/** Indexes an MP3's frames, or null when it isn't a Layer III MP3. */
export function mp3Frames(buffer: ArrayBuffer): Mp3Frames | null {
  const bytes = new Uint8Array(buffer);
  let at = 0;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    at =
      10 +
      (((bytes[6]! & 0x7f) << 21) |
        ((bytes[7]! & 0x7f) << 14) |
        ((bytes[8]! & 0x7f) << 7) |
        (bytes[9]! & 0x7f));
  }
  const offsets: number[] = [];
  let samplesPerFrame = 0;
  let sampleRate = 0;
  let end = at;
  let first = true;
  while (at + 4 <= bytes.length) {
    const header = headerAt(bytes, at);
    // A frame that runs off the end, or stray bytes: look for the next one.
    if (!header || at + header.length > bytes.length) {
      at++;
      continue;
    }
    if (sampleRate && header.rate !== sampleRate) {
      at++;
      continue;
    }
    if (!(first && isInfoFrame(bytes, at, header.length))) {
      offsets.push(at);
      samplesPerFrame = header.samples;
      sampleRate = header.rate;
    }
    first = false;
    at += header.length;
    end = at;
  }
  if (offsets.length === 0) return null;
  return {
    offsets: Uint32Array.from(offsets),
    samplesPerFrame,
    sampleRate,
    end,
  };
}

/** Frames decoded before a clip, for the decoder to settle into. */
const LEAD_FRAMES = 4;

/**
 * The bytes to decode for `[startSec, endSec)` and where the clip starts in
 * what they decode to.
 */
export function clipBytes(
  frames: Mp3Frames,
  startSec: number,
  endSec: number,
): { from: number; to: number; offsetSec: number } {
  const frameSec = frames.samplesPerFrame / frames.sampleRate;
  const count = frames.offsets.length;
  const first = Math.min(
    count - 1,
    Math.max(0, Math.floor(startSec / frameSec) - LEAD_FRAMES),
  );
  const last = Math.min(count, Math.ceil(endSec / frameSec) + 2);
  return {
    from: frames.offsets[first]!,
    to: last < count ? frames.offsets[last]! : frames.end,
    offsetSec: startSec - first * frameSec,
  };
}
