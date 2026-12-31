import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { CHAT_FILE_INPUT_ACCEPT } from "@stll/api-contract/chat-file-types";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { openFilePicker } from "@stll/ui/file-picker";
import { MessageSquareIcon } from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";
import { useIsMobile } from "@stll/ui/use-mobile";

import {
  takeChatFiles,
  useChatFileRefusalNotice,
} from "@/components/chat/chat-files";
import { useOpenChatInInspector } from "@/components/chat/use-request-chat-about";
import { CollectionCreateContent } from "@/components/collection-toolbar.pending";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { startChatThread } from "@/features/chat/chat-started-here";
import {
  PLAYBOOK_BUILDER_SKILL_NAME,
  setThreadActiveSkill,
} from "@/features/chat/thread-active-skill-store";
import { guideAnchor } from "@/features/guides/guide-anchor";
import { GUIDE_ANCHORS } from "@/features/guides/guide-anchors";
import {
  memberKnowledgeActions,
  memberKnowledgeSource,
} from "@/features/knowledge/member/member-knowledge";
import { openPendingPlaybookPane } from "@/features/knowledge/playbook-editor/open-pending-playbook-pane";
import { PlaybooksPageView } from "@/features/knowledge/views/playbooks/playbooks-page-view";
import { usePermissions } from "@/hooks/use-permissions";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { PlaybookListItem } from "@/lib/knowledge/playbook-types";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { organizationListOptions } from "@/lib/organization/list-options";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type PlaybookListProps = {
  playbooks: PlaybookListItem[];
  organizationId: string;
  onNewPlaybook: () => void;
  onSelect: (playbookId: string) => void;
  /** A ready-made playbook chosen before sign-in, still to be confirmed. */
  starterIntent?: string | undefined;
  /** Drops the chosen playbook from the page's query once it is settled. */
  onStarterIntentSettled?: (() => void) | undefined;
};

const CheckContractButton = ({ onCheck }: { onCheck: () => void }) => {
  const t = useTranslations();
  const phone = useIsMobile();
  const label = t("knowledge.playbooks.checkContract");
  return (
    <CapabilityAction action={{ capability: "chat" }} surface="control">
      {(capabilityProps) => (
        <Button
          aria-label={phone ? label : undefined}
          onClick={onCheck}
          size={phone ? "icon-sm" : "xs"}
          title={phone ? label : undefined}
          type="button"
          variant="outline"
          {...capabilityProps}
        >
          {/* A phone's row has room for the name and a small button. */}
          {phone ? <MessageSquareIcon /> : label}
        </Button>
      )}
    </CapabilityAction>
  );
};

/** The organization's playbooks: the shared page with the member's starters,
 *  recent and full lists, and the create button in its toolbar. */
