/** Why a note was not stored; the agent reads the code and the reason. */
export const BROWSER_SITE_NOTE_REFUSAL_CODE = {
  /** The address is not a plain HTTPS one, so it names no website. */
  notHttps: "site_note_not_https",
  /** The text names an e-mail address. */
  email: "site_note_email",
  /** The text carries an address with a query string. */
  urlQuery: "site_note_url_query",
  /** The text carries something shaped like a password, key or token. */
  secret: "site_note_secret",
  /** The text carries a phone, account or identity number. */
  personalData: "site_note_personal_data",
  /** The text carries model-control sequences or nothing legible. */
  unsafeText: "site_note_unsafe_text",
  /** No note with that id is kept for this website. */
  unknownNote: "site_note_unknown",
  /** The member already keeps notes for `BROWSER_SITE_NOTE_SITES_MAX` websites. */
  siteLimitReached: "site_note_site_limit_reached",
} as const;

export type BrowserSiteNoteRefusalCode =
  (typeof BROWSER_SITE_NOTE_REFUSAL_CODE)[keyof typeof BROWSER_SITE_NOTE_REFUSAL_CODE];
