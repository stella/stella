import { useId, useRef } from "react";
import type { RefObject } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { InvoiceLanguage } from "@stll/api-contract";
import { INVOICE_NOTES_MAX_LENGTH } from "@stll/api-contract/billing";
import { Button } from "@stll/ui/button";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { useKeyedState, useMountEffect } from "@stll/ui/effects";
import { LockIcon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import { Switch } from "@stll/ui/switch";
import { Textarea } from "@stll/ui/textarea";

import { plainDateEpoch } from "@/components/billing/format-plain-date";
import { invoiceNote } from "@/components/billing/invoice-ai-note.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import type { InvoicePrefillGrant } from "@/lib/organization/permissions/permission-grant";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { invoiceActivityOptions } from "@/lib/workspaces/queries/invoices";
import type { InvoiceActivity } from "@/lib/workspaces/queries/invoices";

type Note = { text: string; draft?: string };
type Choice =
  | { type: "chosen"; months: string; suggestion: string; note: Note }
  | { type: "review"; draft: string };

function draftForReview(choice: Choice, suggestion: string) {
  if (choice.type === "review") {
    return choice.draft;
  }
  const { text, draft } = choice.note;
  return draft ?? (text === choice.suggestion ? suggestion : text);
}

type ChoiceOptions = {
  owner: string;
  months: string;
  suggestion: string;
  hasScope: boolean;
};

function useNoteChoice({ owner, months, suggestion, hasScope }: ChoiceOptions) {
  // A same-month refetch keeps the edit. Only a deliberate change or a
  // billing refusal can carry it to another period for review.
  const [picked, setPicked] = useKeyedState<Choice | null>(
    JSON.stringify([owner, months]),
    null,
  );
  const [carried, setCarried] = useKeyedState<Choice | null>(owner, null);
  const current = hasScope ? (picked ?? carried) : null;
  const selected =
    current?.type === "chosen" &&
    current.months === months &&
    current.suggestion === suggestion
      ? current.note
      : null;
  const reviewing = current !== null && selected === null;
  const note = reviewing
    ? {
        text: suggestion,
        draft: draftForReview(current, suggestion),
      }
    : selected;
  const change = (next: Note | null) => {
    setCarried(null);
    if (!next) {
      setPicked(null);
    } else if (reviewing && next.draft !== undefined) {
      setPicked({ type: "review", draft: next.draft });
    } else {
      setPicked({ type: "chosen", months, suggestion, note: next });
    }
  };
  return {
    note,
    change,
    reviewing,
    remember: () => {
      if (current) {
        setCarried(current);
      }
    },
  };
}

type Options = {
  placement: "inline" | "notice";
  waitingForWork: boolean;
  reason: RefObject<HTMLDivElement | null>;
  workspaceId: string;
  language: InvoiceLanguage;
  grant: InvoicePrefillGrant | undefined;
  dates: string[];
  flatFee: boolean;
  invoiceDate: string;
};

function useNoteActivity({
  grant,
  workspaceId,
  userId,
  months,
}: Pick<Options, "grant" | "workspaceId"> & {
  userId: string;
  months: string;
}) {
  const activity = useQuery(
    invoiceActivityOptions(grant, { workspaceId, userId, months }),
  );
  const t = useTranslations();
  const view = queryView(activity);
  const rows = view.type === "items" ? view.items : [];
  const disconnected = activity.fetchStatus === "paused";
  const failed = disconnected || queryViewError(view) !== undefined;
  const reading =
    activity.fetchStatus === "fetching" ||
    (view.type === "pending" && !disconnected);

  const feedback = disconnected ? (
    <QueryViewFeedback
      message={t("common.networkError")}
      view={{
        type: "error",
        error: activity.error,
        retry: activity.refetch,
      }}
    />
  ) : (
    <QueryViewFeedback view={reading ? { type: "pending" } : view} />
  );
  const enabled = grant !== undefined && months.length > 0;
  const blocked = failed || reading;
  return {
    rows,
    failed,
    blocked,
    feedback,
    hasScope: enabled && (view.type !== "empty" || blocked),
  };
}

export const useInvoiceNote = ({
  placement,
  waitingForWork,
  reason,
  workspaceId,
  language,
  grant,
  dates,
  flatFee,
  invoiceDate,
}: Options) => {
  const user = useAuthenticatedUser();
  const workDates = flatFee && dates.length === 0 ? [invoiceDate] : dates;
  const months = [...new Set(workDates.map((date) => date.slice(0, 7)))]
    .toSorted()
    .join(",");
  const {
    rows,
    failed,
    blocked,
    feedback: activityFeedback,
    hasScope,
  } = useNoteActivity({ grant, workspaceId, userId: user.id, months });
  const suggestion = invoiceNote(rows, language);
  const owner = JSON.stringify([
    workspaceId,
    user.activeOrganizationId,
    user.id,
    language,
    Boolean(grant),
  ]);
  const { note, change, reviewing, remember } = useNoteChoice({
    owner,
    months,
    suggestion,
    hasScope,
  });
  const paused = note !== null && blocked;
  const feedback =
    hasScope && (failed || paused) ? (
      <>
        {!waitingForWork && failed && note !== null && (
          <NoteSwitch
            checked
            onCheckedChange={() => {
              change(null);
              reason.current?.focus();
            }}
          />
        )}
        {activityFeedback}
      </>
    ) : null;
  const editor =
    hasScope && !waitingForWork && !blocked ? (
      <NoteEditor
        reason={reason}
        reviewing={reviewing}
        rows={rows}
        months={months}
        invoiceDate={invoiceDate}
        note={note}
        start={() => change({ text: suggestion })}
        change={change}
      />
    ) : (
      feedback
    );
  const lead = (reviewing || paused) && placement === "notice";
  return {
    remember,
    text: paused || reviewing ? undefined : note?.text,
    editing: paused || reviewing || note?.draft !== undefined,
    review: lead ? editor : null,
    editor: lead ? null : editor,
  };
};

const NoteSwitch = ({
  checked,
  onCheckedChange,
}: {
  checked: boolean;
  onCheckedChange: (on: boolean) => void;
}) => {
  const id = useId();
  const t = useTranslations("billing.invoiceComposer.aiNote");
  return (
    <div className="flex items-center justify-between gap-3">
      <Label htmlFor={id}>{t("title")}</Label>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  );
};

const NoteEditor = ({
  reason,
  reviewing,
  months,
  rows,
  invoiceDate,
  note,
  start,
  change,
}: {
  reason: RefObject<HTMLDivElement | null>;
  reviewing: boolean;
  months: string;
  rows: InvoiceActivity;
  invoiceDate: string;
  note: Note | null;
  start: () => void;
  change: (value: Note | null) => void;
}) => {
  const t = useTranslations();
  const a = useTranslations("billing.invoiceComposer.aiNote");
  const format = useFormatter();
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  useMountEffect(() => {
    if (reviewing && document.activeElement === reason.current) {
      field.current?.focus();
    }
  });
  const labels = {
    doc_review: t("workspaces.overview.activity.targets.documentReview"),
    case_law: a("research"),
    chat: a("chat"),
    anonymise: a("anonymization"),
    background: a("background"),
    subagent: a("assistant"),
    transcription: a("transcription"),
  };
  const counts = new Map<InvoiceActivity[number]["purpose"], number>();
  for (const row of rows) {
    counts.set(row.purpose, (counts.get(row.purpose) ?? 0) + row.uses);
  }
  const details = format.list(
    [...counts]
      .toSorted((left, right) => right[1] - left[1])
      .map(([kind, count]) => a("count", { kind: labels[kind], count })),
    { type: "unit", style: "short" },
  );
  const periods = [...new Set(rows.map((row) => row.month))];
  const monthName = (period: string, contextYear?: string) =>
    format.dateTime(plainDateEpoch(`${period}-01`), {
      month: "long",
      timeZone: "UTC",
      ...(period.slice(0, 4) === contextYear
        ? {}
        : { year: "numeric" as const }),
    });
  const month = format.list(
    periods.map((period) => monthName(period, invoiceDate.slice(0, 4))),
  );
  const edited = note?.draft?.trim();
  return (
    <div className="space-y-3 border-t px-1 pt-4">
      <NoteSwitch
        checked={note !== null}
        onCheckedChange={(on) => {
          if (on) {
            start();
          } else {
            change(null);
          }
        }}
      />
      <p className="text-muted-foreground flex items-start gap-2 text-sm leading-5">
        <LockIcon className="mt-0.5 size-4 shrink-0" />
        {a("privateLine", { details, month })}
      </p>
      {note && note.draft !== undefined && (
        <div className="space-y-2">
          {reviewing && (
            <div className="space-y-1" id={`${id}-review`} role="status">
              <p>{a("reviewAgain")}</p>
              <DetailsGrid variant="list" orientation="auto">
                <DetailsItem label={t("billing.timeReport.period")}>
                  {format.list(
                    months.split(",").map((period) => monthName(period)),
                  )}
                </DetailsItem>
              </DetailsGrid>
            </div>
          )}
          <Textarea
            ref={field}
            aria-describedby={reviewing ? `${id}-review` : undefined}
            aria-label={a("title")}
            maxLength={INVOICE_NOTES_MAX_LENGTH}
            value={note.draft}
            onChange={(event) => change({ ...note, draft: event.target.value })}
          />
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => change(reviewing ? null : { text: note.text })}
            >
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              disabled={!edited}
              disabledReason={a("title")}
              onClick={() => {
                if (edited) {
                  change({ text: edited });
                }
              }}
            >
              {t("common.save")}
            </Button>
          </div>
        </div>
      )}
      {note && note.draft === undefined && (
        <div className="flex items-start gap-3">
          <p
            dir="auto"
            className="min-w-0 flex-1 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap"
          >
            {note.text}
          </p>
          <Button
            variant="ghost"
            size="sm"
            className="-mt-1"
            onClick={() => change({ ...note, draft: note.text })}
          >
            {t("common.edit")}
          </Button>
        </div>
      )}
    </div>
  );
};
