import { Ionicons } from "@expo/vector-icons";
import {
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
} from "expo-audio";
import { useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { isRecordingNow } from "@/audio/capture-lifecycle";
import { FontFamily, Typography } from "@/constants/theme";
import { captureOperationalError } from "@/lib/error-reporting";
import { id as newId } from "@/lib/ids";
import { useMountEffect } from "@/lib/use-mount-effect";
import { clipUri, queuePhoneReview, useClipsVersion } from "@/mac-link/lessons";
import { sendRecordingsToMac } from "@/mac-link/sender";

import { pinyinRuns, type Tone } from "./pinyin-tones";
import { refreshReminders } from "./reminders";
import type { ReviewResult, ReviewRun } from "./review-plan";
import { useLesson } from "./use-lesson";
import {
  heardBetween,
  minutesLeft,
  splitSource,
  teacherFromSource,
  teacherInitial,
  turnSeconds,
  type WalkPhase,
  type WalkReview,
  type WalkStep,
  walkPosition,
  walkResults,
} from "./walk-model";

/** The walk review's colours, from its board: the Serra night. */
const Walk = {
  background: "#1F3329",
  card: "#2E4A3B",
  text: "#FBFAF6",
  soft: "#DCE3D6",
  body: "#C9D2C4",
  muted: "#A9B8A3",
  line: "#5C7A68",
  accent: "#E3B23C",
  onAccent: "#1F3329",
  teacher: "#2B5C9E",
  button: "rgba(251, 250, 246, 0.08)",
  round: "rgba(251, 250, 246, 0.10)",
  track: "rgba(251, 250, 246, 0.12)",
  row: "rgba(251, 250, 246, 0.06)",
  chip: "rgba(169, 184, 163, 0.18)",
} as const;

const TONES: Record<Tone, string> = {
  1: "#F0A48A",
  2: "#9FD3A8",
  3: "#9DBCEB",
  4: "#D5A6E0",
  5: "#C9D2C4",
};

const TIP =
  "Works with the screen off. Pause and play from your headphones or the lock screen; Again and Next are here.";

/**
 * The walk review: the Mac's review of a lesson as one recording, for
 * headphones and the screen off. Mirna asks, the learner answers aloud in
 * the pause, then the teacher says it. The steps heard go to the Mac like
 * any review, so Practise there moves.
 */
export function WalkScreen({ sessionId }: { sessionId: string }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  // The walk's audio arriving opens it.
  useClipsVersion();
  const lesson = useLesson(sessionId);
  const walk = lesson?.review?.phone?.walk ?? null;
  const uri = walk ? clipUri(sessionId, walk.clipId) : null;
  const recording = isRecordingNow();

  if (!lesson?.review || !lesson.mac || !walk || !uri || recording) {
    return (
      <View style={[styles.root, styles.empty, { paddingTop: insets.top }]}>
        <StatusBar style="light" />
        <Text style={styles.emptyText}>
          {lesson === null
            ? "Opening the walk review…"
            : recording
              ? "A recording is going. Stop it first, then start the walk review."
              : walk
                ? "The walk review’s audio comes from your Mac with the next sync."
                : "This lesson has no walk review on the phone. Your Mac makes one with the lesson’s review."}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => router.back()}
          style={({ pressed }) => [styles.primary, pressed && styles.pressed]}
        >
          <Text style={styles.primaryLabel}>Back</Text>
        </Pressable>
      </View>
    );
  }
  const lessonLabel =
    lesson.mac.number !== null ? `Lesson ${lesson.mac.number}` : "This lesson";
  return (
    <WalkPlayer
      sessionId={sessionId}
      macSessionId={lesson.mac.mac_session_id}
      planHash={lesson.review.sourceHash}
      walk={walk}
      uri={uri}
      lessonLabel={lessonLabel}
      course={lesson.mac.course}
      teacher={
        (typeof lesson.settings?.teacher === "string" &&
          lesson.settings.teacher.trim()) ||
        teacherFromSource(walk.steps[0]!.source) ||
        "The teacher"
      }
    />
  );
}

