/**
 * Link target prefix of a skill chip, the markdown link
 * `[label](#stella-skill-ref=slug)` prompt inputs write for a picked skill and
 * the API and chat renderer read back. A hash fragment, so Markdown sanitizers
 * keep it.
 */
export const SKILL_REF_HREF_PREFIX = "#stella-skill-ref=";

/**
 * A skill import could not fetch the source the person linked: the host was
 * unreachable, timed out or answered an error status (a private or missing
 * repository, a rate limit). Checking the link or retrying later answers it.
 */
export const SKILL_SOURCE_UNREACHABLE_CODE = "skill_source_unreachable";

/**
 * A skill resource refusal: an unsafe path, a DOCX or PDF whose text cannot
 * be read, or a file's text past what one stored resource may hold or past
 * what a model may read in one piece (an AI rewrite reads the whole file); a
 * file that is not in the skill, a path another file has, or a skill that
 * holds as many files as it may; or a move whose links run through more text
 * than one request updates.
 */
export const SKILL_RESOURCE_REFUSAL_CODE = {
  countLimit: "skill_resource_count_limit",
  linksTooLarge: "skill_resource_links_too_large",
  notFound: "skill_resource_not_found",
  pathTaken: "skill_resource_path_taken",
  pathInvalid: "skill_resource_path_invalid",
  textUnreadable: "skill_resource_text_unreadable",
  tooLarge: "skill_resource_too_large",
  tooLargeForAi: "skill_resource_too_large_for_ai",
} as const;

/**
 * Why a skill package was refused: its manifest is unreadable or from a
 * newer format, a file it lists is missing or changed, or the skill's files
 * together exceed what one skill may hold.
 */
export const SKILL_PACKAGE_REFUSAL_CODE = {
  fileChanged: "skill_package_file_changed",
  fileMissing: "skill_package_file_missing",
  formatUnsupported: "skill_package_format_unsupported",
  manifestInvalid: "skill_package_manifest_invalid",
  tooLarge: "skill_package_too_large",
} as const;

/**
 * File name extensions a skill package is offered under. Both name the same
 * zip archive; an import reads the bytes, not the name.
 * `@stll/skills/package` holds the same formats.
 */
export const SKILL_PACKAGE_FILE_EXTENSIONS = [".zip", ".skill"] as const;

export const SKILL_PROPOSAL_SUMMARY_MAX_CHARS = 2000;

/** How many comments one proposal made from comments takes up. */
export const SKILL_PROPOSAL_COMMENTS_MAX = 50;

/** How long the server lets a model write one proposal. */
export const SKILL_PROPOSAL_GENERATION_TIMEOUT_MS = 90_000;

/**
 * How long a client waits for a proposal a model writes: the whole generation,
 * and the time to store it and answer.
 */
export const SKILL_PROPOSAL_ANSWER_WAIT_MS =
  SKILL_PROPOSAL_GENERATION_TIMEOUT_MS + 10_000;

/** Why a skill cannot be drafted from a chat. */
export const SKILL_FROM_CHAT_REFUSAL_CODE = {
  /** No chat of the caller's has this id in this scope. */
  threadNotFound: "skill_from_chat_thread_not_found",
  /** The chat runs on the member's computer; no cloud model reads it. */
  localRunThread: "skill_from_chat_local_run_thread",
  /** The chat was held anonymized; its stored text cannot be drafted from. */
  anonymizedThread: "skill_from_chat_anonymized_thread",
  /** The chat's content was withdrawn. */
  withdrawn: "skill_from_chat_withdrawn",
  /** The chat holds no text to learn a skill from yet. */
  emptyThread: "skill_from_chat_empty_thread",
} as const;

/**
 * A skill package request (a chat package tool, a skill export) named a
 * skill the caller cannot reach: absent, in another organization, or not
 * theirs to read or edit.
 */
export const SKILL_PACKAGE_SKILL_NOT_FOUND_CODE =
  "skill_package_skill_not_found";

/**
 * Which state of a skill a reader asks for. `published` is what everybody
 * runs and the default everywhere; `draft` is the folder its editors are
 * working on, which equals the published one while nothing is unpublished.
 * A skill nobody has published yet has only the draft state.
 */
export const SKILL_STATES = ["published", "draft"] as const;
export type SkillState = (typeof SKILL_STATES)[number];

/**
 * What a person may write to a skill directly: its text, files and settings;
 * only whether and how it runs, for one that ships with the product; or
 * nothing. The server decides it and sends it with each read of a skill.
 */
export type SkillEditAccess = "content" | "enablement" | "none";

type ShownSkillCopyOptions = {
  access: SkillEditAccess;
  /** A reader asked to look at the unpublished changes. */
  lookAtDraft: boolean;
};

/**
 * Which copy of a skill a person is shown and tries out: its editors the one
 * they are working on, everyone else the published one.
 */
export const shownSkillCopy = ({
  access,
  lookAtDraft,
}: ShownSkillCopyOptions): SkillState =>
  access === "content" || lookAtDraft ? "draft" : "published";

/** How a file of a skill's draft differs from the published folder. */
export type SkillDraftFileChange = "added" | "changed" | "deleted" | "renamed";

type SkillDraftFilePlace = {
  /** The draft holds a text of its own for the file. */
  content: boolean;
  /** Where the draft has the file; null once deleted. */
  path: string | null;
  /** Where the file is published; null for a new one. */
  publishedPath: string | null;
};

