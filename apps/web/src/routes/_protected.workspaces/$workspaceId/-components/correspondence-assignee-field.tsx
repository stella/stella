import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  MEMBER_CHOICE,
  MemberCombobox,
  workspaceMemberOptionsFromView,
} from "@/components/member-combobox";
import {
  LoadingAnnouncement,
  QueryViewFeedback,
} from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { getDisplayName } from "@/lib/get-display-name";
import { queryView } from "@/lib/query-view.logic";
import { workspaceMembersOptions } from "@/lib/workspaces/queries/workspace-members";
import { useUpdateCorrespondence } from "@/routes/_protected.workspaces/$workspaceId/-mutations/correspondence";
import { CorrespondenceAssigneePending } from "@/routes/_protected.workspaces/$workspaceId/correspondence/-correspondence-detail.pending";

type CorrespondenceAssigneeFieldProps = {
  workspaceId: string;
  correspondenceId: string;
  assigneeId: string | null;
};

/** Who handles a filed message: a matter member, or nobody. */
export const CorrespondenceAssigneeField = ({
  workspaceId,
  correspondenceId,
  assigneeId,
}: CorrespondenceAssigneeFieldProps) => {
  const t = useTranslations();
  const membersView = queryView(useQuery(workspaceMembersOptions(workspaceId)));
  const members = workspaceMemberOptionsFromView(membersView);
  const update = useUpdateCorrespondence();
  const canUpdate = usePermissions({ workspace: ["update"] });

  // It stands over the subject, so it keeps its size: no line of its own
  // while the members load.
  if (membersView.type === "pending") {
    return (
      <>
        <LoadingAnnouncement />
        <CorrespondenceAssigneePending />
      </>
    );
  }
  if (!canUpdate) {
    const assignee = members.find((member) => member.userId === assigneeId);
    return (
      <div className="flex min-h-9 min-w-0 items-center gap-2 sm:min-h-8 pointer-coarse:min-h-11">
        <QueryViewFeedback view={membersView} />
        {assignee
          ? (getDisplayName(assignee.name, assignee.email) ??
            t("common.unknownUser"))
          : t("common.unassigned")}
      </div>
    );
  }
  return (
    <div className="w-full sm:max-w-64">
      <QueryViewFeedback view={membersView} />
      <MemberCombobox
        choice={{
          type: MEMBER_CHOICE.memberOrNone,
          noneLabel: t("common.unassigned"),
        }}
        disabled={update.isPending}
        label={t("common.assignee")}
        members={members}
        onValueChange={(nextAssigneeId) => {
          if (nextAssigneeId === assigneeId) {
            return;
          }
          update.mutate({
            workspaceId,
            correspondenceId,
            type: "assign",
            assigneeId: nextAssigneeId,
          });
        }}
        placeholder={t("common.unassigned")}
        value={assigneeId}
      />
    </div>
  );
};