function WalkPlayer({
  sessionId,
  macSessionId,
  planHash,
  walk,
  uri,
  lessonLabel,
  course,
  teacher,
}: {
  sessionId: string;
  macSessionId: string;
  planHash: string;
  walk: WalkReview;
  uri: string;
  lessonLabel: string;
  course: string | null;
  teacher: string;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const source = useMemo(() => ({ uri }), [uri]);
  const player = useAudioPlayer(source, { updateInterval: 250 });
  const status = useAudioPlayerStatus(player);
  const positionMs = Math.round(status.currentTime * 1000);
  const [heard, setHeard] = useState<string[]>([]);
  const [missed, setMissed] = useState<string[]>([]);
  const [done, setDone] = useState<ReviewResult[] | null>(null);
  const lastMs = useRef(0);
  const startedAt = useRef(new Date());
  const runId = useRef(newId());
  const saved = useRef(false);
  const latest = useRef<ReviewResult[]>([]);

  const results = walkResults(walk, heard, missed);
  useEffect(() => {
    latest.current = results;
  });

  const save = (run: ReviewResult[]) => {
    if (saved.current || run.length === 0) return;
    saved.current = true;
    const entry: ReviewRun = {
      id: runId.current,
      startedAt: startedAt.current.toISOString(),
      endedAt: new Date().toISOString(),
      length: 5,
      device: "phone",
      planHash,
      results: run,
    };
    // Saved here first; the sync after it is only a try.
    void queuePhoneReview({ sessionId, macSessionId, run: entry })
      .then(() => {
        void refreshReminders();
        return sendRecordingsToMac("open");
      })
      .catch((error: unknown) => {
        console.warn("[lesson] walk review not saved", error);
      });
  };

  // Keeps playing with the screen off, with play and pause there.
  const showOnLockScreen = () =>
    player.setActiveForLockScreen(
      true,
      { title: `Walk review · ${lessonLabel}`, artist: course ?? undefined },
      { showSeekBackward: false, showSeekForward: false },
    );

  useMountEffect(() => {
    let left = false;
    void setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: "doNotMix",
    })
      .then(() => {
        if (left) return;
        showOnLockScreen();
        player.play();
      })
      .catch((error: unknown) => {
        captureOperationalError(error, { operation: "walk_review_start" });
      });
    return () => {
      left = true;
      try {
        player.pause();
        player.clearLockScreenControls();
      } catch {
        // Already let go with the screen.
      }
      if (!isRecordingNow()) {
        void setAudioModeAsync({
          playsInSilentMode: true,
          shouldPlayInBackground: false,
          interruptionMode: "mixWithOthers",
        }).catch(() => {});
      }
      // Left part-way: what was heard still counts.
      if (latest.current.length >= 2) save(latest.current);
    };
  });

  // Steps count as heard as their prompts play out.
  useEffect(() => {
    const ids = heardBetween(walk, lastMs.current, positionMs);
    lastMs.current = positionMs;
    if (ids.some((stepId) => !heard.includes(stepId))) {
      setHeard((current) => [...new Set([...current, ...ids])]);
    }
  }, [positionMs, walk, heard]);

  const finish = (run: ReviewResult[]) => {
    if (done) return;
    try {
      player.pause();
      // Done: nothing left to play from the lock screen.
      player.clearLockScreenControls();
    } catch {}
    setDone(run);
    save(run);
  };

  // Played to the end (also with the screen off).
  useEffect(() => {
    if (status.didJustFinish) finish(results);
  }, [status.didJustFinish]);

  const seek = (ms: number) => {
    lastMs.current = ms;
    void player
      .seekTo(ms / 1000)
      .then(() => player.play())
      .catch((error: unknown) => {
        captureOperationalError(error, { operation: "walk_review_seek" });
      });
  };

  const { index, phase } = walkPosition(walk, positionMs);
  const step = walk.steps[index]!;
  const close = () => {
    if (router.canGoBack()) router.back();
    else router.replace(`/note/${sessionId}`);
  };
  const again = () => seek(phase === "before" ? 0 : step.startMs);
  const next = () => {
    if (phase === "before") seek(step.startMs);
    else if (index + 1 < walk.steps.length)
      seek(walk.steps[index + 1]!.startMs);
    else finish(results);
  };
  const toggle = () => {
    try {
      if (status.playing) player.pause();
      else player.play();
    } catch (error) {
      captureOperationalError(error, { operation: "walk_review_pause" });
    }
  };
  const markMissed = () =>
    setMissed((current) =>
      current.includes(step.id) ? current : [...current, step.id],
    );

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[
          styles.content,
          {
            paddingTop: insets.top + 8,
            paddingBottom: Math.max(insets.bottom, 22),
          },
        ]}
      >
        <View style={styles.bar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Stop the walk review"
            onPress={close}
            style={({ pressed }) => [styles.close, pressed && styles.pressed]}
          >
            <Ionicons name="close" size={22} color={Walk.text} />
          </Pressable>
          <View style={styles.titles}>
            <Text accessibilityRole="header" style={styles.title}>
              Walk review
            </Text>
            <Text style={styles.subtitle} numberOfLines={1}>
              {[lessonLabel, course].filter(Boolean).join(" · ")}
            </Text>
          </View>
          <Text style={styles.offline}>Offline</Text>
        </View>

        <View style={styles.progress}>
          <View style={styles.progressRow}>
            <Text style={styles.progressText}>
              {done
                ? `${walk.steps.length} of ${walk.steps.length}`
                : `${index + 1} of ${walk.steps.length}`}
            </Text>
            <Text style={[styles.progressText, styles.mono]}>
              {done ? "Done" : `${minutesLeft(walk, positionMs)} min left`}
            </Text>
          </View>
          <View style={styles.track}>
            <View
              style={[
                styles.trackFill,
                {
                  width: `${Math.round(
                    ((done ? walk.steps.length : index + 1) /
                      walk.steps.length) *
                      100,
                  )}%`,
                },
              ]}
            />
          </View>
        </View>

        {done ? (
          <DoneCard
            results={done}
            steps={walk.steps.length}
            onBack={close}
            onAgain={() => {
              // Once more from the start: another run for the Mac to count.
              runId.current = newId();
              startedAt.current = new Date();
              saved.current = false;
              setHeard([]);
              setMissed([]);
              setDone(null);
              showOnLockScreen();
              seek(0);
            }}
          />
        ) : (
          <>
            <StepCard
              step={step}
              phase={phase}
              positionMs={positionMs}
              teacher={teacher}
              paused={!status.playing && status.isLoaded}
              onToggle={toggle}
            />
            <View style={styles.controls}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Again: hear this one again"
                onPress={again}
                style={({ pressed }) => [
                  styles.control,
                  pressed && styles.pressed,
                ]}
              >
                <View style={styles.round}>
                  <Ionicons name="refresh" size={24} color={Walk.text} />
                </View>
                <Text style={styles.controlLabel}>Again</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Next one"
                onPress={next}
                style={({ pressed }) => [
                  styles.control,
                  pressed && styles.pressed,
                ]}
              >
                <View style={[styles.round, styles.roundMain]}>
                  <Ionicons
                    name="arrow-forward"
                    size={30}
                    color={Walk.onAccent}
                  />
                </View>
                <Text style={styles.controlLabel}>Next</Text>
              </Pressable>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{
                disabled: phase === "before",
                selected: missed.includes(step.id),
              }}
              disabled={phase === "before"}
              onPress={markMissed}
              style={({ pressed }) => [
                styles.miss,
                missed.includes(step.id) && styles.missOn,
                (pressed || phase === "before") && styles.pressed,
              ]}
            >
              <Text
                style={[
                  styles.missLabel,
                  missed.includes(step.id) && styles.missLabelOn,
                ]}
              >
                {missed.includes(step.id)
                  ? "Missed · it goes back in Practise"
                  : "I missed it · back in Practise"}
              </Text>
            </Pressable>
            <ComingUp steps={walk.steps.slice(index + 1, index + 3)} />
          </>
        )}

        <View style={styles.tip}>
          <Ionicons name="headset-outline" size={18} color={Walk.soft} />
          <Text style={styles.tipText}>{TIP}</Text>
        </View>
      </ScrollView>
    </View>
  );
}

