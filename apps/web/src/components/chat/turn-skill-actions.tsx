import { createContext, memo, use, useRef, useState } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { useDebounce } from "use-debounce";
import { useTranslations } from "use-intl";

import {
  SKILL_DRAFT_NAME_KINDS,
  SKILL_REF_HREF_PREFIX,
} from "@stll/api-contract";
import { SKILL_PROPOSAL_SUMMARY_MAX_CHARS } from "@stll/api-contract/agent-skills";
import { memberHasPermissions } from "@stll/permissions";
import { ActionRowButton } from "@stll/ui/action-row";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { GitPullRequestIcon, SendIcon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import {
  Popover,
  PopoverPanel,
  PopoverTitle,
  PopoverTrigger,
} from "@stll/ui/popover";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";
import { isProposableOrigin } from "@/components/inspector/skill-history/skill-history.logic";
import { useSkillHistoryActions } from "@/components/inspector/skill-history/use-skill-history-actions";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { roleOptions } from "@/lib/auth-queries";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { useSkillsPages } from "@/lib/knowledge/built-in-skills";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { useResourceQuery } from "@/lib/workspace-realtime";

const SkillActions = createContext<ReactNode>(null);
export const TurnSkillActions = () => <>{use(SkillActions)}</>;

const chip = new RegExp(`\\]\\(${SKILL_REF_HREF_PREFIX}([^)\\s]+)\\)`, "gu");

export const TurnSkills = ({
  activeSkillId,
  header,
  body,
  children,
}: {
  activeSkillId: string | undefined;
  header: ChatUIMessage | undefined;
  body: readonly { message: ChatUIMessage }[];
  children: ReactNode;
}) => {
  const user = useMaybeAuthenticatedUser();
  const slugs = new Set<string>();
  const ids = new Set<string>();
  // After the first message the server keeps the thread's active skill
  // fixed. Explicit chips and tool reads only apply to their own turn.
  if (activeSkillId) {
    ids.add(activeSkillId);
  }
  if (header) {
    for (const part of header.parts) {
      if (part.type !== "text") {
        continue;
      }
      for (const match of part.content.matchAll(chip)) {
        if (match[1]) {
          slugs.add(match[1]);
        }
      }
    }
  }
  for (const { message } of body) {
    if (message.role !== "assistant") {
      continue;
    }
    for (const part of message.parts) {
      if (
        part.type !== "tool-call" ||
        part.state !== "complete" ||
        (part.name !== "load-skill" && part.name !== "read-skill-resource") ||
        !("output" in part)
      ) {
        continue;
      }
      const output: unknown = part.output;
      if (
        output !== null &&
        typeof output === "object" &&
        "skillId" in output &&
        typeof output.skillId === "string"
      ) {
        ids.add(output.skillId);
      }
    }
  }
  const actions =
    user && (slugs.size || ids.size) ? (
      <VisibleSkillActions
        organizationId={user.activeOrganizationId}
        userId={user.id}
        slugs={slugs}
        ids={ids}
      />
    ) : null;
  return <SkillActions value={actions}>{children}</SkillActions>;
};

type Owner = { organizationId: string; userId: string };
const VisibleSkillActions = memo(
  ({
    organizationId,
    userId,
    slugs,
    ids,
  }: Owner & {
    slugs: ReadonlySet<string>;
    ids: ReadonlySet<string>;
  }) => {
    const role = queryView(useQuery(roleOptions));
    const canPropose =
      role.type === "items" &&
      memberHasPermissions({
        role: role.items,
        billingAccess: false,
        permissions: { agentSkill: ["propose"] },
      });
    const skills = useSkillsPages({
      organizationId,
      userId,
      enabled: canPropose,
    });
    const pages = queryView(skills);
    const { fetchNextPage, hasNextPage, isFetching, isError } = skills;
    useExternalSyncEffect(() => {
      if (canPropose && hasNextPage && !isFetching && !isError) {
        detached(
          fetchNextPage({ cancelRefetch: false }),
          "turn-skills.fetch-next-page",
        );
      }
    }, [canPropose, fetchNextPage, hasNextPage, isFetching, isError]);
    useQueryViewError(role, "TurnSkills:role");
    useQueryViewError(pages, "TurnSkills:skills");
    if (!canPropose || hasNextPage || pages.type !== "items") {
      return null;
    }
    const installed = pages.items.pages.flatMap((page) => page.installed);
    return installed
      .filter(
        (skill) =>
          isProposableOrigin(skill.origin) &&
          (ids.has(skill.id) ||
            (slugs.has(skill.slug) &&
              skill.enabled &&
              !installed.some(
                (other) =>
                  other.slug === skill.slug &&
                  other.id !== skill.id &&
                  other.enabled,
              ))),
      )
      .map((skill) => (
        <ProposalAction
          key={skill.id}
          organizationId={organizationId}
          userId={userId}
          skillId={skill.id}
          name={skill.name}
        />
      ));
  },
  (prev, next) =>
    prev.organizationId === next.organizationId &&
    prev.userId === next.userId &&
    sameSet(prev.ids, next.ids) &&
    sameSet(prev.slugs, next.slugs),
);

const sameSet = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  left.size === right.size && [...left].every((item) => right.has(item));

type Target = Owner & { skillId: string };
const ProposalAction = ({ name, ...target }: Target & { name: string }) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const label = t("skillHistory.proposeFor", { name });
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!sending) {
          setOpen(next);
        }
      }}
    >
      <PopoverTrigger render={<ActionRowButton aria-label={label} />}>
        <GitPullRequestIcon />
        <TruncatedText className="max-w-64">{label}</TruncatedText>
      </PopoverTrigger>
      <PopoverPanel align="start" className="w-[min(28rem,calc(100vw-2rem))]">
        <PopoverTitle className="wrap-anywhere">{label}</PopoverTitle>
        {open && (
          <ProposalForm
            {...target}
            sending={sending}
            setSending={setSending}
            close={() => setOpen(false)}
          />
        )}
      </PopoverPanel>
    </Popover>
  );
};

