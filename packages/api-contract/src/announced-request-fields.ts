/**
 * Request fields a client sends only to a server that says it takes them.
 *
 * The API refuses fields it does not know, and an installed app meets servers
 * older than itself. The server therefore lists what it takes in its public
 * capabilities (`requestFields`), and the app leaves out what is not listed.
 * A field added to a request the app sends gets its name here.
 */
export const CHAT_SEND_ANNOUNCED_FIELDS = ["expectedThread"] as const;
type ChatSendAnnouncedField = (typeof CHAT_SEND_ANNOUNCED_FIELDS)[number];

export type AnnouncedRequestField = `chat.${ChatSendAnnouncedField}`;

/** The name a field of `POST /v1/chat` is announced under. */
export const chatSendFieldName = (
  field: ChatSendAnnouncedField,
): AnnouncedRequestField => `chat.${field}`;

export const ANNOUNCED_REQUEST_FIELDS: readonly AnnouncedRequestField[] =
  CHAT_SEND_ANNOUNCED_FIELDS.map(chatSendFieldName);