type PhaseState = "waiting" | "now" | "done";

function phaseStates(phase: WalkPhase): PhaseState[] {
  const at = { before: -1, prompt: 0, turn: 1, answer: 2, after: 3 }[phase];
  return [0, 1, 2].map((slot) =>
    slot < at ? "done" : slot === at ? "now" : "waiting",
  );
}

function StepCard({
  step,
  phase,
  positionMs,
  teacher,
  paused,
  onToggle,
}: {
  step: WalkStep;
  phase: WalkPhase;
  positionMs: number;
  teacher: string;
  paused: boolean;
  onToggle: () => void;
}) {
  const say = step.kind === "say";
  const labels = say
    ? ["Mirna asks", `Your turn · ${turnSeconds(step)} s`, teacher]
    : [teacher, `Your turn · ${turnSeconds(step)} s`, "What it means"];
  const states = phaseStates(phase);
  // The answer shows once it's said, so a glance doesn't give it away.
  const answered = phase === "answer" || phase === "after";
  const { who, at } = splitSource(step.source);
  const span = Math.max(1, step.endMs - step.startMs);
  const played =
    phase === "before"
      ? 0
      : Math.round(
          BARS.length *
            Math.min(1, Math.max(0, (positionMs - step.startMs) / span)),
        );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: paused }}
      accessibilityHint={
        paused ? "Plays the walk review" : "Pauses the walk review"
      }
      onPress={onToggle}
      style={styles.card}
    >
      <View style={styles.phases}>
        {labels.map((label, slot) => (
          <View key={slot} style={styles.phase}>
            <View
              style={[
                styles.phaseBar,
                states[slot] === "done" && styles.phaseBarDone,
                states[slot] === "now" && styles.phaseBarNow,
              ]}
            />
            <Text
              numberOfLines={1}
              style={[
                styles.phaseLabel,
                states[slot] === "now" && styles.phaseLabelNow,
              ]}
            >
              {states[slot] === "now" && paused ? "Paused" : label}
            </Text>
          </View>
        ))}
      </View>
      {say ? (
        <Text style={styles.ask}>
          {phase === "before" || phase === "prompt"
            ? "Mirna says: "
            : "Mirna said: "}
          <Text style={styles.askStrong}>“{step.english}”</Text> How do you say
          it?
        </Text>
      ) : (
        <Text style={styles.ask}>
          {answered ? (
            <>
              It means: <Text style={styles.askStrong}>“{step.english}”</Text>
            </>
          ) : (
            `${teacher} says it. What does it mean?`
          )}
        </Text>
      )}
      {step.zh && say && !answered ? (
        // A blank per character until the teacher says it.
        <View
          accessible
          accessibilityLabel="The answer comes after your turn"
          style={styles.blanks}
        >
          {[...step.zh].map((char, charIndex) => (
            <View
              key={charIndex}
              style={[styles.blank, MARKS.test(char) && styles.blankMark]}
            />
          ))}
        </View>
      ) : step.zh ? (
        <Text style={styles.zh}>{step.zh}</Text>
      ) : null}
      {step.pinyin ? (
        <Text style={[styles.pinyin, say && !answered && styles.hidden]}>
          {pinyinRuns(step.pinyin).map((run, runIndex) => (
            <Text
              key={runIndex}
              style={run.tone ? { color: TONES[run.tone] } : undefined}
            >
              {run.text}
            </Text>
          ))}
        </Text>
      ) : null}
      {step.source ? (
        <View style={styles.who}>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{teacherInitial(teacher)}</Text>
          </View>
          <Text style={styles.whoText} numberOfLines={1}>
            {who}
          </Text>
          {at ? (
            <Text style={[styles.whoText, styles.mono, styles.whoAt]}>
              {at}
            </Text>
          ) : null}
        </View>
      ) : null}
      <View style={styles.wave}>
        {BARS.map((height, bar) => (
          <View
            key={bar}
            style={[
              styles.waveBar,
              { height },
              bar < played && styles.waveBarPlayed,
            ]}
          />
        ))}
      </View>
    </Pressable>
  );
}

