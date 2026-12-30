import {
  CHAT_SEND_ANNOUNCED_FIELDS,
  chatSendFieldName,
} from "@stll/api-contract/announced-request-fields";

import type { ServerRequestFields } from "@/connection/server-request-fields";

/**
 * What every server the app meets takes in a turn's request. Closed: servers
 * refuse a field they do not know, and an installed one learns no new names.
 * A field the app starts to send goes into `CHAT_SEND_ANNOUNCED_FIELDS`.
 *
 * The types check names, not values. Servers also refuse a value they do not
 * know inside one of these fields, such as a new kind of `runTarget`: it gets
 * its own name in `ANNOUNCED_REQUEST_FIELDS`, and is sent once `takes` it.
 */
type FieldEveryServerTakes =
  | "message"
  | "runId"
  | "runTarget"
  | "sendMode"
  | "shownPlace"
  | "threadId"
  | "truncateAfterMessageId"
  | "turnIntent"
  | "workspaceId"
  // An answer names the run it continues here as well.
  | "parentRunId"
  | "resume";

/**
 * Sent to every server, so that one that does not know the field refuses the
 * request: without it, that server would take the request for another one.
 * `shownCallInputs` says that the member allowed what the card showed, and only
 * a server that knows the field sends exactly that.
 */
type FieldServerMustKnow = "shownCallInputs";

/** The same for the envelope around those fields, which has no announced ones. */
type EnvelopeField =
  | "context"
  | "data"
  | "forwardedProps"
  | "messages"
  | "parentRunId"
  | "resume"
  | "runId"
  | "state"
  | "threadId"
  | "tools";

type AnnouncedField = (typeof CHAT_SEND_ANNOUNCED_FIELDS)[number];

/** The body of a turn's request, as its builder makes it. */
export type ChatTurnBody = { readonly forwardedProps: object };

/** Every key of every member of a union, not only those they share. */
type FieldOf<T> = T extends unknown ? keyof T : never;

/** The fields of `TBody` a server may refuse without the app meaning it to. */
type UnannouncedField<TBody extends ChatTurnBody> =
  | Exclude<FieldOf<TBody>, EnvelopeField>
  | Exclude<
      FieldOf<TBody["forwardedProps"]>,
      AnnouncedField | FieldEveryServerTakes | FieldServerMustKnow
    >;

/** `TBody`, unless it has a field no server announced: then nothing fits. */
export type ServableBody<TBody extends ChatTurnBody> = [
  UnannouncedField<TBody>,
] extends [never]
  ? TBody
  : { readonly unannouncedField: UnannouncedField<TBody> };

/** The body as JSON, without the fields the server did not say it takes. */
export const chatTurnBodyFor = (
  body: ChatTurnBody,
  requestFields: ServerRequestFields,
): string => {
  const leftOut = new Set<string>(
    CHAT_SEND_ANNOUNCED_FIELDS.filter(
      (field) => !requestFields.takes(chatSendFieldName(field)),
    ),
  );
  const forwarded = Object.fromEntries(
    Object.entries(body.forwardedProps).filter(([name]) => !leftOut.has(name)),
  );
  return JSON.stringify({
    ...body,
    forwardedProps: forwarded,
    data: forwarded,
  });
};
