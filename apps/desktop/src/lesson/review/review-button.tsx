import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import { DeviceMobile, Laptop, Play } from "@anlg/ui/components/icons";
import { Button } from "@anlg/ui/components/ui/button";
import { Spinner } from "@anlg/ui/components/ui/spinner";

import { useLessonDocument } from "../documents";
import { useLessonSheet } from "../queries";
import { parseLessonPractice } from "../schema";
import { requestReviewPlan, useReviewPlanStatus } from "./auto";
import { useReviewPlanQuery } from "./document";
import { loadEarlierWords, withEarlierWords } from "./earlier";
import { ReviewPlayer } from "./review-player";
import {
  piecesFor,
  type ReviewLength,
  type ReviewPlanDocument,
} from "./types";

import { useLanguageModel } from "~/ai/hooks";

/** The study sheet's Review button: 5 minutes, or 10, full window. */
export function ReviewButton({
  sessionId,
  title,
}: {
  sessionId: string;
  title: string;
}) {
  const { t } = useLingui();
  const sheet = useLessonSheet(sessionId);
  const { data: document, isLoading: planLoading } =
    useReviewPlanQuery(sessionId);
  const writing = useReviewPlanStatus((state) =>
    Boolean(state.bySession[sessionId]),
  );
  const model = useLanguageModel("enhance");
  // Earlier lessons' words due again, for the end of the 10 minutes.
  const earlier = useQuery({
    queryKey: ["lesson-review-earlier", sessionId],
    queryFn: () => loadEarlierWords(sessionId),
    enabled: Boolean(document),
  });
  const withEarlier = useMemo(
    () =>
      document && earlier.data
        ? { ...document, plan: withEarlierWords(document.plan, earlier.data) }
        : document,
    [document, earlier.data],
  );
  // What is played stays as it was when the review started.
  const [playing, setPlaying] = useState<{
    length: ReviewLength;
    extra: boolean;
    document: ReviewPlanDocument;
  } | null>(null);
  const hasSheet = Boolean(sheet);
  const hasPlan = Boolean(document);
  const play = (length: ReviewLength) => {
    if (withEarlier) setPlaying({ length, extra: false, document: withEarlier });
  };

  // Lessons written up before reviews get theirs the first time they're
  // opened. Only once the stored plan has loaded: asking while it loads would
  // remake a plan that is there, with an AI call, whenever its inputs changed.
  useEffect(() => {
    if (hasSheet && !planLoading && !hasPlan) {
      void requestReviewPlan(sessionId, model);
    }
  }, [hasPlan, hasSheet, model, planLoading, sessionId]);

  if (!sheet) return null;
  const short = withEarlier ? piecesFor(withEarlier.plan, 5) : [];
  const long = withEarlier?.plan.pieces ?? [];

  return (
    <>
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          onClick={() => play(5)}
          disabled={short.length === 0}
          title={
            short.length === 0
              ? t`Nothing to review in this lesson yet`
              : t`A 5-minute review of this lesson`
          }
        >
          {!document && writing ? (
            <Spinner className="size-3.5" />
          ) : (
            <Play className="size-3.5" weight="bold" />
          )}
          <Trans>Review · 5 min</Trans>
        </Button>
        {long.length > short.length ? (
          <Button size="sm" variant="outline" onClick={() => play(10)}>
            <Trans>10 min</Trans>
          </Button>
        ) : null}
      </div>
      {playing ? (
        <ReviewPlayer
          key={`${playing.length}:${playing.extra}`}
          sessionId={sessionId}
          title={title}
          document={playing.document}
          length={playing.length}
          extra={playing.extra}
          onMore={() =>
            setPlaying((current) =>
              current && { ...current, length: 5, extra: true },
            )
          }
          onClose={() => {
            setPlaying(null);
            void earlier.refetch();
          }}
        />
      ) : null}
    </>
  );
}

/** The last review, wherever it was played, for the sheet's header. */
export function LastReview({ sessionId }: { sessionId: string }) {
  const practice = useLessonDocument(
    sessionId,
    "lesson_practice",
    parseLessonPractice,
  );
  const reviews = practice?.reviews ?? [];
  const last = reviews[reviews.length - 1];
  if (!last) return null;
  const when = new Date(last.endedAt);
  const date = Number.isNaN(when.getTime())
    ? ""
    : when.toLocaleString(undefined, {
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
  const right = last.right;
  const total = last.total;
  return (
    <span className="inline-flex items-center gap-1.5">
      {last.device === "phone" ? (
        <DeviceMobile className="size-3.5" />
      ) : (
        <Laptop className="size-3.5" />
      )}
      {last.device === "phone" ? (
        <Trans>
          Reviewed on the phone {date}, {right} of {total} right
        </Trans>
      ) : (
        <Trans>
          Reviewed {date}, {right} of {total} right
        </Trans>
      )}
    </span>
  );
}
