import { Trans } from "@lingui/react/macro";
import { useMemo } from "react";

import { useLLMConnection } from "~/ai/hooks/useLLMConnection";
import { describePolisher, isLoopback } from "~/dictation/planner";
import { useConfigValues } from "~/shared/config";
import { useSTTConnection } from "~/stt/useSTTConnection";

const KEYS = [
  "dictation_stt_provider",
  "dictation_stt_model",
  "dictation_llm_provider",
  "dictation_llm_model",
  "dictation_cleanup",
  "dictation_context",
] as const;

/** Where a dictation's audio and text go, with the routes dictation actually uses. */
export function DictationWhereWordsGo() {
  const values = useConfigValues(KEYS);
  const sttOverride = useMemo(
    () =>
      values.dictation_stt_provider && values.dictation_stt_model
        ? {
            provider: values.dictation_stt_provider,
            model: values.dictation_stt_model,
          }
        : null,
    [values.dictation_stt_provider, values.dictation_stt_model],
  );
  const llmOverride = useMemo(
    () =>
      values.dictation_llm_provider && values.dictation_llm_model
        ? {
            provider: values.dictation_llm_provider,
            model: values.dictation_llm_model,
          }
        : null,
    [values.dictation_llm_provider, values.dictation_llm_model],
  );
  const stt = useSTTConnection(sttOverride);
  const llm = useLLMConnection(llmOverride).conn;
  const speechHere =
    stt.isLocalModel || (!!stt.conn && isLoopback(stt.conn.baseUrl));
  const polisher = values.dictation_cleanup
    ? describePolisher(llm?.providerId, llm?.baseUrl)
    : null;
  const speechProvider = stt.conn?.provider ?? "your provider";
  const polisherName = polisher?.label ?? "";

  return (
    <section
      aria-labelledby="dictation-where"
      className="border-border flex flex-col rounded-lg border"
    >
      <h3 id="dictation-where" className="px-4 pt-4 pb-2 text-sm font-medium">
        <Trans>Where your words go</Trans>
      </h3>
      <Route cloud={!speechHere}>
        {speechHere ? (
          <Trans>
            Speech is transcribed on this Mac. Your voice never leaves it.
          </Trans>
        ) : (
          <Trans>
            Your voice is sent to {speechProvider} to be transcribed.
          </Trans>
        )}
      </Route>
      <Route cloud={!!polisher?.cloud}>
        {!polisher ? (
          values.dictation_cleanup ? (
            <Trans>
              Cleanup is on, but no model is ready, so words go in as you said
              them.
            </Trans>
          ) : (
            <Trans>Cleanup is off. Words go in as you said them.</Trans>
          )
        ) : !polisher.cloud ? (
          <Trans>Cleanup runs on this Mac with {polisherName}.</Trans>
        ) : values.dictation_context ? (
          <Trans>
            {polisherName} gets the text you dictated, never the audio, with the
            app's writing style, your dictionary words and the nearby text it
            reads for context.
          </Trans>
        ) : (
          <Trans>
            {polisherName} gets the text you dictated, never the audio, with the
            app's writing style and your dictionary words.
          </Trans>
        )}
      </Route>
    </section>
  );
}

function Route({
  cloud,
  children,
}: {
  cloud: boolean;
  children: React.ReactNode;
}) {
  return (
    <p className="border-border flex items-start gap-3 border-t px-4 py-3 text-sm">
      <span
        className={
          cloud
            ? "mt-0.5 shrink-0 text-amber-600"
            : "text-muted-foreground mt-0.5 shrink-0"
        }
      >
        {cloud ? (
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            role="img"
            aria-label="Leaves this Mac"
          >
            <path d="M4.5 12.5h7a3 3 0 0 0 .4-5.97A4 4 0 0 0 4.3 6.1 3.2 3.2 0 0 0 4.5 12.5z" />
          </svg>
        ) : (
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            role="img"
            aria-label="Stays on this Mac"
          >
            <rect x="2.5" y="3" width="11" height="7.5" rx="1.2" />
            <path d="M1 13h14" />
          </svg>
        )}
      </span>
      <span>{children}</span>
    </p>
  );
}
