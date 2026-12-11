import { panic, Result, TaggedError } from "better-result";
import { SaxesParser } from "saxes";
import type { SaxesTagNS } from "saxes";

import { OOXML_NS } from "@stll/docx-utils";
import { declareFingerprintFields } from "@stll/errors";

import { loadDocxArchive } from "@/api/lib/docx-archive";

/**
 * Tracked-change invariants an automatic edit must keep, checked on the
 * edited DOCX against the DOCX the edit started from before a version is
 * written. The check reads the WordprocessingML itself, never the engine that
 * produced the edit, so an engine defect cannot vouch for its own output.
 *
 * Revisions are compared as groups, never by `w:id`: engines renumber, split
 * and merge revision elements. A group is (scope, kind, author, date), and
 * its content is the multiset of characters and inline objects it covers.
 * Splitting or merging pieces of one revision keeps that multiset; accepting
 * or rejecting part of it shrinks it. The acting author's own edits carry a
 * new date, so they form new groups of their own. Comments are groups too,
 * one per author.
 */

export const DOCX_EDIT_REVISION_FAILURES = {
  /** Another author's revision or comment appeared or gained content. */
  foreignRevisionChanged: "foreign-revision-changed",
  /** New acting-author text sits inside another author's pending removal. */
  insertionInForeignRemoval: "insertion-in-foreign-removal",
  /**
   * New acting-author text sits in a paragraph another author deleted in
   * full, so it survives that deletion and joins the next paragraph.
   */
  insertionInForeignDeletedParagraph: "insertion-in-foreign-deleted-paragraph",
  /** The tracked changes of either document could not be read. */
  unreadableDocument: "unreadable-document",
} as const;

export type DocxEditRevisionFailure =
  (typeof DOCX_EDIT_REVISION_FAILURES)[keyof typeof DOCX_EDIT_REVISION_FAILURES];

const FAILURE_MESSAGES = {
  [DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged]:
    "The edit was not saved: the edited document attributed new or changed " +
    "tracked changes or comments to another author. The document is " +
    "unchanged; edit text away from other authors' tracked changes, or edit " +
    "the document manually.",
  [DOCX_EDIT_REVISION_FAILURES.insertionInForeignRemoval]:
    "The edit was not saved: it placed new text inside text another author " +
    "has deleted or moved away, where it would vanish once that change is " +
    "accepted. Edit text outside the other author's pending deletion.",
  [DOCX_EDIT_REVISION_FAILURES.insertionInForeignDeletedParagraph]:
    "The edit was not saved: it added text to a paragraph another author " +
    "has deleted entirely, so the text would run into the next paragraph " +
    "once that deletion is accepted. Edit a different paragraph, or ask the " +
    "user to accept or reject that deletion first.",
  [DOCX_EDIT_REVISION_FAILURES.unreadableDocument]:
    "The edit was not saved: the tracked changes of the document could not " +
    "be read to verify it. The document is unchanged.",
} as const satisfies Record<DocxEditRevisionFailure, string>;