/** Null: the draft has nothing of the file that is not published. */
export const skillFileChangeOf = ({
  content,
  path,
  publishedPath,
}: SkillDraftFilePlace): SkillDraftFileChange | null => {
  if (path === null) {
    return "deleted";
  }
  if (publishedPath === null) {
    return "added";
  }
  if (path !== publishedPath) {
    return "renamed";
  }
  // Without a text of its own the file moved, and was published there since.
  return content ? "changed" : null;
};

/** The published state of a skill that has never been published. */
export const SKILL_NOT_PUBLISHED_CODE = "skill_not_published";

/** Publish found nothing in the skill's draft that is not published yet. */
export const SKILL_NOTHING_TO_PUBLISH_CODE = "skill_nothing_to_publish";

/**
 * The published instructions changed after the skill's draft changed them, so
 * publishing needs a choice between the two.
 */
export const SKILL_DRAFT_CONFLICT_CODE = "skill_draft_conflict";

/** A skill holds more than one archive download may carry. */
export const SKILL_EXPORT_TOO_LARGE_CODE = "skill_export_too_large";

/**
 * Why a proposal review was refused because the proposal or the skill moved
 * on since the reviewer loaded it: its author took it back as a draft,
 * someone else already decided it, or the skill changed after the proposal's
 * base revision, so the proposal must be updated to the current version
 * (its diff then shows the newer edits) before anyone accepts it.
 */
export const SKILL_PROPOSAL_REVIEW_REFUSAL_CODE = {
  notSubmitted: "skill_proposal_not_submitted",
  alreadyDecided: "skill_proposal_already_decided",
  baseChanged: "skill_proposal_base_changed",
  draftChanged: "skill_proposal_draft_changed",
} as const;

/**
 * The author of a proposal asked to accept it. Someone else who manages the
 * skill decides; an author who is its only manager edits the skill directly
 * or deletes the proposal.
 */
export const SKILL_PROPOSAL_SELF_REVIEW_CODE = "skill_proposal_self_review";

/** A proposal's text cannot be saved to the draft by this request. */
export const SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE = {
  /** The request changes something else too. */
  combined: "skill_proposal_take_over_combined",
  /** The proposal is published on its own date, with the law it follows. */
  lawChange: "skill_proposal_take_over_law_change",
  /** The proposal has the text it started from. */
  unchanged: "skill_proposal_take_over_unchanged",
} as const;

/** No proposal with that id hangs off the skill in the caller's organization. */
export const SKILL_PROPOSAL_NOT_FOUND_CODE = "skill_proposal_not_found";

export type SkillProposalReviewRefusal =
  (typeof SKILL_PROPOSAL_REVIEW_REFUSAL_CODE)[keyof typeof SKILL_PROPOSAL_REVIEW_REFUSAL_CODE];

/**
 * The kinds of name a skill draft is checked for before it is stored. A name
 * in a skill reaches everyone the skill is shared with, so the author approves
 * each one.
 */
export const SKILL_DRAFT_NAME_KINDS = ["person", "organization"] as const;

export type SkillDraftNameKind = (typeof SKILL_DRAFT_NAME_KINDS)[number];

/**
 * Path grammar for a skill resource, shared by producers and editors: any
 * folder and case (the Agent Skills spec allows any files beside SKILL.md),
 * relative, no empty, `.` or `..` segment, no control or format characters,
 * no backslash or any of `< > : " | ? *`, no segment that starts or ends with whitespace
 * or ends with a dot. `@stll/skills/format` holds the same pattern.
 */
export const SKILL_RESOURCE_PATH_PATTERN =
  /^(?!\.[sS][tT][eE][lL][lL][aA](?:\/|$))(?!\.\.?(?:\/|$))[^\s/\\<>:"|?*\p{Cc}\p{Cf}](?:[^/\\<>:"|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*[^\s./\\<>:"|?*\p{Cc}\p{Cf}])?(?:\/(?!\.\.?(?:\/|$))[^\s/\\<>:"|?*\p{Cc}\p{Cf}](?:[^/\\<>:"|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*[^\s./\\<>:"|?*\p{Cc}\p{Cf}])?)*$/u;

/**
 * The document a chat composer has open, as far as the chat's tools care:
 * an entity-backed file in the editor, an unsaved generated draft, or a
 * template in Template Studio.
 */
export const CHAT_SKILL_DOCUMENT = {
  draft: "draft",
  file: "file",
  template: "template",
} as const;

export type ChatSkillDocument =
  (typeof CHAT_SKILL_DOCUMENT)[keyof typeof CHAT_SKILL_DOCUMENT];

/**
 * What a chat would have to change for a skill to become available in it:
 * send without anonymization, turn on web search, open a document, have the
 * open document's AI edits queued for review, open the chat in a matter, or
 * connect the browser extension.
 */
export const CHAT_SKILL_CONTEXT_NEED = {
  browserExtension: "browser_extension",
  document: "document",
  matter: "matter",
  rawSendMode: "raw_send_mode",
  reviewEdits: "review_edits",
  webSearch: "web_search",
} as const;

export type ChatSkillContextNeed =
  (typeof CHAT_SKILL_CONTEXT_NEED)[keyof typeof CHAT_SKILL_CONTEXT_NEED];

/** Another skill of the organization has this name or slash command. */
export const SKILL_NAME_TAKEN_CODE = "skill_name_taken";
