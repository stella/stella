import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  SIGNAL_KIND,
  SIGNAL_STATUS,
  SUGGESTION_KIND,
} from "@stll/api-contract/signals";
import type { SignalSuggestion } from "@stll/api-contract/signals";
import type { HandlerExceptionScope } from "@stll/errors";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { AlarmClockIcon, MessageSquareIcon, XIcon } from "@stll/ui/icons";
import { KanbanCardShell } from "@stll/ui/kanban";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuTrigger,
} from "@stll/ui/menu";
import {
  Popover,
  PopoverPanel,
  PopoverPopup,
  PopoverTrigger,
} from "@stll/ui/popover";
import { ReviewDecisionActions } from "@stll/ui/review-decision-actions";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  type ClientSignalAcceptanceResult,
  openSignalChat,
  openSignalEvidence,
  useIdempotentSignalActions,
} from "@/components/inbox/signal-actions";
import { MatterRef } from "@/components/matter-ref";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import Tooltip from "@/components/tooltip";
import {
  LawChangeSummary,
  OpenAffectedSkill,
} from "@/features/inbox/components/law-change";
import {
  ORIGIN_LABEL_KEY,
  scoutLabelKey,
  SEVERITY_DOT_CLASS,
  SEVERITY_LABEL_KEY,
  SUGGESTION_LABEL_KEY,
} from "@/features/inbox/signal-presentation";
import { usePermissions } from "@/hooks/use-permissions";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { snoozeUntil } from "@/lib/inbox/inbox.logic";
import { inboxKeys } from "@/lib/inbox/queries";
import type { InboxSignal } from "@/lib/inbox/queries";
import type { ActionDescriptor } from "@/lib/organization/feature-access/action-capabilities.logic";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { organizationOptions } from "@/lib/organization/queries";
import { queryView } from "@/lib/query-view.logic";
import { formatFullTimestamp, formatRelativeTime } from "@/lib/relative-time";
import { useQueryViewError } from "@/lib/use-query-view";
import { useCreateMatterStore } from "@/lib/workspaces/create-matter-store";
import { entityViewKeys } from "@/lib/workspaces/queries/entity-views";
import { myWorkKeys } from "@/lib/workspaces/queries/my-work";

const ERROR_CAPTURE = {
  run: {
    fingerprintKey: "SignalCard.run:failure",
    scope: { type: "handler", handlerId: "SignalCard.run:failure" },
  },
} as const;

type SignalCardProps = {
  signal: InboxSignal;
  organizationId: string;
  presentation?: "card" | "actions";
  onChanged?: () => Promise<void>;
};

type RunSignalOptions = {
  scope: HandlerExceptionScope;
  successMessage: string | null;
  invalidateMyWork?: boolean;
};

type ReadBackOptions = { invalidateMyWork: boolean };

const ASK_ACTION = {
  capability: "ai",
  actionKind: "chat.send",
} as const satisfies ActionDescriptor;