class DocxEditRevisionError extends TaggedError("DocxEditRevisionError")<{
  reason: DocxEditRevisionFailure;
  message: string;
  cause?: unknown;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const revisionError = (reason: DocxEditRevisionFailure, cause?: unknown) =>
  new DocxEditRevisionError({
    reason,
    message: FAILURE_MESSAGES[reason],
    ...(cause === undefined ? {} : { cause }),
  });

/**
 * A refused edit. `error` is fit for telemetry. `location` names the part
 * and paragraph a placement failure sits in (never document text), for
 * whoever can retarget the edit; it stays out of the error so telemetry
 * never records it.
 */
type DocxEditRevisionRefusal = {
  error: DocxEditRevisionError;
  location: string | null;
};

const refusal = (
  reason: DocxEditRevisionFailure,
  location: string | null = null,
): DocxEditRevisionRefusal => ({ error: revisionError(reason), location });

const W_NS = OOXML_NS.w;
const W14_NS = OOXML_NS.w14;
const MC_NS = OOXML_NS.mc;

/** Parts that hold document stories, so may carry tracked changes. */
const STORY_PART_PATH =
  /^word\/(?:document|header\d+|footer\d+|footnotes|endnotes|comments)\.xml$/u;

const CONTENT_REVISION_ELEMENTS = new Set(["ins", "del", "moveFrom", "moveTo"]);
const INSERTION_KINDS = new Set(["ins", "moveTo"]);
const REMOVAL_KINDS = new Set(["del", "moveFrom"]);
const TEXT_ELEMENTS = new Set(["t", "delText", "instrText", "delInstrText"]);
/**
 * Run children that render as content. Layout caches
 * (`lastRenderedPageBreak`) and annotation anchors (`commentReference`,
 * `annotationRef`) are left out: an engine may add or drop them without
 * changing content.
 */
const INLINE_OBJECT_ELEMENTS = new Set([
  "tab",
  "ptab",
  "br",
  "cr",
  "sym",
  "drawing",
  "pict",
  "object",
  "footnoteReference",
  "endnoteReference",
  "noBreakHyphen",
  "softHyphen",
]);
const PARAGRAPH_MARK_UNIT = "<paragraph-mark>";
const COMMENT_UNIT = "<comment>";
/** What the engine writes for a tracked change or comment with no author. */
const UNKNOWN_AUTHOR = "Unknown";

const REVISION_SCOPE = {
  content: "content",
  paragraphMark: "paragraph-mark",
  comment: "comment",
} as const;

type RevisionScope = (typeof REVISION_SCOPE)[keyof typeof REVISION_SCOPE];

type Revision = {
  key: string;
  kind: string;
  acting: boolean;
};

type UnitCounts = Map<string, number>;

/** Content units per group key, with where the group was first seen. */
type Tally = Map<string, { units: UnitCounts; location: string }>;

type RevisionProfile = {
  /** Every other author's revision group and the content it covers. */
  foreign: Tally;
  /** Acting-author insertions nested in another author's removal. */
  insertedInForeignRemoval: Tally;
  /** Acting-author insertions in a paragraph another author deleted in full. */
  insertedInForeignDeletedParagraph: Tally;
};

const addCounts = ({
  tally,
  key,
  counts,
  location,
}: {
  tally: Tally;
  key: string;
  counts: UnitCounts;
  location: string;
}) => {
  const group = tally.get(key) ?? { units: new Map(), location };
  for (const [unit, count] of counts) {
    group.units.set(unit, (group.units.get(unit) ?? 0) + count);
  }
  tally.set(key, group);
};

const countUnits = (text: string): UnitCounts => {
  const counts: UnitCounts = new Map();
  for (const unit of text) {
    counts.set(unit, (counts.get(unit) ?? 0) + 1);
  }
  return counts;
};

/**
 * Where `output` holds a unit more often than `input` under one key, or
 * null when it never does.
 */
const firstExcess = (output: Tally, input: Tally): string | null => {
  for (const [key, { units, location }] of output) {
    const allowed = input.get(key)?.units;
    for (const [unit, count] of units) {
      if (count > (allowed?.get(unit) ?? 0)) {
        return location;
      }
    }
  }
  return null;
};

type Frame =
  | { role: "plain"; name: string }
  | { role: "revision"; name: string }
  | { role: "paragraph"; name: string }
  | { role: "run"; name: string }
  | { role: "text"; name: string }
  | { role: "comment"; name: string }
  | { role: "skipped"; name: string };

type ParagraphState = {
  location: string;
  foreignMarkRemoval: boolean;
  actingMark: boolean;
  /** Any content outside acting insertions and other authors' removals. */
  keepsContent: boolean;
  /** Acting insertions, tallied at close if the paragraph is deleted. */
  actingInsertions: { key: string; counts: UnitCounts }[];
};
type RunState = { formatting: Revision | null };

const attribute = (
  tag: SaxesTagNS,
  namespace: string,
  local: string,
): string | null => {
  for (const value of Object.values(tag.attributes)) {
    if (value.uri === namespace && value.local === local) {
      return value.value;
    }
  }
  return null;
};

/**
 * The author and date the engine serializes: a tracked change's author is
 * trimmed and an empty one becomes "Unknown"; its date is trimmed.
 */
const trackedChangeStamp = (tag: SaxesTagNS) => ({
  author: (attribute(tag, W_NS, "author") ?? "").trim() || UNKNOWN_AUTHOR,
  date: (attribute(tag, W_NS, "date") ?? "").trim(),
});

/**
 * A comment author as the engine reads it: an explicitly empty author
 * stays empty, a missing or blank one becomes "Unknown".
 */
const commentAuthor = (tag: SaxesTagNS): string => {
  const author = attribute(tag, W_NS, "author");
  return author === "" ? "" : author?.trim() || UNKNOWN_AUTHOR;
};

/** Property containers (`w:rPr`, `w:trPr`, `w:pPrChange`, ...). */
const isPropertyContainer = (name: string): boolean =>
  name.endsWith("Pr") || name.endsWith("PrChange") || name.endsWith("PrEx");

/** Reading state of one story part. */
type StoryReader = {
  part: string;
  /** Null when the edit has no author: then no revision is the edit's. */
  actingAuthor: string | null;
  profile: RevisionProfile;
  frames: Frame[];
  openRevisions: Revision[];
  paragraphs: ParagraphState[];
  runs: RunState[];
  /** The group of the other author's comment being read, if any. */
  foreignComment: string | null;
  paragraphCount: number;
  /**
   * Depth inside `mc:Fallback`, which repeats its `mc:Choice` content for
   * older readers; an engine may add or drop it, so it is not read.
   */
  skippedDepth: number;
};

const readRevision = (
  reader: StoryReader,
  tag: SaxesTagNS,
  scope: RevisionScope,
): Revision => {
  const { author, date } = trackedChangeStamp(tag);
  return {
    key: [scope, tag.local, author, date].join("\u0000"),
    kind: tag.local,
    acting: reader.actingAuthor !== null && author === reader.actingAuthor,
  };
};

/** Tallies the acting insertion `counts` sits in, if another author removes it. */
const recordActingInsertion = ({
  reader,
  insertion,
  counts,
  location,
}: {
  reader: StoryReader;
  insertion: Revision;
  counts: UnitCounts;
  location: string;
}) => {
  for (const revision of reader.openRevisions) {
    if (!revision.acting && REMOVAL_KINDS.has(revision.kind)) {
      addCounts({
        tally: reader.profile.insertedInForeignRemoval,
        key: `${insertion.key}\u0001${revision.key}`,
        counts,
        location,
      });
    }
  }
  const paragraph = reader.paragraphs.at(-1);
  if (
    paragraph?.foreignMarkRemoval === true &&
    !paragraph.actingMark &&
    !paragraph.keepsContent
  ) {
    paragraph.actingInsertions.push({ key: insertion.key, counts });
  }
};

/**
 * Records content under every group it belongs to. `units` is only counted
 * when some group is open, so plain text costs no allocation.
 */
const recordContent = (reader: StoryReader, units: () => UnitCounts) => {
  const { profile, openRevisions, foreignComment } = reader;
  const paragraph = reader.paragraphs.at(-1);
  const formatting = reader.runs.at(-1)?.formatting ?? null;
  const inRevision = openRevisions.length > 0 || formatting !== null;
  if (!inRevision && foreignComment === null) {
    if (paragraph) {
      paragraph.keepsContent = true;
    }
    return;
  }
  const counts = units();
  const location = paragraph?.location ?? reader.part;
  if (foreignComment !== null) {
    addCounts({
      tally: profile.foreign,
      key: foreignComment,
      counts,
      location,
    });
  }
  let insertion: Revision | null = null;
  let foreignRemoval = false;
  // The run's formatting change counts as one more open revision, read
  // without copying the stack.
  for (let index = 0; index <= openRevisions.length; index += 1) {
    const revision =
      index < openRevisions.length ? openRevisions.at(index) : formatting;
    if (!revision) {
      continue;
    }
    if (revision.acting) {
      if (INSERTION_KINDS.has(revision.kind)) {
        insertion = revision;
      }
      continue;
    }
    addCounts({ tally: profile.foreign, key: revision.key, counts, location });
    foreignRemoval ||= REMOVAL_KINDS.has(revision.kind);
  }
  if (insertion !== null) {
    recordActingInsertion({ reader, insertion, counts, location });
  } else if (paragraph && !foreignRemoval) {
    paragraph.keepsContent = true;
  }
};

const openParagraph = (reader: StoryReader, tag: SaxesTagNS): Frame => {
  reader.paragraphCount += 1;
  const paraId = attribute(tag, W14_NS, "paraId");
  reader.paragraphs.push({
    location: `${reader.part}, paragraph ${paraId === null ? `number ${reader.paragraphCount}` : `id ${paraId}`}`,
    foreignMarkRemoval: false,
    actingMark: false,
    keepsContent: false,
    actingInsertions: [],
  });
  return { role: "paragraph", name: tag.local };
};

const openComment = (reader: StoryReader, tag: SaxesTagNS): Frame => {
  const author = commentAuthor(tag);
  if (reader.actingAuthor === null || author !== reader.actingAuthor) {
    // A comment's date is not part of its group: the engine rewrites it
    // from `commentsExtensible` when it re-serializes the part.
    reader.foreignComment = [REVISION_SCOPE.comment, author].join("\u0000");
    addCounts({
      tally: reader.profile.foreign,
      key: reader.foreignComment,
      counts: new Map([[COMMENT_UNIT, 1]]),
      location: reader.part,
    });
  }
  return { role: "comment", name: tag.local };
};

const recordParagraphMark = (reader: StoryReader, tag: SaxesTagNS) => {
  const revision = readRevision(reader, tag, REVISION_SCOPE.paragraphMark);
  const paragraph = reader.paragraphs.at(-1);
  if (revision.acting) {
    if (paragraph) {
      paragraph.actingMark = true;
    }
    return;
  }
  // Matched by count per group, not by paragraph: a split gives the half
  // that keeps the mark a new paraId, so paragraph identity would refuse
  // ordinary splits. The cost: one edit that resolves such a mark revision
  // and fabricates an identically stamped one elsewhere goes unnoticed.
  addCounts({
    tally: reader.profile.foreign,
    key: revision.key,
    counts: new Map([[PARAGRAPH_MARK_UNIT, 1]]),
    location: paragraph?.location ?? reader.part,
  });
  if (paragraph && REMOVAL_KINDS.has(revision.kind)) {
    paragraph.foreignMarkRemoval = true;
  }
};

const openContentRevision = (reader: StoryReader, tag: SaxesTagNS): Frame => {
  const { frames } = reader;
  const parentName = frames.at(-1)?.name ?? "";
  // Only `w:p/w:pPr/w:rPr` holds the live mark; a mark revision inside
  // `w:pPrChange` records an earlier state.
  if (
    parentName === "rPr" &&
    frames.at(-2)?.name === "pPr" &&
    frames.at(-3)?.name === "p"
  ) {
    recordParagraphMark(reader, tag);
    return { role: "plain", name: tag.local };
  }
  if (isPropertyContainer(parentName)) {
    // Table row and cell revisions, and mark revisions recorded inside a
    // historical property change, are not checked.
    return { role: "plain", name: tag.local };
  }
  reader.openRevisions.push(readRevision(reader, tag, REVISION_SCOPE.content));
  return { role: "revision", name: tag.local };
};

const openElement = (reader: StoryReader, tag: SaxesTagNS): Frame => {
  if (
    reader.skippedDepth > 0 ||
    (tag.uri === MC_NS && tag.local === "Fallback")
  ) {
    reader.skippedDepth += 1;
    return { role: "skipped", name: tag.local };
  }
  const { frames } = reader;
  const parentName = frames.at(-1)?.name ?? "";
  if (tag.uri === MC_NS) {
    // `mc:AlternateContent` / `mc:Choice` are transparent: a drawing reads
    // as a run child whether or not an engine keeps the wrapper.
    return { role: "plain", name: parentName };
  }
  if (tag.uri !== W_NS) {
    return { role: "plain", name: "" };
  }
  const name = tag.local;
  if (name === "p") {
    return openParagraph(reader, tag);
  }
  if (name === "r") {
    reader.runs.push({ formatting: null });
    return { role: "run", name };
  }
  if (name === "comment" && parentName === "comments") {
    return openComment(reader, tag);
  }
  if (CONTENT_REVISION_ELEMENTS.has(name)) {
    return openContentRevision(reader, tag);
  }
  if (
    name === "rPrChange" &&
    parentName === "rPr" &&
    frames.at(-2)?.name === "r"
  ) {
    const run = reader.runs.at(-1);
    if (run) {
      run.formatting = readRevision(reader, tag, REVISION_SCOPE.content);
    }
    return { role: "plain", name };
  }
  if (parentName === "r" && TEXT_ELEMENTS.has(name)) {
    return { role: "text", name };
  }
  if (parentName === "r" && INLINE_OBJECT_ELEMENTS.has(name)) {
    recordContent(reader, () => new Map([[`<${name}>`, 1]]));
  }
  return { role: "plain", name };
};

const closeParagraph = (reader: StoryReader) => {
  const paragraph = reader.paragraphs.pop();
  if (
    paragraph?.foreignMarkRemoval !== true ||
    paragraph.actingMark ||
    paragraph.keepsContent
  ) {
    return;
  }
  for (const { key, counts } of paragraph.actingInsertions) {
    addCounts({
      tally: reader.profile.insertedInForeignDeletedParagraph,
      key,
      counts,
      location: paragraph.location,
    });
  }
};

const closeElement = (reader: StoryReader, frame: Frame) => {
  switch (frame.role) {
    case "skipped": {
      reader.skippedDepth -= 1;
      return;
    }
    case "revision": {
      reader.openRevisions.pop();
      return;
    }
    case "paragraph": {
      closeParagraph(reader);
      return;
    }
    case "run": {
      reader.runs.pop();
      return;
    }
    case "comment": {
      reader.foreignComment = null;
      return;
    }
    case "text":
    case "plain": {
      return;
    }
    default: {
      frame satisfies never;
      panic("Unhandled XML frame role");
    }
  }
};

type ReadStoryPartInput = {
  part: string;
  xml: string;
  actingAuthor: string | null;
  profile: RevisionProfile;
};

/**
 * Streams one story part into `profile`. Linear in the part: one pass, no
 * tree, text outside revisions and comments skipped at once, and per-chunk
 * work bounded by the depth of nested revisions.
 */
const readStoryPart = ({
  part,
  xml,
  actingAuthor,
  profile,
}: ReadStoryPartInput): Result<void, DocxEditRevisionError> => {
  const reader: StoryReader = {
    part,
    actingAuthor,
    profile,
    frames: [],
    openRevisions: [],
    paragraphs: [],
    runs: [],
    foreignComment: null,
    paragraphCount: 0,
    skippedDepth: 0,
  };
  const parser = new SaxesParser({ xmlns: true });
  let failure: unknown = null;
  parser.on("error", (error) => {
    failure ??= error;
  });
  parser.on("opentag", (tag) => {
    reader.frames.push(openElement(reader, tag));
  });
  parser.on("closetag", () => {
    const frame = reader.frames.pop();
    if (frame) {
      closeElement(reader, frame);
    }
  });
  const recordText = (text: string) => {
    if (reader.frames.at(-1)?.role === "text" && text.length > 0) {
      recordContent(reader, () => countUnits(text));
    }
  };
  parser.on("text", recordText);
  parser.on("cdata", recordText);
  const written = Result.try(() => {
    parser.write(xml).close();
  });
  if (Result.isError(written) || failure !== null) {
    return Result.err(
      revisionError(
        DOCX_EDIT_REVISION_FAILURES.unreadableDocument,
        Result.isError(written) ? written.error : failure,
      ),
    );
  }
  return Result.ok();
};

/** Reads one part at a time, so only one part's XML is held at once. */
const readRevisionProfile = async (
  bytes: ArrayBuffer | Uint8Array,
  actingAuthor: string | null,
): Promise<Result<RevisionProfile, DocxEditRevisionError>> => {
  const profile: RevisionProfile = {
    foreign: new Map(),
    insertedInForeignRemoval: new Map(),
    insertedInForeignDeletedParagraph: new Map(),
  };
  const unreadable = (cause: unknown) =>
    revisionError(DOCX_EDIT_REVISION_FAILURES.unreadableDocument, cause);
  const archive = await Result.tryPromise({
    try: async () => await loadDocxArchive(bytes),
    catch: unreadable,
  });
  if (Result.isError(archive)) {
    return Result.err(archive.error);
  }
  const parts = archive.value.zip
    .paths()
    .filter((path) => STORY_PART_PATH.test(path));
  for (const part of parts) {
    const xml = await Result.tryPromise({
      try: async () => await archive.value.readEntryString(part),
      catch: unreadable,
    });
    if (Result.isError(xml)) {
      return Result.err(xml.error);
    }
    if (xml.value === null) {
      return panic("A listed DOCX archive entry could not be found");
    }
    const read = readStoryPart({
      part,
      xml: xml.value,
      actingAuthor,
      profile,
    });
    if (Result.isError(read)) {
      return Result.err(read.error);
    }
  }
  return Result.ok(profile);
};

type CheckDocxEditRevisionsInput = {
  /** The DOCX the edit was applied to. */
  source: ArrayBuffer | Uint8Array;
  /** The DOCX the edit produced. */
  output: ArrayBuffer | Uint8Array;
  /**
   * The author every revision and comment the edit adds must carry, or null
   * when the edit has none: then every revision counts as another author's.
   */
  actingAuthor: string | null;
};

/**
 * Refuses an edited DOCX that breaks a tracked-change invariant:
 *
 * 1. Another author's revision group never appears or gains content in the
 *    output; it may shrink or vanish (the edit accepted or rejected it). A
 *    paragraph-mark revision counts as one unit, so another author's mark
 *    revisions in a group may only fall in number. Run formatting changes
 *    (`w:rPrChange`) are groups like any other, and so are another author's
 *    comments, so a new comment must carry the acting author.
 * 2. No new acting-author insertion sits inside another author's `w:del` or
 *    `w:moveFrom`.
 * 3. No new acting-author insertion sits in a paragraph another author
 *    deleted in full: its mark carries another author's removal and all its
 *    other content (if any) sits inside other authors' `w:del` or
 *    `w:moveFrom`, unless the acting author also revised that mark. A
 *    deleted mark alone means the paragraphs are meant to merge, so editing
 *    its text is fine.
 *
 * Authors and dates are compared as the engine serializes them. "New" means
 * not already present in the source under the same groups, so an earlier
 * session's revisions never fail a later edit.
 */
export const checkDocxEditRevisions = async ({
  source,
  output,
  actingAuthor,
}: CheckDocxEditRevisionsInput): Promise<
  Result<void, DocxEditRevisionRefusal>
> => {
  const acting = actingAuthor?.trim() || null;
  const sourceProfile = await readRevisionProfile(source, acting);
  if (Result.isError(sourceProfile)) {
    return Result.err({ error: sourceProfile.error, location: null });
  }
  const outputProfile = await readRevisionProfile(output, acting);
  if (Result.isError(outputProfile)) {
    return Result.err({ error: outputProfile.error, location: null });
  }
  const before = sourceProfile.value;
  const after = outputProfile.value;
  // The specific placement failures first: such text also lands in another
  // author's group, which the authorship rule would report less precisely.
  const nested = firstExcess(
    after.insertedInForeignRemoval,
    before.insertedInForeignRemoval,
  );
  if (nested !== null) {
    return Result.err(
      refusal(DOCX_EDIT_REVISION_FAILURES.insertionInForeignRemoval, nested),
    );
  }
  const deletedParagraph = firstExcess(
    after.insertedInForeignDeletedParagraph,
    before.insertedInForeignDeletedParagraph,
  );
  if (deletedParagraph !== null) {
    return Result.err(
      refusal(
        DOCX_EDIT_REVISION_FAILURES.insertionInForeignDeletedParagraph,
        deletedParagraph,
      ),
    );
  }
  if (firstExcess(after.foreign, before.foreign) !== null) {
    return Result.err(
      refusal(DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged),
    );
  }
  return Result.ok();
};
