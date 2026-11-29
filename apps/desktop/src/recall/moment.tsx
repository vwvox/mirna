import { useEffect } from "react";

import { useMomentRequest } from "./api";

import { useAudioPlayer } from "~/audio-player";

/**
 * Inside a note: when search or chat asked to open it at a moment, plays
 * that stretch once the recording is ready, which also brings the
 * transcript there.
 */
export function MomentSeeker({
  sessionId,
  audioReady,
}: {
  sessionId: string;
  audioReady: boolean;
}) {
  const request = useMomentRequest((state) => state.request);
  const clear = useMomentRequest((state) => state.set);
  const { playRange, wavesurfer } = useAudioPlayer();

  useEffect(() => {
    if (!request || request.sessionId !== sessionId || !audioReady) return;
    // The waveform loads the recording; wait for it.
    if (!wavesurfer) return;
    clear(null);
    playRange(request.startMs / 1000, request.endMs / 1000);
  }, [request, sessionId, audioReady, wavesurfer, playRange, clear]);

  return null;
}
