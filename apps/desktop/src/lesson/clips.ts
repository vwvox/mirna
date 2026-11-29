import type { RenderedTranscriptSegment } from "@anlg/plugin-transcription";

import { countSyllables } from "./language";
import { type LessonRole, type LessonRoleOf, lessonRoles } from "./roles";

/**
 * The side of the recording a voice is on: 0 is the mic, 1 the call. Only a call
 * recorded on the Mac keeps them apart; otherwise it's null and both are played.
 */
export type ClipChannel = 0 | 1 | null;
export type ChannelOf = (segment: RenderedTranscriptSegment) => ClipChannel;

export function recordingChannels(
  segments: readonly RenderedTranscriptSegment[],
): ChannelOf {
  const channels = new Set(segments.map((segment) => segment.key.channel));
  if (!channels.has("DirectMic") || !channels.has("RemoteParty")) {
    return () => null;
  }
  return (segment) =>
    segment.key.channel === "DirectMic"
      ? 0
      : segment.key.channel === "RemoteParty"
        ? 1
        : null;
}

export type TermOccurrence = {
  startMs: number;
  endMs: number;
  byTeacher: boolean;
  channel: ClipChannel;
};

const CLIP_LEAD_MS = 300;
const CLIP_TAIL_MS = 600;

function normalize(text: string) {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

type TimedWord = { text: string; start_ms: number; end_ms: number };

const HAN = /\p{Script=Han}/u;
// Teachers speak slowly and clearly; a third of a second a syllable leaves
// room for that without reaching far into the next phrase.
const MS_PER_SYLLABLE = 330;

/**
 * Engines without word timings (Qwen3-ASR for Chinese) get made-up ones: each
 * space-separated word gets 0.4 s, spread evenly over the chunk. Chinese has no
 * spaces, so "不穿毛衣。" got 0.4 s for four syllables and a clip ended
 * mid-word. Such runs (back to back, equal lengths) are re-timed by syllables,
 * and Chinese ones stretched to a speaking pace, stopping short of the next
 * word (`nextStartMs` is where the following line starts).
 */
export function retimeEvenRuns<T extends TimedWord>(
  words: T[],
  nextStartMs?: number,
): T[] {
  const result = [...words];
  let index = 0;
  while (index < words.length) {
    const first = words[index]!;
    const length = first.end_ms - first.start_ms;
    let next = index + 1;
    while (
      next < words.length &&
      Math.abs(words[next]!.start_ms - words[next - 1]!.end_ms) <= 1 &&
      Math.abs(words[next]!.end_ms - words[next]!.start_ms - length) <= 1
    ) {
      next++;
    }
    const run = words.slice(index, next);
    const weights = run.map((word) => {
      const { chinese, other } = countSyllables(word.text);
      return chinese + other;
    });
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const start = first.start_ms;
    const end = run[run.length - 1]!.end_ms;
    let stretchedEnd = end;
    if (total > 0 && run.some((word) => HAN.test(word.text))) {
      const following =
        next < words.length ? words[next]!.start_ms : nextStartMs;
      const limit =
        following !== undefined && following > end ? following - 80 : Infinity;
      stretchedEnd = Math.max(
        end,
        Math.min(start + total * MS_PER_SYLLABLE, limit),
      );
    }
    if (total > 0 && length > 0 && (run.length >= 3 || stretchedEnd > end)) {
      const span = stretchedEnd - start;
      let done = 0;
      run.forEach((word, offset) => {
        const from = start + (done / total) * span;
        done += weights[offset]!;
        result[index + offset] = {
          ...word,
          start_ms: Math.round(from),
          end_ms: Math.round(start + (done / total) * span),
        };
      });
    }
    index = next;
  }
  return result;
}

/** Every place a term was said, matched across word boundaries and punctuation. */
export function findTermOccurrences(
  segments: RenderedTranscriptSegment[],
  term: string,
  roleOf: LessonRoleOf = lessonRoles(segments, null),
  channelOf: ChannelOf = recordingChannels(segments),
): TermOccurrence[] {
  const needle = normalize(term);
  if (!needle) return [];
  const found: TermOccurrence[] = [];
  for (const [segmentIndex, segment] of segments.entries()) {
    let text = "";
    const spans: { from: number; to: number; start: number; end: number }[] =
      [];
    for (const word of retimeEvenRuns(
      segment.words,
      segments[segmentIndex + 1]?.start_ms,
    )) {
      const piece = normalize(word.text);
      if (!piece) continue;
      spans.push({
        from: text.length,
        to: text.length + piece.length,
        start: word.start_ms,
        end: word.end_ms,
      });
      text += piece;
    }
    let index = text.indexOf(needle);
    while (index !== -1) {
      const until = index + needle.length;
      const covered = spans.filter(
        (span) => span.to > index && span.from < until,
      );
      if (covered.length > 0) {
        found.push({
          startMs: covered[0]!.start,
          endMs: covered[covered.length - 1]!.end,
          byTeacher: roleOf(segment) === "teacher",
          channel: channelOf(segment),
        });
      }
      index = text.indexOf(needle, until);
    }
  }
  return found.sort((a, b) => a.startMs - b.startMs);
}

/**
 * The clip to play for a term: the teacher saying it, closest to when the study sheet
 * says it was taught, padded a little so the start isn't clipped.
 */
export function pickTermClip(
  occurrences: TermOccurrence[],
  aroundMs: number | null,
): ClipRange | null {
  if (occurrences.length === 0) return null;
  const teacher = occurrences.filter((occurrence) => occurrence.byTeacher);
  const pool = teacher.length > 0 ? teacher : occurrences;
  const best =
    aroundMs === null
      ? pool[0]!
      : pool.reduce((closest, occurrence) =>
          Math.abs(occurrence.startMs - aroundMs) <
          Math.abs(closest.startMs - aroundMs)
            ? occurrence
            : closest,
        );
  return {
    startMs: Math.max(0, best.startMs - CLIP_LEAD_MS),
    endMs: best.endMs + CLIP_TAIL_MS,
    channel: best.channel,
  };
}

/** How far from the sheet's time a line is looked for before anywhere else. */
const LINE_NEAR_MS = 60_000;
/** Share of a line's character pairs a stretch needs to count as that line misheard. */
const LINE_MATCH = 0.6;

function pairsOf(text: string): string[] {
  const pairs: string[] = [];
  for (let index = 0; index + 1 < text.length; index++) {
    pairs.push(text.slice(index, index + 2));
  }
  return pairs;
}

/**
 * The part of a window that matches: from the first character of a pair the
 * line has to the last, so a stray character at either end, maybe said much
 * earlier, doesn't move the clip.
 */
function matchedSpan(
  pairs: string[],
  window: string,
): { start: number; end: number } {
  const wanted = new Set(pairs);
  let start = -1;
  let end = -1;
  for (let index = 0; index + 1 < window.length; index++) {
    if (!wanted.has(window.slice(index, index + 2))) continue;
    if (start === -1) start = index;
    end = index + 2;
  }
  return start === -1 ? { start: 0, end: window.length } : { start, end };
}

function pairShare(pairs: string[], text: string): number {
  const left = new Map<string, number>();
  for (const pair of pairsOf(text)) left.set(pair, (left.get(pair) ?? 0) + 1);
  let found = 0;
  for (const pair of pairs) {
    const count = left.get(pair) ?? 0;
    if (count > 0) {
      found++;
      left.set(pair, count - 1);
    }
  }
  return pairs.length > 0 ? found / pairs.length : 0;
}

/**
 * Where a whole line was said, as one clip from its first word to its last.
 * The study sheet's times are estimates, often 10 to 30 s out, and a line is
 * often split over several segments, so the line itself is looked for: said
 * as written or slightly misheard within a minute of `aroundMs`, then as
 * written anywhere. Null when it isn't in the transcript.
 */
export function findLineClip(
  segments: RenderedTranscriptSegment[],
  line: string,
  aroundMs: number | null,
  {
    roleOf = lessonRoles(segments, null),
    channelOf = recordingChannels(segments),
    prefer = "teacher",
    maxMs = 12_000,
  }: {
    roleOf?: LessonRoleOf;
    channelOf?: ChannelOf;
    prefer?: LessonRole;
    maxMs?: number;
  } = {},
): LineClip | null {
  const needle = normalize(line);
  if (needle.length < 2) return null;

  let text = "";
  const chars: { start: number; end: number; segment: number }[] = [];
  segments.forEach((segment, segmentIndex) => {
    for (const word of retimeEvenRuns(
      segment.words,
      segments[segmentIndex + 1]?.start_ms,
    )) {
      const piece = normalize(word.text);
      for (let index = 0; index < piece.length; index++) {
        chars.push({
          start: word.start_ms,
          end: word.end_ms,
          segment: segmentIndex,
        });
      }
      text += piece;
    }
  });

  const hits: { from: number; to: number; score: number }[] = [];
  for (
    let index = text.indexOf(needle);
    index !== -1;
    index = text.indexOf(needle, index + 1)
  ) {
    hits.push({ from: index, to: index + needle.length, score: 1 });
  }
  if (aroundMs !== null && needle.length >= 4) {
    const pairs = pairsOf(needle);
    for (let from = 0; from + needle.length <= text.length; from++) {
      if (Math.abs(chars[from]!.start - aroundMs) > LINE_NEAR_MS) continue;
      const window = text.slice(from, from + needle.length);
      const score = pairShare(pairs, window);
      if (score >= LINE_MATCH && score < 1) {
        const span = matchedSpan(pairs, window);
        hits.push({ from: from + span.start, to: from + span.end, score });
      }
    }
  }
  if (hits.length === 0) return null;

  const distance = (hit: (typeof hits)[number]) =>
    aroundMs === null ? 0 : Math.abs(chars[hit.from]!.start - aroundMs);
  const rank = (hit: (typeof hits)[number]) => [
    distance(hit) <= LINE_NEAR_MS ? 0 : 1,
    1 - hit.score,
    roleOf(segments[chars[hit.from]!.segment]!) === prefer ? 0 : 1,
    distance(hit),
  ];
  const best = hits.reduce((winner, hit) => {
    const a = rank(hit);
    const b = rank(winner);
    for (let index = 0; index < a.length; index++) {
      if (a[index] !== b[index]) return a[index]! < b[index]! ? hit : winner;
    }
    return winner;
  });

  const covered = chars.slice(best.from, best.to);
  const startMs = Math.max(
    0,
    Math.min(...covered.map((char) => char.start)) - CLIP_LEAD_MS,
  );
  const endMs = Math.min(
    Math.max(...covered.map((char) => char.end)) + CLIP_TAIL_MS,
    startMs + maxMs,
  );
  const channels = new Set(
    covered.map((char) => channelOf(segments[char.segment]!)),
  );
  const roles = new Set(covered.map((char) => roleOf(segments[char.segment]!)));
  return {
    startMs,
    endMs,
    channel: channels.size === 1 ? [...channels][0]! : null,
    role: roles.size === 1 ? [...roles][0]! : null,
  };
}

/** A line found by its words, with who said it when the voices are known. */
export type LineClip = ClipRange & { role: LessonRole | null };

/** A stretch of a recording to play, and which side of it, when that's known. */
export type ClipRange = {
  startMs: number;
  endMs: number;
  channel?: ClipChannel;
};

/**
 * For a correction at `atMs`: the student's line just before it and the
 * teacher's answer after, so each can be played on its own. Null when the
 * voices weren't told apart.
 */
export function correctionClips(
  segments: RenderedTranscriptSegment[],
  roleOf: LessonRoleOf,
  atMs: number,
): { you: ClipRange | null; teacher: ClipRange | null } {
  const near = segments.filter(
    (segment) =>
      segment.start_ms <= atMs + 3_000 && segment.end_ms >= atMs - 20_000,
  );
  const you = [...near]
    .reverse()
    .find(
      (segment) =>
        roleOf(segment) === "student" && segment.start_ms <= atMs + 3_000,
    );
  const from = you ? you.start_ms : atMs - 2_000;
  const teacher = segments.find(
    (segment) =>
      roleOf(segment) === "teacher" &&
      segment.start_ms >= from &&
      segment.start_ms <= atMs + 15_000 &&
      (!you || segment.start_ms >= you.end_ms - 500),
  );
  const channelOf = recordingChannels(segments);
  const range = (segment: RenderedTranscriptSegment | undefined) =>
    segment
      ? {
          startMs: Math.max(0, segment.start_ms - 200),
          endMs: Math.min(segment.end_ms + 300, segment.start_ms + 12_000),
          channel: channelOf(segment),
        }
      : null;
  return { you: range(you), teacher: range(teacher) };
}
