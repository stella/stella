import * as v from "valibot";

export const activeExternalFields = {
  connectorSlug: v.exactOptional(v.string()),
  provider: v.exactOptional(v.string()),
  snippet: v.exactOptional(v.string()),
  sourceToolName: v.exactOptional(v.string()),
  text: v.exactOptional(v.string()),
  title: v.string(),
  url: v.string(),
};

type Fields = typeof activeExternalFields;
export type ExternalChatContext = v.InferOutput<
  v.StrictObjectSchema<Fields, undefined>
>;

/** Editor state can explicitly unset optional fields before transport. */
export type ExternalChatEditorContext = {
  [K in keyof ExternalChatContext]:
    | ExternalChatContext[K]
    | (undefined extends ExternalChatContext[K] ? undefined : never);
};