const scanProposalNames = async (debounced: string, organizationId: string) => {
  const { anonymizeChatTextInWorker } =
    await import("@/lib/anonymize/anonymize-chat-worker-client");
  const { pairs } = await anonymizeChatTextInWorker({
    text: debounced,
    workspaceId: organizationId,
  });
  const names = new Set(
    pairs
      .filter((pair) =>
        SKILL_DRAFT_NAME_KINDS.some((kind) => kind === pair.label),
      )
      .map((pair) => pair.original),
  );
  return { names: [...names] };
};

const useProposalNames = (text: string, organizationId: string) => {
  const [debounced] = useDebounce(text, 200);
  const current = text.length > 0 && text === debounced;
  const scan = useResourceQuery({
    queryKey: ["chat-proposal-names", organizationId, debounced],
    resourceReads: { type: "independent" },
    enabled: current,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    queryFn: async () => await scanProposalNames(debounced, organizationId),
  });
  const result = queryView(scan);
  useQueryViewError(result, "TurnSkills:names");
  return current ? result : null;
};

const ProposalForm = ({
  organizationId,
  userId,
  skillId,
  sending,
  setSending,
  close,
}: Target & {
  sending: boolean;
  setSending: (sending: boolean) => void;
  close: () => void;
}) => {
  const t = useTranslations();
  const [note, setNote] = useState("");
  const [wording, setWording] = useState<string>();
  const actions = useSkillHistoryActions({ organizationId, userId, skillId });
  const submitting = useRef(false);
  const rule = wording ?? note;
  const names = useProposalNames(
    [...new Set([note.trim(), rule.trim()])].join("\n\n").trim(),
    organizationId,
  );
  const missingText = !note.trim() || !rule.trim();
  const ready = !missingText && names?.type === "items";
  const scanStatus =
    names?.type === "error"
      ? t("common.somethingWentWrong")
      : t("common.loading");
  const send = async () => {
    if (submitting.current || !ready) {
      return;
    }
    submitting.current = true;
    setSending(true);
    const id = await actions
      .createProposal({
        summary: note.trim(),
        submitRule: rule.trim(),
      })
      .finally(() => {
        submitting.current = false;
        setSending(false);
      });
    if (id) {
      stellaToast.add({
        type: "success",
        title: t("skillHistory.statusProposed"),
      });
      close();
    }
  };
  return (
    <>
      <Label className="flex-col items-start">
        {t("skillHistory.summaryLabel")}
        <Textarea
          rows={2}
          maxRows={5}
          maxLength={SKILL_PROPOSAL_SUMMARY_MAX_CHARS}
          value={note}
          disabled={sending}
          placeholder={t("skillHistory.summaryPlaceholder")}
          onChange={(event) => setNote(event.currentTarget.value)}
        />
      </Label>
      <Label className="flex-col items-start">
        {t("skillHistory.ruleToAppend")}
        <Textarea
          rows={2}
          maxRows={5}
          value={rule}
          disabled={sending}
          onChange={(event) => setWording(event.currentTarget.value)}
        />
      </Label>
      <p className="text-muted-foreground text-xs">
        {t("skillHistory.rulePlacement")}
      </p>
      {names && <QueryViewFeedback view={names} />}
      {names?.type === "items" && (
        <p
          role="status"
          className="text-muted-foreground text-xs wrap-anywhere"
        >
          {names.items.names.length === 0
            ? t("skillHistory.noNames")
            : t("skillHistory.namesFound", {
                names: names.items.names.join(", "),
              })}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          loading={sending}
          disabled={!ready}
          disabledReason={
            missingText ? t("errors.apiCodes.validationRequired") : scanStatus
          }
          onClick={() => detached(send(), "chat.propose-skill-change")}
        >
          <SendIcon />
          {t("skillHistory.sendForReview")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={sending}
          disabledReason={t("common.loading")}
          onClick={close}
        >
          {t("common.cancel")}
        </Button>
      </div>
    </>
  );
};
