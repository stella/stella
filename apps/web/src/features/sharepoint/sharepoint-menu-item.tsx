import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { FileOutputIcon, FolderInputIcon } from "@stll/ui/icons";
import { MenuItem } from "@stll/ui/menu";

import { usePermissions } from "@/hooks/use-permissions";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { SHAREPOINT_ACCESS } from "./sharepoint-access.logic";
import { useSharepointAccess } from "./sharepoint-hooks";
import {
  SHAREPOINT_LINK_READ,
  type SharepointDocumentRef,
  sharepointLinkOptions,
} from "./sharepoint-queries";
import {
  SHAREPOINT_SAVE_OFFER,
  sharepointSaveOffer,
} from "./sync/sharepoint-save.logic";

/**
 * Whether the member may bring files in from SharePoint: they may create
 * documents and the organization's opt-in is confirmed. While the gate is
 * read, nothing is offered.
 */
export const useSharepointImportOffered = () => {
  const access = useSharepointAccess();
  const canCreate = usePermissions({ entity: ["create"] });
  return (
    canCreate &&
    access.type === "items" &&
    access.items.type === SHAREPOINT_ACCESS.enabled
  );
};

/**
 * "From SharePoint" in a matter's add menu. The gate is read when the menu
 * opens, so a deployment without SharePoint never asks for it on page load;
 * the entry appears only once the organization's opt-in is confirmed.
 */
export const SharepointImportMenuItem = ({
  disabled,
  onSelect,
}: {
  disabled: boolean;
  onSelect: () => void;
}) => {
  const t = useTranslations();
  const offered = useSharepointImportOffered();
  if (!offered) {
    return null;
  }
  return (
    <MenuItem disabled={disabled} onClick={onSelect}>
      <FolderInputIcon />
      {t("sharepoint.picker.menuItem")}
    </MenuItem>
  );
};

/** Mounted inside the popup so closed rows perform no SharePoint reads. */
export const SharepointSaveMenuItem = ({
  workspaceId,
  entityId,
  currentFileName,
  onSelect,
}: SharepointDocumentRef & {
  currentFileName: string;
  onSelect: () => void;
}) => {
  const t = useTranslations();
  const access = useSharepointAccess();
  const canUpdate = usePermissions({ entity: ["update"] });
  const offered =
    access.type === "items" &&
    access.items.type === SHAREPOINT_ACCESS.enabled &&
    sharepointSaveOffer({
      sync: access.items.sync,
      enabledCapabilities: access.items.enabledCapabilities,
      canUpdate,
      currentFileName,
    }).type === SHAREPOINT_SAVE_OFFER.offered;
  const link = queryView(
    useQuery({
      ...sharepointLinkOptions({ workspaceId, entityId }),
      enabled: offered,
    }),
  );
  useQueryViewError(link, "SharepointSaveMenuItem:query");
  if (
    !offered ||
    link.type !== "items" ||
    link.items.type !== SHAREPOINT_LINK_READ.notLinked
  ) {
    return null;
  }
  return (
    <MenuItem onClick={onSelect}>
      <FileOutputIcon />
      {t("sharepoint.save.title")}
    </MenuItem>
  );
};
