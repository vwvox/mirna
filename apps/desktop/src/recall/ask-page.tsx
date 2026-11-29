import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback, useEffect } from "react";

import { Lock, Sparkle } from "@anlg/ui/components/icons";
import { cn } from "@anlg/utils";

import { clockOf, usePendingQuestion } from "./api";

import { useLanguageModel } from "~/ai/hooks";
import { ChatBody } from "~/chat/components/body";
import { ChatContent } from "~/chat/components/content";
import { citedRefs, passagesOf } from "~/chat/components/message/citations";
import { useChatSessionProps } from "~/chat/components/session-props-context";
import { useChatActions } from "~/chat/store/use-chat-actions";
import type { CitedPassage } from "~/chat/tools/search-passages";
import type { AnlgUIMessage } from "~/chat/types";
import { useShell } from "~/contexts/shell";
import { useProcessingLocation } from "~/shared/processing-location";

function textOf(message: AnlgUIMessage): string {
  return message.parts
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

/** The passages the latest answer cites, or found when it cites none yet. */
function latestSources(messages: AnlgUIMessage[]): CitedPassage[] {
  const latest = [...messages]
    .reverse()
    .find((message) => message.role === "assistant");
  if (!latest) return [];
  const found = passagesOf(latest);
  const refs = citedRefs(textOf(latest));
  if (refs.length === 0) return found;
  const byRef = new Map(found.map((passage) => [passage.ref, passage]));
  const cited = refs.flatMap((ref) =>
    byRef.has(ref) ? [byRef.get(ref)!] : [],
  );
  return cited.length > 0 ? cited : found;
}

function SourceList({ sources }: { sources: CitedPassage[] }) {
  const { t, i18n } = useLingui();
  const howOf = (passage: CitedPassage) =>
    passage.matched === "meaning"
      ? t`Found by meaning`
      : passage.matched === "both"
        ? t`Found by words and meaning`
        : t`Found by words`;
  return (
    <ul className="flex flex-col gap-2">
      {sources.map((passage) => {
        const date = new Date(passage.date);
        const day = Number.isNaN(date.getTime())
          ? ""
          : date.toLocaleDateString(i18n.locale, {
              day: "numeric",
              month: "short",
            });
        return (
          <li
            key={passage.ref}
            className="bg-card border-border flex flex-col gap-0.5 rounded-[10px] border px-3 py-2.5"
          >
            <b className="text-[13px]">{passage.note || t`Untitled`}</b>
            <span className="text-muted-foreground font-mono text-xs">
              {[
                day,
                passage.speaker,
                passage.time || clockOf(passage.moment_ms),
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
            <span className="line-clamp-3 text-[13px] leading-[1.45]">
              “{passage.text}”
            </span>
            <span className="bg-mirna-moss/60 text-mirna-serra rounded-pill mt-0.5 self-start px-2 text-[11px] font-semibold">
              {howOf(passage)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** "Ask about your notes": a whole page for questions across every note. */
export function TabContentAsk() {
  const { t } = useLingui();
  const sessionProps = useChatSessionProps();
  const { chat } = useShell();
  const { groupId, setGroupId, rollbackFailedGroup } = chat;
  const model = useLanguageModel("chat");
  const location = useProcessingLocation();
  const { handleSendMessage } = useChatActions({
    chatScope: chat.scope,
    groupId,
    onGroupCreated: useCallback((id: string) => setGroupId(id), [setGroupId]),
    onGroupCreateFailed: useCallback(
      (id: string) => rollbackFailedGroup(id),
      [rollbackFailedGroup],
    ),
  });

  const ask = (question: string) => {
    if (!sessionProps) return;
    handleSendMessage(
      question,
      [{ type: "text", text: question }],
      sessionProps.sendMessage,
      sessionProps.pendingRefs,
    );
  };

  const pending = usePendingQuestion((state) => state.question);
  const clearPending = usePendingQuestion((state) => state.set);
  useEffect(() => {
    if (!pending || !sessionProps || !model) return;
    clearPending(null);
    ask(pending);
    // Once, when a question is waiting and the chat is ready.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, Boolean(sessionProps), Boolean(model)]);
  const messages = sessionProps?.messages ?? [];
  const sources = latestSources(messages);
  const answeredLocally = location.notes?.local ?? false;
  const examples = [
    t`What did my teacher explain in the last lesson?`,
    t`What did I say I'd do this week?`,
    t`What did we decide about the podcast?`,
  ];

  return (
    <div className="bg-background flex h-full min-h-0 flex-col overflow-hidden">
      <header className="border-border flex flex-wrap items-end gap-4 border-b px-9 pt-6 pb-[18px]">
        <div>
          <div className="text-muted-foreground text-[13px]">
            <Trans>Home</Trans>
          </div>
          <h1 className="font-brand mt-0.5 text-[32px] leading-[1.15] font-medium tracking-[-0.01em]">
            <Trans>Ask about your notes</Trans>
          </h1>
        </div>
        <span className="border-border bg-card rounded-pill ml-auto inline-flex h-[34px] items-center gap-2 border px-3 text-[13px] font-semibold">
          <Trans>All notes</Trans>
        </span>
      </header>

      <div
        className="flex flex-wrap items-center gap-2 px-9 pt-4"
        role="group"
        aria-label={t`Example questions`}
      >
        <span className="text-muted-foreground mr-0.5 text-xs">
          <Trans>Try:</Trans>
        </span>
        {examples.map((example) => (
          <button
            key={example}
            type="button"
            disabled={!sessionProps || !model}
            onClick={() => ask(example)}
            className={cn([
              "border-border bg-card rounded-pill h-9 border px-3.5 text-[13px] font-medium",
              "hover:border-mirna-sage disabled:opacity-50",
            ])}
          >
            {example}
          </button>
        ))}
      </div>

      <div className="flex min-h-0 flex-1 flex-wrap gap-6 overflow-y-auto px-8 pt-5 pb-6">
        <div
          className={cn([
            "flex min-h-0 min-w-0 flex-[999_1_460px] flex-col gap-3",
            // The answer reads as a card, the question as a bubble.
            "[&_[data-bubble=assistant]]:bg-card [&_[data-bubble=assistant]]:border-border [&_[data-bubble=assistant]]:rounded-2xl [&_[data-bubble=assistant]]:border [&_[data-bubble=assistant]]:px-[22px] [&_[data-bubble=assistant]]:py-4 [&_[data-bubble=assistant]]:text-[15px]",
            "[&_[data-bubble=user]]:bg-mirna-moss [&_[data-bubble=user]]:text-mirna-serra [&_[data-bubble=user]]:rounded-[16px_16px_4px_16px] [&_[data-bubble=user]]:px-4 [&_[data-bubble=user]]:py-3 [&_[data-bubble=user]]:text-[15px]",
          ])}
        >
          {sessionProps ? (
            <ChatContent
              {...sessionProps}
              layout="right-panel"
              model={model}
              handleSendMessage={handleSendMessage}
            >
              {sessionProps.messages.length === 0 ? (
                // The Try questions above take the empty chat's place.
                <div className="min-h-0 flex-1" />
              ) : (
                <ChatBody
                  messages={sessionProps.messages}
                  status={sessionProps.status}
                  error={sessionProps.error}
                  onReload={sessionProps.regenerate}
                  isModelConfigured={!!model}
                  hasContext={false}
                  isLiveMeeting={false}
                  hasSummary={false}
                  onSendMessage={(content, parts) =>
                    handleSendMessage(
                      content,
                      parts,
                      sessionProps.sendMessage,
                      sessionProps.pendingRefs,
                    )
                  }
                />
              )}
            </ChatContent>
          ) : null}
          <p className="text-muted-foreground flex items-start gap-2.5 px-1 text-xs leading-[1.5]">
            <Lock size={16} className="text-mirna-serra mt-px shrink-0" />
            <span>
              {answeredLocally ? (
                <Trans>
                  Searched and answered on this Mac. Nothing left it.
                </Trans>
              ) : (
                <Trans>
                  Searched on this Mac. Sent to{" "}
                  {location.notes?.label ?? t`your AI`}: your question and the
                  passages it found, never whole transcripts or audio.
                </Trans>
              )}
            </span>
          </p>
        </div>

        <aside className="flex min-h-0 flex-[1_1_260px] flex-col gap-3 overflow-y-auto">
          <section className="bg-muted border-border flex flex-col gap-2.5 rounded-[14px] border p-4">
            <h3 className="text-muted-foreground text-xs font-semibold tracking-[0.06em] uppercase">
              <Trans>Where this came from</Trans>
            </h3>
            {sources.length > 0 ? (
              <SourceList sources={sources} />
            ) : (
              <p className="text-muted-foreground text-xs leading-[1.5]">
                <Trans>
                  The passages an answer rests on show here, each with its note
                  and moment.
                </Trans>
              </p>
            )}
          </section>
          <section className="bg-muted border-border flex flex-col gap-2.5 rounded-[14px] border p-4">
            <h3 className="text-muted-foreground flex items-center gap-1.5 text-xs font-semibold tracking-[0.06em] uppercase">
              <Sparkle size={12} />
              <Trans>How it answers</Trans>
            </h3>
            <p className="text-muted-foreground text-xs leading-[1.5]">
              <Trans>
                Mirna searches every transcript, note and summary on this Mac,
                by words and by meaning. Only the best few passages go to the
                AI, never whole transcripts. Every point in the answer keeps the
                moment it came from, so you can hear it before you trust it.
              </Trans>
            </p>
          </section>
        </aside>
      </div>
    </div>
  );
}