export const PlaybookList = ({
  playbooks,
  organizationId,
  onNewPlaybook,
  onSelect,
  starterIntent,
  onStarterIntentSettled,
}: PlaybookListProps) => {
  const t = useTranslations();
  const canCreate = usePermissions({ playbook: ["create"] });
  const { isPending: rolePending } = useQuery(roleOptions);
  const { id: userId } = useAuthenticatedUser();
  const organizationsQuery = useQuery(organizationListOptions(userId));
  const organizationsView = queryView(organizationsQuery);
  useQueryViewError(organizationsView, "PlaybookList:query");
  const organizations =
    organizationsView.type === "items" ? organizationsView.items : undefined;
  const organizationName =
    organizations?.find(({ id }) => id === organizationId)?.name ?? "";
  const recent = memberKnowledgeSource.useRecentPlaybooks(organizationId);
  const starters = memberKnowledgeSource.usePlaybookStarters(
    organizationId,
    canCreate,
  );
  const playbookActions =
    memberKnowledgeActions.usePlaybookActions(organizationId);
  const openChat = useOpenChatInInspector();
  const warnRefusedFiles = useChatFileRefusalNotice();
  const canChat = usePermissions({ chat: ["create"] });
  const navigate = useNavigate();

  const isMobile = useIsMobile();

  // Nothing is created here: the chat's first save creates the playbook.
  // The chat resolves the skill's title when it renders.
  const buildWithAi = () => {
    const threadId = startChatThread();
    setThreadActiveSkill(
      { scope: "global", threadId },
      { skillName: PLAYBOOK_BUILDER_SKILL_NAME },
    );
    // Below `md` the inspector is a sheet that would cover the chat.
    if (!isMobile) {
      openPendingPlaybookPane({
        inspector: useInspectorTabsStore.getState(),
        threadId,
        label: t("knowledge.playbooks.review.playbookLabel"),
      });
    }
    detached(
      navigate({ to: "/chat/$threadId", params: { threadId } }),
      "playbook-list.build-with-ai",
    );
  };

  // The contract first: the request reads "the attached contract", so no chat
  // opens for a file it cannot take.
  const check = ({ name }: { name: string }) =>
    openFilePicker({
      accept: CHAT_FILE_INPUT_ACCEPT,
      onPick: (files) => {
        const { attachments, refusals } = takeChatFiles({ current: [], files });
        warnRefusedFiles(refusals);
        if (attachments.length === 0) {
          return;
        }
        openChat({
          attachments,
          contextMatterIds: [],
          text: t("knowledge.playbooks.checkFirstWords", { name }),
        });
      },
    });

  const create = useMutation({
    mutationFn: playbookActions.createFromStarter,
    onSuccess: ({ id, outcome }) => {
      playbookActions.invalidatePlaybooks();
      if (outcome === "created") {
        stellaToast.add({
          title: t("knowledge.playbooks.starters.addedToast"),
          type: "success",
        });
      }
      onSelect(id);
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"), {
        description: userErrorFromThrown(error, t("common.unexpectedError")),
      });
    },
  });

  const startFrom = (starterId: string) => {
    // The card hands back the id it was given; start from the matching
    // ready-made playbook.
    const starter = starters.items.find(
      (candidate) => candidate.starterId === starterId,
    );
    if (starter) {
      create.mutate(starter.starterId);
    }
  };

  // A playbook chosen before sign-in is only a name: it is looked up in this
  // organization's own list of ready-made playbooks and confirmed there. One
  // the list lacks, or a member who may not create playbooks, drops it.
  const intentKnown =
    starterIntent !== undefined &&
    !rolePending &&
    (!canCreate || starters.status === "ready");
  const intendedStarter =
    intentKnown && canCreate
      ? starters.items.find(({ starterId }) => starterId === starterIntent)
      : undefined;
  const intentUnresolvable = intentKnown && intendedStarter === undefined;
  useExternalSyncEffect(() => {
    if (intentUnresolvable) {
      onStarterIntentSettled?.();
    }
  }, [intentUnresolvable, onStarterIntentSettled]);

  const starterConfirm = (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          onStarterIntentSettled?.();
        }
      }}
      open={intendedStarter !== undefined}
    >
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {t("knowledge.catalogue.confirmUseTitle", {
              name: intendedStarter?.name ?? "",
              organization: organizationName,
            })}
          </DialogTitle>
          <DialogDescription>
            {t("knowledge.catalogue.confirmStarterDescription", {
              organization: organizationName,
            })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            main={
              <Button
                onClick={() => {
                  const starter = intendedStarter;
                  onStarterIntentSettled?.();
                  if (starter !== undefined) {
                    startFrom(starter.starterId);
                  }
                }}
              >
                {t("common.confirm")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );

  return (
    <>
      {starterIntent !== undefined && starterConfirm}
      <PlaybooksPageView
        actions={{
          startFrom: canCreate
            ? (starter) => startFrom(starter.starterId)
            : undefined,
          buildWithAi: canCreate ? buildWithAi : undefined,
          open: onSelect,
          renderCheck: canChat
            ? (playbook) => (
                <CheckContractButton onCheck={() => check(playbook)} />
              )
            : undefined,
        }}
        source={{
          starters: {
            ...starters,
            pendingStarterId: create.isPending ? create.variables : null,
          },
          recent,
          library: { playbooks },
        }}
        create={
          canCreate && (
            <Button
              aria-label={t("knowledge.playbooks.createPlaybook")}
              onClick={onNewPlaybook}
              size="xs"
              {...guideAnchor(GUIDE_ANCHORS.playbooksCreate)}
            >
              <CollectionCreateContent
                label={t("knowledge.playbooks.createPlaybook")}
              />
            </Button>
          )
        }
      />
    </>
  );
};