export const SignalCard = ({
  signal,
  organizationId,
  presentation = "card",
  onChanged,
}: SignalCardProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const analytics = useAnalytics();
  const canResolve = usePermissions({ signal: ["resolve"] });
  const canChat = usePermissions({ chat: ["create"] });
  const queryClient = useQueryClient();
  const userId = useAuthenticatedUser().id;
  // A list drops and mounts its cards again while a decision is on its way.
  const decisionKey = [
    ...inboxKeys.all(organizationId, userId),
    "decideSignal",
    signal.id,
  ];
  const signalActions = useIdempotentSignalActions(decisionKey);
  const { run: decideOnce, pending: busy } = useSharedFlight(decisionKey);
  const isOpen =
    signal.status === SIGNAL_STATUS.NEW ||
    signal.status === SIGNAL_STATUS.SNOOZED;

  const readSignalsBack = async ({ invalidateMyWork }: ReadBackOptions) => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: inboxKeys.all(organizationId, userId),
      }),
      // Signals are rows of the shared views window.
      queryClient.invalidateQueries({
        queryKey: entityViewKeys.all(organizationId, userId),
      }),
      ...(invalidateMyWork
        ? [queryClient.invalidateQueries({ queryKey: myWorkKeys.all })]
        : []),
    ]);
    await onChanged?.();
  };

  const decide = async (
    operation: () => Promise<Result<unknown, unknown>>,
    { scope, successMessage, invalidateMyWork = false }: RunSignalOptions,
  ) => {
    const result = await operation();
    if (Result.isError(result)) {
      analytics.captureError(result.error, { ...ERROR_CAPTURE.run, scope });
      notifyUserError(result.error, t("common.unexpectedError"));
      // A refusal can mean that the signal moved on, a lost reply that it was
      // decided, and a decision of two steps can have stored its first.
      await readSignalsBack({ invalidateMyWork });
      return false;
    }
    if (successMessage !== null) {
      stellaToast.add({ title: successMessage, type: "success" });
    }
    await readSignalsBack({ invalidateMyWork });
    return true;
  };

  const run = async (...decision: Parameters<typeof decide>) =>
    (await decideOnce(async () => await decide(...decision))) ?? false;

  const mutationArgs = { signalId: signal.id };

  const openEvidence = () => openSignalEvidence(signal);

  const askAboutThis = () => {
    openSignalChat(
      signal,
      t("inbox.askPrompt", { title: signal.title, summary: signal.summary }),
    );
  };

  const accept = async (
    suggestionKind: SignalSuggestion["kind"],
    result?: ClientSignalAcceptanceResult,
  ) =>
    await run(
      async () =>
        await signalActions.acceptSignal({
          ...mutationArgs,
          suggestionKind,
          ...(result ? { result } : {}),
        }),
      {
        scope: { type: "handler", handlerId: `inbox.accept.${suggestionKind}` },
        successMessage: t("inspector.review.decisions.accepted"),
        invalidateMyWork: true,
      },
    );

  const assign = async (assigneeUserId: string) =>
    await run(
      async () =>
        await signalActions.assignAndAcceptSignal({
          ...mutationArgs,
          assigneeUserId,
        }),
      {
        scope: { type: "handler", handlerId: "inbox.assign" },
        successMessage: t("inspector.review.decisions.accepted"),
      },
    );

  const dismiss = async (reason: string | null) =>
    await run(
      async () =>
        await signalActions.dismissSignal({ ...mutationArgs, reason }),
      {
        scope: { type: "handler", handlerId: "inbox.dismiss" },
        successMessage: null,
      },
    );

  const snooze = async (period: "tomorrow" | "next-week") =>
    await run(
      async () =>
        await signalActions.snoozeSignal({
          ...mutationArgs,
          until: snoozeUntil(period),
        }),
      {
        scope: { type: "handler", handlerId: `inbox.snooze.${period}` },
        successMessage: null,
      },
    );

  const scoutKey = scoutLabelKey(signal.scoutKey);
  const taskSuggestion = signal.suggestions.find(
    (suggestion) =>
      suggestion.kind === SUGGESTION_KIND.CREATE_TASK ||
      suggestion.kind === SUGGESTION_KIND.CREATE_DEADLINE,
  );

  const lawChange =
    signal.evidence.kind === SIGNAL_KIND.LAW_CHANGE ? signal.evidence : null;
  const actions = isOpen && (lawChange !== null || canResolve || canChat) && (
    <div className="flex flex-wrap items-center gap-1.5">
      {lawChange !== null && <OpenAffectedSkill evidence={lawChange} />}
      {canResolve && taskSuggestion && (
        <ReviewDecisionActions
          applyingReason={t("docxReview.applyingReviewDecision")}
          state={busy ? "applying" : "pending"}
          acceptLabel={t("common.accept")}
          rejectLabel={t("docxReview.reject")}
          acceptTooltip={t(SUGGESTION_LABEL_KEY[taskSuggestion.kind])}
          onAccept={() => {
            detached(accept(taskSuggestion.kind), "inbox.accept-proposal");
          }}
          onReject={() => {
            detached(dismiss(null), "inbox.refuse-proposal");
          }}
        />
      )}
      {canResolve &&
        !taskSuggestion &&
        signal.suggestions.map((suggestion) => (
          <SuggestionButton
            disabled={busy}
            key={suggestion.kind}
            onAccept={accept}
            onAssign={assign}
            onOpenChat={(prompt) => openSignalChat(signal, prompt)}
            organizationId={organizationId}
            suggestion={suggestion}
          />
        ))}
      <span className="flex-1" />
      {canChat && (
        <CapabilityAction action={ASK_ACTION} surface="control">
          {(capabilityProps) => (
            <Button
              onClick={askAboutThis}
              size="sm"
              variant="muted"
              {...capabilityProps}
            >
              <MessageSquareIcon />
              {t("inbox.ask")}
            </Button>
          )}
        </CapabilityAction>
      )}
      {canResolve && (
        <>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  aria-label={t("inbox.snooze")}
                  disabled={busy}
                  disabledReason={t("docxReview.applyingReviewDecision")}
                  size="sm"
                  tooltip={t("inbox.snooze")}
                  variant="muted"
                />
              }
            >
              <AlarmClockIcon />
            </MenuTrigger>
            <MenuPopup>
              <MenuGroup>
                <MenuGroupLabel>{t("inbox.snooze")}</MenuGroupLabel>
                <MenuItem
                  onClick={() => detached(snooze("tomorrow"), "inbox.snooze")}
                >
                  {t("inbox.snoozeTomorrow")}
                </MenuItem>
                <MenuItem
                  onClick={() => detached(snooze("next-week"), "inbox.snooze")}
                >
                  {t("inbox.snoozeNextWeek")}
                </MenuItem>
              </MenuGroup>
            </MenuPopup>
          </Menu>
          {!taskSuggestion && (
            <DismissPopover disabled={busy} onDismiss={dismiss} />
          )}
        </>
      )}
    </div>
  );

  if (presentation === "actions") {
    return actions;
  }

  return (
    <KanbanCardShell
      appearance={isOpen && taskSuggestion ? "proposal" : "standard"}
      className={cn(
        "text-card-foreground flex min-w-0 flex-col gap-3",
        busy && "opacity-60",
      )}
    >
      <div className="flex items-start gap-2">
        <SignalSeverityDot signal={signal} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Button onClick={openEvidence} variant="plain">
            <span className="text-sm leading-5 font-medium text-balance wrap-anywhere hover:underline">
              <UserText>{signal.title}</UserText>
            </span>
          </Button>
          <TruncatedText
            className="text-muted-foreground text-xs leading-5 text-pretty wrap-anywhere"
            lines={3}
            render={<UserText as="p" />}
          >
            {lawChange === null ? (
              signal.summary
            ) : (
              <LawChangeSummary evidence={lawChange} />
            )}
          </TruncatedText>
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <OriginChip
              createdByUserId={signal.createdByUserId}
              label={t(ORIGIN_LABEL_KEY[signal.origin])}
              organizationId={organizationId}
              origin={signal.origin}
              scoutLabel={scoutKey === null ? null : t(scoutKey)}
            />
            {signal.workspaceId !== null && signal.workspaceName !== null && (
              <>
                <span aria-hidden>·</span>
                <MatterRef
                  className="hover:text-foreground underline-offset-2 hover:underline"
                  matter={{
                    id: signal.workspaceId,
                    name: signal.workspaceName,
                    color: signal.workspaceColor,
                  }}
                />
              </>
            )}
            <span aria-hidden>·</span>
            <Tooltip
              content={formatFullTimestamp(signal.createdAt)}
              render={<time dateTime={signal.createdAt} />}
            >
              {formatRelativeTime(signal.createdAt)}
            </Tooltip>
            {signal.status === SIGNAL_STATUS.SNOOZED &&
              signal.snoozedUntil !== null && (
                <>
                  <span aria-hidden>·</span>
                  <span>
                    {t("inbox.snoozedUntil", {
                      date: format.dateTime(new Date(signal.snoozedUntil), {
                        dateStyle: "medium",
                      }),
                    })}
                  </span>
                </>
              )}
            {signal.status === SIGNAL_STATUS.ACCEPTED && (
              <>
                <span aria-hidden>·</span>
                <span>{t("inspector.review.decisions.accepted")}</span>
              </>
            )}
            {signal.status === SIGNAL_STATUS.DISMISSED && (
              <>
                <span aria-hidden>·</span>
                <span>{t("inspector.review.decisions.dismissed")}</span>
              </>
            )}
          </div>
        </div>
      </div>

      {actions}
    </KanbanCardShell>
  );
};

