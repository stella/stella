import type { UploadOptionProps } from "@/components/workspaces/upload-option";

import { CourtPortalDelivery } from "./court-portal/delivery";
import { EDoreczenia } from "./edoreczenia";

export const DeliveryUploadOptions = ({
  draft,
  onDraftChange,
  ...upload
}: UploadOptionProps) => (
  <>
    <CourtPortalDelivery
      {...upload}
      draft={draft}
      onDraftChange={onDraftChange}
    />
    <EDoreczenia {...upload} />
  </>
);
