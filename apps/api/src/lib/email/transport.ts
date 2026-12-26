/**
 * Provider-agnostic email transport interface.
 *
 * Implementations wrap a specific delivery mechanism
 * (AWS SES, SMTP, etc.) behind a uniform API so the rest
 * of the codebase never couples to a vendor SDK.
 */

/** What a transport does when it cannot tell whether a message was taken. */
export const EMAIL_DELIVERY = {
  /** Send it again: a second copy is harmless, a missing one is not. */
  AT_LEAST_ONCE: "at_least_once",
  /** Leave it: a second copy is worse than a missing one. */
  AT_MOST_ONCE: "at_most_once",
} as const;
type EmailDelivery = (typeof EMAIL_DELIVERY)[keyof typeof EMAIL_DELIVERY];

type EmailMessage = {
  from: string;
  to: string;
  subject: string;
  html: string;
  /**
   * Plain-text alternative. Required: HTML-only mail is a known
   * spam signal at Gmail and Outlook, and accessibility tooling
   * (screen readers, text-only clients) needs the text part.
   */
  text: string;
  /** Where replies go when the sender address is the platform's own. */
  replyTo?: string;
  /**
   * Images the HTML shows through `cid:` references, sent as inline parts of
   * the message so the mail client fetches nothing to display them.
   */
  inlineImages?: readonly InlineImage[];
  /**
   * Where one click turns these emails off (RFC 8058). Sent as
   * `List-Unsubscribe` with `List-Unsubscribe-Post`, so a mail client can
   * offer it without the person opening the email's own link.
   */
  listUnsubscribeUrl?: string;
  /** At least once unless the caller says otherwise. */
  delivery?: EmailDelivery;
};

/** A header a transport adds to the message as given. */
export type EmailHeader = { name: string; value: string };

const UNSUBSCRIBE_URL_PROTOCOLS: ReadonlySet<string> = new Set([
  "https:",
  "http:",
]);

/**
 * The one-click unsubscribe headers for `url`; none without one. The value is
 * the URL as the platform serializes it, which encodes every character a
 * header could break on (line breaks, angle brackets), and only a web address
 * is one a mail client can post to.
 */
export const listUnsubscribeHeaders = (
  url: string | undefined,
): EmailHeader[] => {
  const parsed = url === undefined ? null : URL.parse(url);
  return parsed === null || !UNSUBSCRIBE_URL_PROTOCOLS.has(parsed.protocol)
    ? []
    : [
        { name: "List-Unsubscribe", value: `<${parsed.href}>` },
        { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
      ];
};

export type InlineImage = {
  /** The id the HTML references as `cid:<contentId>`. */
  contentId: string;
  filename: string;
  contentType: string;
  content: Uint8Array;
};

/**
 * What became of one message: the provider took it and named its message id
 * (`accepted`, the id its delivery events carry), took it without an id its
 * events would carry (`accepted_untracked`), or it was not sent (`skipped`).
 */
export type EmailSendOutcome =
  | { type: "accepted"; providerMessageId: string }
  | { type: "accepted_untracked" }
  | { type: "skipped" };

export type EmailTransport = {
  send: (message: EmailMessage) => Promise<EmailSendOutcome>;
};
