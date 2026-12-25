import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { XIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  MEMBER_CHOICE,
  MemberCombobox,
  workspaceMemberOptions,
} from "@/components/member-combobox";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { leadSectionContent } from "@/components/workspaces/lead-section.logic";
import { canChangeMatterVisibility } from "@/components/workspaces/matter-visibility.logic";
import { usePermissions } from "@/hooks/use-permissions";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { useUpdateWorkspace } from "@/lib/workspaces/mutations";
import { workspaceOptions } from "@/lib/workspaces/queries";
import { workspaceMembersOptions } from "@/lib/workspaces/queries/workspace-members";

type LeadSectionProps = {
  workspaceId: string;
};

export const LeadSection = ({ workspaceId }: LeadSectionProps) => {
  const t = useTranslations();
  const { id: userId, activeOrganizationId: organizationId } =
    useAuthenticatedUser();
  const canUpdateMatters = usePermissions({ workspace: ["update"] });
  const roleView = queryView(useQuery(roleOptions));
  useQueryViewError(roleView, "LeadSection:role");
  const workspaceView = queryView(useQuery(workspaceOptions(workspaceId)));
  const membersView = queryView(
    useQuery(workspaceMembersOptions({ workspaceId, organizationId })),
  );
  const content = leadSectionContent({
    workspace: workspaceView,
    members: membersView,
  });
  const updateWorkspace = useUpdateWorkspace();

  switch (content.type) {
    case "pending":
    case "error":
      return (
        <section className="border-b px-3 py-2">
          <span className="text-muted-foreground text-sm font-medium">
            {t("workspaces.lead")}
          </span>
          <QueryViewFeedback view={content} />
        </section>
      );
    case "empty":
      return (
        <section className="border-b px-3 py-2">
          <span className="text-muted-foreground text-sm font-medium">
            {t("workspaces.lead")}
          </span>
          <p className="text-muted-foreground text-sm">
            {t("workspaces.leadEmpty")}
          </p>
        </section>
      );
    case "items":
      break;
    default:
      content satisfies never;
      return panic("Unhandled matter lead read state");
  }
  const leadUserId = content.workspace.leadUserId;
  // The lead is the matter's steward alongside its visibility: the same
  // people may change either (the API refuses everyone else).
  const canUpdate = canChangeMatterVisibility({
    canUpdateMatters,
    role:
      roleView.type === "items" && roleView.refetchError === undefined
        ? roleView.items
        : undefined,
    userId,
    leadUserId,
  });
  const memberOptions = workspaceMemberOptions(content.members);
  // A lead whose account is gone is not offered, but the field still shows
  // that someone leads the matter, as the remove button beside it does.
  const leadFallback =
    leadUserId !== null &&
    !memberOptions.some((member) => member.userId === leadUserId)
      ? { userId: leadUserId, name: "", email: null, image: null }
      : null;

  const handleSelect = (value: string | null) => {
    if (value === leadUserId) {
      return;
    }
    updateWorkspace.mutate(
      {
        workspaceId,
        update: { type: "leadUserId", value },
      },
      {
        onError: (error) => {
          notifyUserError(error, t("errors.actionFailed"));
        },
      },
    );
  };

  return (
    <section
      className={cn(
        "grid shrink-0 grid-cols-[8rem_minmax(0,1fr)] items-center gap-3 border-b px-3",
        TOOLBAR_ROW_HEIGHT,
      )}
    >
      <TruncatedText className="text-muted-foreground text-sm font-medium">
        {t("workspaces.lead")}
      </TruncatedText>
      <div className="min-w-0">
        <QueryViewFeedback view={workspaceView} />
        <QueryViewFeedback view={membersView} />
        <div className="flex min-w-0 items-center gap-1">
          <div className="min-w-0 flex-1">
            <MemberCombobox
              choice={{ type: MEMBER_CHOICE.member }}
              disabled={!canUpdate || updateWorkspace.isPending}
              emptyLabel={t("workspaces.leadPicker.noMatchingMembers")}
              label={t("workspaces.lead")}
              members={memberOptions}
              onValueChange={handleSelect}
              placeholder={t("workspaces.leadEmpty")}
              selectedFallback={leadFallback}
              value={leadUserId}
            />
          </div>
          {canUpdate && leadUserId && (
            <Button
              aria-label={t("common.remove")}
              disabled={updateWorkspace.isPending}
              disabledReason={t("common.saving")}
              onClick={() => handleSelect(null)}
              size="icon-xs"
              variant="ghost"
            >
              <XIcon className="size-3.5" />
            </Button>
          )}
        </div>
      </div>
    </section>
  );
};
