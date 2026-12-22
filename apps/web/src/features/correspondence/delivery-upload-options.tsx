import type { UploadOptionProps } from "@/components/workspaces/upload-option";

import { CourtPortalDelivery } from "./court-portal/delivery";
import { EDoreczenia } from "./edoreczenia";

export const DeliveryUploadOptions = (props: UploadOptionProps) => (
  <>
    <CourtPortalDelivery {...props} />
    <EDoreczenia {...props} />
  </>
);