type OriginChipProps = {
  origin: InboxSignal["origin"];
  label: string;
  scoutLabel: string | null;
  createdByUserId: string | null;
  organizationId: string;
};

const OriginChip = ({
  origin,
  label,
  scoutLabel,
  createdByUserId,
  organizationId,
}: OriginChipProps) => {
  const organizationQuery = useQuery({
    ...organizationOptions(organizationId),
    enabled: origin === "manual" && createdByUserId !== null,
  });
  const organizationView = queryView(organizationQuery);
  useQueryViewError(organizationView, "OriginChip:query");
  const organization =
    organizationView.type === "items" ? organizationView.items : undefined;
  const author =
    origin === "manual" && createdByUserId !== null
      ? organization?.members.find((m) => m.userId === createdByUserId)?.user
          .name
      : undefined;

  return (
    <span className="bg-muted text-foreground-muted inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5">
      <span>{label}</span>
      {author !== undefined && (
        <span>
          · <UserText>{author}</UserText>
        </span>
      )}
      {origin === "source" && scoutLabel !== null && (
        <span>· {scoutLabel}</span>
      )}
    </span>
  );
};

type SuggestionButtonProps = {
  suggestion: SignalSuggestion;
  organizationId: string;
  disabled: boolean;
  onAccept: (
    kind: SignalSuggestion["kind"],
    result?: ClientSignalAcceptanceResult,
  ) => Promise<boolean>;
  onAssign: (assigneeUserId: string) => Promise<boolean>;
  onOpenChat: (prompt: string) => void;
};

