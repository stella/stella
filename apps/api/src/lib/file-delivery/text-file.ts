import { Result } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { FileDelivery } from "@/api/lib/file-delivery/delivery";
import type { DeliveryRights } from "@/api/lib/file-delivery/grant";

export type TextFile = {
  text: string;
  fileName: string;
  contentType: string;
  /** What reading the text took, asked again when a link to it is opened. */
  rights: DeliveryRights;
  workspaceId: SafeId<"workspace">;
};

/** Answers with the text itself, or with a temporary download of all of it. */
export type CarryTextFile = (
  file: TextFile,
) => Promise<Result<string | FileDelivery, HandlerError>>;

/** A caller without a carrier reads a text of any length. */
export const answerTextFile = async (
  carry: CarryTextFile | undefined,
  file: TextFile,
): Promise<Result<string | FileDelivery, HandlerError>> =>
  carry === undefined ? Result.ok(file.text) : await carry(file);
