import { useId, useRef } from "react";
import type { RefObject } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { InvoiceLanguage } from "@stll/api-contract";
import { INVOICE_NOTES_MAX_LENGTH } from "@stll/api-contract/billing";
import { Button } from "@stll/ui/button";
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
type HeldNote = { type: "suggestion" } | { type: "edited"; text: string };
type Options = {
  waitingForWork: boolean;
  reason: RefObject<HTMLDivElement | null>;
  workspaceId: string;
  language: InvoiceLanguage;
  grant: InvoicePrefillGrant | undefined;
  dates: string[];
  flatFee: boolean;
  invoiceDate: string;
};

export const useInvoiceNote = ({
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
  const view = queryView(
    useQuery(
      invoiceActivityOptions(grant, { workspaceId, userId: user.id, months }),
    ),
  );
  // A failed refresh cannot change the months or discard an open editor.
  const rows = view.type === "items" ? view.items : [];
  const failed = queryViewError(view) !== undefined;
  const suggestion = invoiceNote(rows, language);
  const owner = JSON.stringify([
    workspaceId,
    user.activeOrganizationId,
    user.id,
    language,
    Boolean(grant),
  ]);
  const scope = JSON.stringify([owner, months, rows.length > 0, suggestion]);
  const [selected, setNote] = useKeyedState<Note | null>(scope, null);
  // A refusal can remove a month without the person's input. Preserve their words
  // through the next read, but only an explicit Save can add them to a new scope.
  const [held, setHeld] = useKeyedState<HeldNote | null>(
    months && view.type !== "empty" ? owner : null,
    null,
  );
  const reviewing = selected === null && held !== null;
  const needsReview = reviewing || (failed && selected !== null);
  const note =
    reviewing && rows.length > 0
      ? {
          text: suggestion,
          draft: held.type === "edited" ? held.text : suggestion,
        }
      : selected;
  const change = (next: Note | null) => {
    if (reviewing && next?.draft !== undefined) {
      setHeld({ type: "edited", text: next.draft });
      return;
    }
    setHeld(null);
    setNote(next);
  };
  const feedback =
    grant && months && (failed || (reviewing && view.type === "pending")) ? (
      <>
        {!waitingForWork && failed && needsReview && (
          <NoteSwitch
            checked
            onCheckedChange={() => {
              change(null);
              reason.current?.focus();
            }}
          />
        )}
        <QueryViewFeedback view={view} />
      </>
    ) : null;
  const editor =
    !waitingForWork && !failed && rows.length > 0 ? (
      <NoteEditor
        reason={reason}
        reviewing={reviewing}
        rows={rows}
        invoiceDate={invoiceDate}
        note={note}
        start={() => change({ text: suggestion })}
        change={change}
      />
    ) : (
      feedback
    );
  return {
    holdForRefresh: () => {
      if (selected) {
        setHeld(
          selected.text === suggestion
            ? { type: "suggestion" }
            : { type: "edited", text: selected.text },
        );
      }
    },
    text: failed ? undefined : selected?.text,
    editing: needsReview || note?.draft !== undefined,
    review: needsReview ? editor : null,
    editor: needsReview ? null : editor,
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
  rows,
  invoiceDate,
  note,
  start,
  change,
}: {
  reason: RefObject<HTMLDivElement | null>;
  reviewing: boolean;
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
  const month = format.list(
    periods.map((period) =>
      format.dateTime(plainDateEpoch(`${period}-01`), {
        month: "long",
        timeZone: "UTC",
        ...(period.slice(0, 4) === invoiceDate.slice(0, 4)
          ? {}
          : { year: "numeric" as const }),
      }),
    ),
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
            <p id={`${id}-review`} role="status">
              {a("reviewAgain")}
            </p>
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