const SuggestionButton = ({
  suggestion,
  organizationId,
  disabled,
  onAccept,
  onAssign,
  onOpenChat,
}: SuggestionButtonProps) => {
  const t = useTranslations();
  const label = t(SUGGESTION_LABEL_KEY[suggestion.kind]);
  const openCreateMatter = useCreateMatterStore((s) => s.openDialog);

  switch (suggestion.kind) {
    case SUGGESTION_KIND.CREATE_TASK:
    case SUGGESTION_KIND.CREATE_DEADLINE:
      return (
        <Button
          disabled={disabled}
          disabledReason={t("docxReview.applyingReviewDecision")}
          onClick={() => {
            detached(onAccept(suggestion.kind), "inbox.accept");
          }}
          size="sm"
          variant="outline"
        >
          {label}
        </Button>
      );
    case SUGGESTION_KIND.ASSIGN:
      return (
        <AssignMenu
          disabled={disabled}
          label={label}
          onAssign={onAssign}
          organizationId={organizationId}
        />
      );
    case SUGGESTION_KIND.PROMOTE_TO_WORKSPACE:
      return (
        <Button
          disabled={disabled}
          disabledReason={t("docxReview.applyingReviewDecision")}
          onClick={(event) => {
            openCreateMatter({
              opener: event.currentTarget,
              onCreated: async (workspaceId) => {
                await onAccept(suggestion.kind, {
                  type: "workspace",
                  workspaceId,
                });
              },
            });
          }}
          size="sm"
          variant="outline"
        >
          {label}
        </Button>
      );
    case SUGGESTION_KIND.OPEN_CHAT:
      return (
        <CapabilityAction action={ASK_ACTION} surface="control">
          {(capabilityProps) => (
            <Button
              disabled={disabled}
              disabledReason={t("docxReview.applyingReviewDecision")}
              onClick={() => {
                onOpenChat(suggestion.prompt);
                detached(onAccept(suggestion.kind), "inbox.accept");
              }}
              size="sm"
              variant="outline"
              {...capabilityProps}
            >
              {label}
            </Button>
          )}
        </CapabilityAction>
      );
    default: {
      suggestion satisfies never;
      return panic(`Unhandled suggestion: ${String(suggestion)}`);
    }
  }
};

