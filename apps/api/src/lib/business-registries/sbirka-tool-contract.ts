import * as v from "valibot";

import {
  contentText,
  passthroughId,
  projectionBranch,
  publicUrl,
} from "@/api/lib/chat/projection-schema";
import { fileDeliverySchema } from "@/api/lib/file-delivery/delivery";

const filingSchema = v.strictObject({
  id: passthroughId(),
  reference: v.string(),
  types: v.array(v.string()),
  note: v.nullable(contentText()),
  createdOn: v.nullable(v.string()),
  receivedOn: v.nullable(v.string()),
  filedOn: v.nullable(v.string()),
  pages: v.nullable(v.number()),
  hasDigitalCopy: v.boolean(),
  source_url: publicUrl(),
});

export const LIST_SBIRKA_FILINGS_PROJECTION = v.strictObject({
  filings: v.array(filingSchema),
  total: v.number(),
  nextCursor: v.nullable(passthroughId()),
});

const deliveryText = fileDeliverySchema.entries.text.wrapped;
const textProjection = v.variant(
  deliveryText.key,
  deliveryText.options.map((option) =>
    projectionBranch(
      "content" in option.entries
        ? v.strictObject({ ...option.entries, content: contentText() })
        : option,
    ),
  ),
);

export const SBIRKA_FILE_DELIVERY_CHAT_PROJECTION = v.strictObject({
  ...fileDeliverySchema.entries,
  text: v.optional(textProjection),
});