/** Punctuation and spaces, which get no blank of their own. */
const MARKS = /[\s。，、！？；：,.!?;:“”"'‘’（）()…·—-]/;

/** A made-up waveform, the same on every step (as on the board). */
const BARS = Array.from(
  { length: 44 },
  (_, bar) =>
    6 +
    Math.round(
      24 * Math.abs(Math.sin(bar * 0.63) * Math.cos(bar * 0.21 + 0.3)),
    ),
);

function ComingUp({ steps }: { steps: WalkStep[] }) {
  if (steps.length === 0) return null;
  return (
    <View style={styles.next}>
      <Text accessibilityRole="header" style={styles.nextTitle}>
        Coming up
      </Text>
      {steps.map((step) => (
        <View key={step.id} style={styles.nextRow}>
          <Text style={styles.nextKind}>
            {step.kind === "say" ? "Hear it, say it" : "What it means"}
          </Text>
          <Text style={styles.nextText} numberOfLines={1}>
            {step.kind === "say" ? step.english : step.zh || step.english}
          </Text>
        </View>
      ))}
    </View>
  );
}

function DoneCard({
  results,
  steps,
  onBack,
  onAgain,
}: {
  results: ReviewResult[];
  steps: number;
  onBack: () => void;
  onAgain: () => void;
}) {
  const missed = results.filter((result) => result.outcome === "missed").length;
  return (
    <View style={styles.card}>
      <Text accessibilityRole="header" style={styles.doneTitle}>
        Walk done
      </Text>
      <Text style={styles.ask}>
        {results.length} of {steps} heard
        {missed > 0 ? ` · ${missed} back in Practise` : ""}. Saved on this
        phone; it goes to your Mac at the next sync, and your Practise cards
        there move.
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={onBack}
        style={({ pressed }) => [styles.primary, pressed && styles.pressed]}
      >
        <Text style={styles.primaryLabel}>Back to the sheet</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        onPress={onAgain}
        style={({ pressed }) => [styles.miss, pressed && styles.pressed]}
      >
        <Text style={styles.missLabel}>Again from the start</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Walk.background },
  empty: { justifyContent: "center", gap: 16, paddingHorizontal: 24 },
  emptyText: { ...Typography.body, color: Walk.text },
  scroll: { flex: 1 },
  content: { flexGrow: 1, gap: 12, paddingHorizontal: 18 },
  bar: { flexDirection: "row", alignItems: "center", gap: 8 },
  close: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 12,
    backgroundColor: Walk.button,
  },
  titles: { flex: 1, minWidth: 0 },
  title: {
    fontFamily: FontFamily.heading,
    fontWeight: "600",
    fontSize: 20,
    lineHeight: 26,
    color: Walk.text,
  },
  subtitle: {
    fontFamily: FontFamily.text,
    fontSize: 12,
    lineHeight: 16,
    color: Walk.muted,
  },
  offline: {
    fontFamily: FontFamily.text,
    fontSize: 11,
    fontWeight: "600",
    lineHeight: 15,
    color: Walk.soft,
    backgroundColor: Walk.chip,
    borderRadius: 999,
    overflow: "hidden",
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  progress: { gap: 6 },
  progressRow: { flexDirection: "row", justifyContent: "space-between" },
  progressText: {
    fontFamily: FontFamily.text,
    fontSize: 12,
    lineHeight: 16,
    color: Walk.muted,
  },
  mono: { fontFamily: FontFamily.mono },
  track: {
    height: 6,
    borderRadius: 3,
    backgroundColor: Walk.track,
    overflow: "hidden",
  },
  trackFill: { height: "100%", borderRadius: 3, backgroundColor: Walk.accent },
  card: {
    gap: 11,
    paddingHorizontal: 18,
    paddingVertical: 16,
    borderRadius: 24,
    backgroundColor: Walk.card,
  },
  phases: { flexDirection: "row", gap: 6 },
  phase: { flex: 1, minWidth: 0, gap: 4 },
  phaseBar: { height: 4, borderRadius: 2, backgroundColor: Walk.line },
  phaseBarDone: { backgroundColor: Walk.muted },
  phaseBarNow: { backgroundColor: Walk.accent },
  phaseLabel: {
    fontFamily: FontFamily.text,
    fontSize: 11,
    fontWeight: "600",
    lineHeight: 15,
    color: Walk.muted,
  },
  phaseLabelNow: { color: Walk.accent },
  ask: {
    fontFamily: FontFamily.text,
    fontSize: 15,
    lineHeight: 22,
    color: Walk.body,
  },
  askStrong: { fontWeight: "600", color: Walk.text },
  zh: { fontSize: 28, lineHeight: 36, letterSpacing: 0.5, color: Walk.text },
  pinyin: {
    fontFamily: FontFamily.text,
    fontSize: 15,
    lineHeight: 21,
    letterSpacing: 0.15,
  },
  hidden: { opacity: 0 },
  blanks: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
    minHeight: 36,
  },
  blank: {
    width: 26,
    height: 30,
    borderRadius: 6,
    backgroundColor: Walk.round,
  },
  blankMark: { width: 10, backgroundColor: "transparent" },
  who: { flexDirection: "row", alignItems: "center", gap: 10 },
  avatar: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: Walk.teacher,
  },
  avatarText: {
    fontFamily: FontFamily.text,
    fontSize: 13,
    fontWeight: "600",
    color: "#FFFFFF",
  },
  whoText: {
    fontFamily: FontFamily.text,
    fontSize: 12,
    lineHeight: 16,
    color: Walk.body,
    flexShrink: 1,
  },
  whoAt: { marginLeft: "auto", flexShrink: 0 },
  wave: { flexDirection: "row", alignItems: "center", gap: 3, height: 34 },
  waveBar: { width: 4, borderRadius: 2, backgroundColor: Walk.line },
  waveBarPlayed: { backgroundColor: Walk.accent },
  controls: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 22,
  },
  control: { alignItems: "center", gap: 6 },
  round: {
    width: 60,
    height: 60,
    borderRadius: 30,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: Walk.round,
  },
  roundMain: {
    width: 76,
    height: 76,
    borderRadius: 38,
    backgroundColor: Walk.accent,
  },
  controlLabel: {
    fontFamily: FontFamily.text,
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 16,
    color: Walk.soft,
  },
  miss: {
    alignSelf: "center",
    minHeight: 40,
    justifyContent: "center",
    paddingHorizontal: 16,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: Walk.line,
  },
  missOn: { backgroundColor: Walk.round },
  missLabel: {
    fontFamily: FontFamily.text,
    fontSize: 13,
    fontWeight: "600",
    color: Walk.soft,
  },
  missLabelOn: { color: Walk.accent },
  next: { gap: 6 },
  nextTitle: {
    fontFamily: FontFamily.text,
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.9,
    textTransform: "uppercase",
    color: Walk.muted,
  },
  nextRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: Walk.row,
  },
  nextKind: {
    fontFamily: FontFamily.text,
    fontSize: 11,
    fontWeight: "700",
    color: Walk.onAccent,
    backgroundColor: Walk.muted,
    borderRadius: 999,
    overflow: "hidden",
    paddingHorizontal: 8,
    paddingVertical: 1,
  },
  nextText: {
    flex: 1,
    fontFamily: FontFamily.text,
    fontSize: 13,
    color: Walk.soft,
  },
  tip: {
    marginTop: "auto",
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  tipText: {
    flex: 1,
    fontFamily: FontFamily.text,
    fontSize: 12,
    lineHeight: 17,
    color: Walk.muted,
  },
  doneTitle: {
    fontFamily: FontFamily.heading,
    fontWeight: "600",
    fontSize: 22,
    lineHeight: 28,
    color: Walk.text,
  },
  primary: {
    minHeight: 50,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 14,
    backgroundColor: Walk.accent,
  },
  primaryLabel: {
    fontFamily: FontFamily.text,
    fontSize: 15,
    fontWeight: "700",
    color: Walk.onAccent,
  },
  pressed: { opacity: 0.6 },
});