type AssignMenuProps = {
  label: string;
  disabled: boolean;
  organizationId: string;
  onAssign: (assigneeUserId: string) => Promise<boolean>;
};

const AssignMenu = ({
  label,
  disabled,
  organizationId,
  onAssign,
}: AssignMenuProps) => {
  const t = useTranslations();
  const organizationQuery = useQuery(organizationOptions(organizationId));
  const organizationView = queryView(organizationQuery);
  useQueryViewError(organizationView, "AssignMenu:query");
  const organization =
    organizationView.type === "items" ? organizationView.items : undefined;
  const members = organization ? organization.members : [];
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            disabled={disabled}
            disabledReason={t("docxReview.applyingReviewDecision")}
            size="sm"
            variant="outline"
          />
        }
      >
        {label}
      </MenuTrigger>
      <MenuPopup>
        <QueryViewFeedback view={organizationView} />
        <MenuGroup>
          <MenuGroupLabel>{t("inbox.assignTo")}</MenuGroupLabel>
          {members.map((member) => (
            <MenuItem
              key={member.userId}
              onClick={() => {
                detached(onAssign(member.userId), "inbox.assign");
              }}
            >
              <UserText>{member.user.name}</UserText>
            </MenuItem>
          ))}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
};

type DismissPopoverProps = {
  disabled: boolean;
  onDismiss: (reason: string | null) => Promise<boolean>;
};

const DismissPopover = ({ disabled, onDismiss }: DismissPopoverProps) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        render={
          <Button
            aria-label={t("common.dismiss")}
            disabled={disabled}
            disabledReason={t("docxReview.applyingReviewDecision")}
            size="sm"
            tooltip={t("common.dismiss")}
            variant="muted"
          />
        }
      >
        <XIcon />
      </PopoverTrigger>
      <PopoverPopup className="w-72">
        <PopoverPanel className="flex flex-col gap-2">
          <Textarea
            aria-label={t("inbox.dismissReason")}
            onChange={(event) => setReason(event.target.value)}
            placeholder={t("inbox.dismissReason")}
            rows={2}
            value={reason}
          />
          <div className="flex justify-end gap-1">
            <Button onClick={() => setOpen(false)} size="sm" variant="ghost">
              {t("common.cancel")}
            </Button>
            <Button
              onClick={() => {
                detached(
                  (async () => {
                    const trimmed = reason.trim();
                    const ok = await onDismiss(trimmed === "" ? null : trimmed);
                    if (ok) {
                      setOpen(false);
                      setReason("");
                    }
                  })(),
                  "inbox.dismiss",
                );
              }}
              size="sm"
            >
              {t("common.dismiss")}
            </Button>
          </div>
        </PopoverPanel>
      </PopoverPopup>
    </Popover>
  );
};

const SignalSeverityDot = ({ signal }: { signal: InboxSignal }) => {
  const t = useTranslations();
  return (
    <span
      aria-label={t(SEVERITY_LABEL_KEY[signal.severity])}
      className={cn(
        "mt-1.5 size-2 shrink-0 rounded-full",
        SEVERITY_DOT_CLASS[signal.severity],
      )}
      role="img"
    />
  );
};
