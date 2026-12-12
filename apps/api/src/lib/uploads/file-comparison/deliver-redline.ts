import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeId } from "@/api/lib/branded-types";
import type { FileDelivery } from "@/api/lib/file-delivery/delivery";
import {
  DEFAULT_STORE_FILE_DELIVERY_DEPENDENCIES,
  storeFileDelivery,
  type StoreFileDeliveryDependencies,
  type StoreFileDeliveryOptions,
  type TemporaryDeliveryFailure,
} from "@/api/lib/file-delivery/store";

export type TemporaryRedlineDelivery = FileDelivery;
export type TemporaryRedlineFailure = TemporaryDeliveryFailure;
export type DeliverTemporaryRedlineDependencies = StoreFileDeliveryDependencies;
export const DEFAULT_DELIVER_TEMPORARY_REDLINE_DEPENDENCIES =
  DEFAULT_STORE_FILE_DELIVERY_DEPENDENCIES;

export const TEMPORARY_REDLINE_FAILURE_MESSAGE = {
  store: "The redline could not be stored",
  link: "The redline's download link could not be prepared",
} as const satisfies Record<TemporaryRedlineFailure["step"], string>;

type DeliverTemporaryRedlineOptions = Omit<
  StoreFileDeliveryOptions,
  "contentType" | "kind"
>;

export const stageTemporaryRedline = async (
  options: DeliverTemporaryRedlineOptions,
  dependencies?: DeliverTemporaryRedlineDependencies,
) =>
  await storeFileDelivery(
    { ...options, kind: "redline", contentType: DOCX_MIME_TYPE },
    dependencies,
  );

export const deliverTemporaryRedline = async (
  options: DeliverTemporaryRedlineOptions & {
    sourceWorkspaceId: SafeId<"workspace">;
  },
  dependencies?: DeliverTemporaryRedlineDependencies,
) =>
  (
    await storeFileDelivery(
      { ...options, kind: "delivery", contentType: DOCX_MIME_TYPE },
      dependencies,
    )
  ).map(({ delivery }) => delivery);
