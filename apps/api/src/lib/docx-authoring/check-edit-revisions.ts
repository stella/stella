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
 * new date, so they form new groups of their own.
 */

export const DOCX_EDIT_REVISION_FAILURES = {
  /** Another author's revision appeared or gained content. */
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
    "tracked changes to another author. The document is unchanged; edit text " +
    "away from other authors' tracked changes, or edit the document manually.",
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

const W_NS = OOXML_NS.w;
const MC_NS = OOXML_NS.mc;

/** Parts that hold document stories and so may carry tracked changes. */
const STORY_PART_PATH =
  /^word\/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml$/u;

const CONTENT_REVISION_ELEMENTS = new Set(["ins", "del", "moveFrom", "moveTo"]);
const INSERTION_KINDS = new Set(["ins", "moveTo"]);
const REMOVAL_KINDS = new Set(["del", "moveFrom"]);
const TEXT_ELEMENTS = new Set(["t", "delText", "instrText", "delInstrText"]);
/**
 * Run children that render as content. Layout caches
 * (`lastRenderedPageBreak`) and annotation anchors (`commentReference`) are
 * left out: an engine may add or drop them without changing content.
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

const REVISION_SCOPE = {
  content: "content",
  paragraphMark: "paragraph-mark",
} as const;

type RevisionScope = (typeof REVISION_SCOPE)[keyof typeof REVISION_SCOPE];

type Revision = {
  key: string;
  kind: string;
  acting: boolean;
};

/** Content units per group key: characters, inline objects, marks. */
type Tally = Map<string, Map<string, number>>;

type RevisionProfile = {
  /** Every other author's revision group and the content it covers. */
  foreign: Tally;
  /** Acting-author insertions nested in another author's removal. */
  insertedInForeignRemoval: Tally;
  /** Acting-author insertions in a paragraph another author deleted in full. */
  insertedInForeignDeletedParagraph: Tally;
};

const tally = (counts: Tally, key: string, unit: string) => {
  const units = counts.get(key) ?? new Map<string, number>();
  units.set(unit, (units.get(unit) ?? 0) + 1);
  counts.set(key, units);
};

/** Whether `output` holds any unit more often than `input` under one key. */
const exceeds = (output: Tally, input: Tally): boolean => {
  for (const [key, units] of output) {
    const allowed = input.get(key);
    for (const [unit, count] of units) {
      if (count > (allowed?.get(unit) ?? 0)) {
        return true;
      }
    }
  }
  return false;
};

type Frame =
  | { role: "plain"; name: string }
  | { role: "revision"; name: string }
  | { role: "paragraph"; name: string }
  | { role: "run"; name: string }
  | { role: "text"; name: string }
  | { role: "skipped"; name: string };

type ParagraphState = {
  foreignMarkRemoval: boolean;
  actingMark: boolean;
  /** Any content outside acting insertions and other authors' removals. */
  keepsContent: boolean;
  /** Acting-insertion units, tallied at close if the paragraph is deleted. */
  actingInsertions: { key: string; unit: string }[];
};
type RunState = { formatting: Revision | null };

const attribute = (tag: SaxesTagNS, local: string): string => {
  for (const value of Object.values(tag.attributes)) {
    if (value.uri === W_NS && value.local === local) {
      return value.value;
    }
  }
  return "";
};

const readRevision = (
  tag: SaxesTagNS,
  scope: RevisionScope,
  actingAuthor: string,
): Revision => {
  const author = attribute(tag, "author");
  const date = attribute(tag, "date");
  return {
    key: [scope, tag.local, author, date].join("\u0000"),
    kind: tag.local,
    acting: author === actingAuthor,
  };
};

/** Property containers (`w:rPr`, `w:trPr`, `w:pPrChange`, ...). */
const isPropertyContainer = (name: string): boolean =>
  name.endsWith("Pr") || name.endsWith("PrChange") || name.endsWith("PrEx");

/**
 * Streams one story part into `profile`. Linear in the part: one pass, no
 * tree, and per-unit work bounded by the depth of nested revisions.
 */
const readStoryPart = ({
  xml,
  actingAuthor,
  profile,
}: {
  xml: string;
  actingAuthor: string;
  profile: RevisionProfile;
}): Result<void, DocxEditRevisionError> => {
  const parser = new SaxesParser({ xmlns: true });
  const frames: Frame[] = [];
  const openRevisions: Revision[] = [];
  const paragraphs: ParagraphState[] = [];
  const runs: RunState[] = [];
  // `mc:Fallback` repeats its `mc:Choice` content for older readers; an
  // engine may add or drop it, so it is not read.
  let skippedDepth = 0;
  let failure: unknown = null;

  const record = (unit: string) => {
    const formatting = runs.at(-1)?.formatting;
    const chain =
      formatting === null || formatting === undefined
        ? openRevisions
        : [...openRevisions, formatting];
    let actingInsertion: Revision | null = null;
    let foreignRemoval = false;
    for (const revision of chain) {
      if (revision.acting) {
        if (INSERTION_KINDS.has(revision.kind)) {
          actingInsertion = revision;
        }
      } else {
        tally(profile.foreign, revision.key, unit);
        foreignRemoval ||= REMOVAL_KINDS.has(revision.kind);
      }
    }
    const paragraph = paragraphs.at(-1);
    if (actingInsertion === null) {
      if (paragraph && !foreignRemoval) {
        paragraph.keepsContent = true;
      }
      return;
    }
    for (const revision of chain) {
      if (!revision.acting && REMOVAL_KINDS.has(revision.kind)) {
        tally(
          profile.insertedInForeignRemoval,
          `${actingInsertion.key}\u0001${revision.key}`,
          unit,
        );
      }
    }
    paragraph?.actingInsertions.push({ key: actingInsertion.key, unit });
  };

  const open = (tag: SaxesTagNS): Frame => {
    if (skippedDepth > 0 || (tag.uri === MC_NS && tag.local === "Fallback")) {
      skippedDepth += 1;
      return { role: "skipped", name: tag.local };
    }
    const parent = frames.at(-1)?.name ?? "";
    if (tag.uri === MC_NS) {
      // `mc:AlternateContent` / `mc:Choice` are transparent: a drawing reads
      // as a run child whether or not an engine keeps the wrapper.
      return { role: "plain", name: parent };
    }
    if (tag.uri !== W_NS) {
      return { role: "plain", name: "" };
    }
    const name = tag.local;
    const grandparent = frames.at(-2)?.name ?? "";
    if (name === "p") {
      paragraphs.push({
        foreignMarkRemoval: false,
        actingMark: false,
        keepsContent: false,
        actingInsertions: [],
      });
      return { role: "paragraph", name };
    }
    if (name === "r") {
      runs.push({ formatting: null });
      return { role: "run", name };
    }
    if (CONTENT_REVISION_ELEMENTS.has(name)) {
      if (parent === "rPr" && grandparent === "pPr") {
        const revision = readRevision(
          tag,
          REVISION_SCOPE.paragraphMark,
          actingAuthor,
        );
        const paragraph = paragraphs.at(-1);
        if (revision.acting) {
          if (paragraph) {
            paragraph.actingMark = true;
          }
        } else {
          // Matched by count per group, not by paragraph: a split gives the
          // half that keeps the mark a new paraId, so paragraph identity
          // would refuse ordinary splits. The cost: one edit that resolves
          // such a mark revision and fabricates an identically stamped one
          // elsewhere goes unnoticed.
          tally(profile.foreign, revision.key, PARAGRAPH_MARK_UNIT);
          if (paragraph && REMOVAL_KINDS.has(revision.kind)) {
            paragraph.foreignMarkRemoval = true;
          }
        }
        return { role: "plain", name };
      }
      if (isPropertyContainer(parent)) {
        // Table row and cell revisions are not checked.
        return { role: "plain", name };
      }
      openRevisions.push(
        readRevision(tag, REVISION_SCOPE.content, actingAuthor),
      );
      return { role: "revision", name };
    }
    if (name === "rPrChange" && parent === "rPr" && grandparent === "r") {
      const run = runs.at(-1);
      if (run) {
        run.formatting = readRevision(
          tag,
          REVISION_SCOPE.content,
          actingAuthor,
        );
      }
      return { role: "plain", name };
    }
    if (parent === "r" && TEXT_ELEMENTS.has(name)) {
      return { role: "text", name };
    }
    if (parent === "r" && INLINE_OBJECT_ELEMENTS.has(name)) {
      record(`<${name}>`);
    }
    return { role: "plain", name };
  };

  const close = (frame: Frame) => {
    switch (frame.role) {
      case "skipped": {
        skippedDepth -= 1;
        return;
      }
      case "revision": {
        openRevisions.pop();
        return;
      }
      case "paragraph": {
        const paragraph = paragraphs.pop();
        if (
          paragraph?.foreignMarkRemoval === true &&
          !paragraph.actingMark &&
          !paragraph.keepsContent
        ) {
          for (const { key, unit } of paragraph.actingInsertions) {
            tally(profile.insertedInForeignDeletedParagraph, key, unit);
          }
        }
        return;
      }
      case "run": {
        runs.pop();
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

  parser.on("error", (error) => {
    failure ??= error;
  });
  parser.on("opentag", (tag) => {
    frames.push(open(tag));
  });
  parser.on("closetag", () => {
    const frame = frames.pop();
    if (frame) {
      close(frame);
    }
  });
  parser.on("text", (text) => {
    if (frames.at(-1)?.role === "text") {
      for (const unit of text) {
        record(unit);
      }
    }
  });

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

const readRevisionProfile = async (
  bytes: ArrayBuffer | Uint8Array,
  actingAuthor: string,
): Promise<Result<RevisionProfile, DocxEditRevisionError>> => {
  const profile: RevisionProfile = {
    foreign: new Map(),
    insertedInForeignRemoval: new Map(),
    insertedInForeignDeletedParagraph: new Map(),
  };
  const parts = await Result.tryPromise({
    try: async () => {
      const archive = await loadDocxArchive(bytes);
      const paths = archive.zip
        .paths()
        .filter((path) => STORY_PART_PATH.test(path));
      return await Promise.all(
        paths.map(async (path) => await archive.readEntryString(path)),
      );
    },
    catch: (cause) =>
      revisionError(DOCX_EDIT_REVISION_FAILURES.unreadableDocument, cause),
  });
  if (Result.isError(parts)) {
    return Result.err(parts.error);
  }
  for (const xml of parts.value) {
    if (xml === null) {
      return panic("A listed DOCX archive entry could not be found");
    }
    const read = readStoryPart({ xml, actingAuthor, profile });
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
  /** The author every revision the edit adds must carry. */
  actingAuthor: string;
};

/**
 * Refuses an edited DOCX that breaks a tracked-change invariant:
 *
 * 1. Another author's revision group never appears or gains content in the
 *    output; it may shrink or vanish (the edit accepted or rejected it). A
 *    paragraph-mark revision counts as one unit, so another author's mark
 *    revisions in a group may only fall in number. Run formatting changes
 *    (`w:rPrChange`) are groups like any other.
 * 2. No new acting-author insertion sits inside another author's `w:del` or
 *    `w:moveFrom`.
 * 3. No new acting-author insertion sits in a paragraph another author
 *    deleted in full: its mark carries another author's removal and all its
 *    other content (if any) sits inside other authors' `w:del` or
 *    `w:moveFrom`, unless the acting author also revised that mark. A
 *    deleted mark alone means the paragraphs are meant to merge, so editing
 *    its text is fine.
 *
 * "New" means not already present in the source under the same groups, so
 * an earlier session's revisions never fail a later edit.
 */
export const checkDocxEditRevisions = async ({
  source,
  output,
  actingAuthor,
}: CheckDocxEditRevisionsInput): Promise<
  Result<void, DocxEditRevisionError>
> => {
  const [sourceProfile, outputProfile] = await Promise.all([
    readRevisionProfile(source, actingAuthor),
    readRevisionProfile(output, actingAuthor),
  ]);
  if (Result.isError(sourceProfile)) {
    return Result.err(sourceProfile.error);
  }
  if (Result.isError(outputProfile)) {
    return Result.err(outputProfile.error);
  }
  const before = sourceProfile.value;
  const after = outputProfile.value;
  // The specific placement failures first: such text also lands in another
  // author's group, which the authorship rule would report less precisely.
  if (
    exceeds(after.insertedInForeignRemoval, before.insertedInForeignRemoval)
  ) {
    return Result.err(
      revisionError(DOCX_EDIT_REVISION_FAILURES.insertionInForeignRemoval),
    );
  }
  if (
    exceeds(
      after.insertedInForeignDeletedParagraph,
      before.insertedInForeignDeletedParagraph,
    )
  ) {
    return Result.err(
      revisionError(
        DOCX_EDIT_REVISION_FAILURES.insertionInForeignDeletedParagraph,
      ),
    );
  }
  if (exceeds(after.foreign, before.foreign)) {
    return Result.err(
      revisionError(DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged),
    );
  }
  return Result.ok();
};
