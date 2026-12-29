import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { FileTextIcon } from "@stll/ui/icons";
import { MenuItem, MenuSeparator } from "@stll/ui/menu";

import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { recoveryDraftsOptions } from "@/lib/workspaces/queries/entity-versions";

type SavedDraftsMenuItemProps = { workspaceId: string };

/**
 * The way to the matter's saved drafts, while there is one this person may
 * open. The menu mounts it on opening, so only then is the list read; it comes
 * last, so that its answer moves no other item.
 */
export const SavedDraftsMenuItem = ({
  workspaceId,
}: SavedDraftsMenuItemProps) => {
  const role = queryView(useQuery(roleOptions));
  useQueryViewError(role, "SavedDraftsMenuItem:role");
  return role.type === "items" ? (
    <ListedDraftsItem role={role.items} workspaceId={workspaceId} />
  ) : null;
};

const ListedDraftsItem = ({
  role,
  workspaceId,
}: SavedDraftsMenuItemProps & { role: string }) => {
  const t = useTranslations();
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const view = queryView(
    useInfiniteQuery(
      recoveryDraftsOptions({
        workspaceId,
        entityId: null,
        organizationId: activeOrganizationId,
        userId: id,
        role,
      }),
    ),
    {
      isEmpty: ({ pages }) => pages.every(({ drafts }) => drafts.length === 0),
    },
  );
  useQueryViewError(view, "SavedDraftsMenuItem:list");
  if (view.type !== "items") {
    return null;
  }
  return (
    <>
      <MenuSeparator />
      <MenuItem
        render={
          <Link
            params={{ workspaceId }}
            to="/workspaces/$workspaceId/saved-drafts"
          />
        }
      >
        <FileTextIcon />
        {t("fileDetail.recoveryDrafts")}
      </MenuItem>
    </>
  );
};
