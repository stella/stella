import type { ComponentProps } from "react";

import { useTranslations } from "use-intl";

import { footnoteParts } from "@stll/decision-reader/decision-text.logic";
import {
  BlockRenderer,
  documentTargets,
  ReaderDocumentTargets,
  ReaderNoteTargets,
} from "@stll/decision-reader/document-ast-text";
import type { Block } from "@stll/legal-ast/document-ast";
import { Heading } from "@stll/ui/heading";

import { useFormatter } from "@/i18n/formatting-context";

import type { LibrarySection } from "../library-queries";

type LibrarySectionTextProps = {
  blocks: readonly Block[];
  notes: readonly (Pick<LibrarySection["notes"][number], "label" | "noteId"> & {
    blocks: readonly Block[];
  })[];
} & Pick<
  ComponentProps<typeof BlockRenderer>,
  "activeMatchIndex" | "anchorsByPieceId" | "rangesByPieceId"
>;

export const LibrarySectionText = ({
  blocks,
  notes,
  ...marks
}: LibrarySectionTextProps) => {
  const t = useTranslations();
  const format = useFormatter();
  // DOCX stores references as bracketed superscripts. Keep a repeated
  // label as text unless the source itself supplied an explicit link.
  const targets = new Map<string, string | null>();
  for (const note of notes) {
    const marker = `[${note.label}]`;
    targets.set(
      marker,
      targets.has(marker) ? null : (note.blocks.at(0)?.anchorId ?? null),
    );
  }
  // PDF note bodies remain in printed order among page blocks. DOCX
  // supplies a separate list of note bodies for the section.
  const noteBlocks = notes.flatMap((note) => note.blocks);
  const { headIds, backJumpAnchorByLastId } = footnoteParts([
    ...blocks,
    ...noteBlocks,
  ]);
  const renderBlock = (block: Block) => (
    <BlockRenderer
      key={block.id}
      {...marks}
      block={block}
      noteHead={headIds.has(block.id)}
      noteBackJumpTo={backJumpAnchorByLastId.get(block.id)}
      variant="library-book"
    />
  );
  return (
    <ReaderDocumentTargets
      value={documentTargets(blocks, { blocks: noteBlocks, marks: targets })}
    >
      <ReaderNoteTargets value={targets}>
        {blocks.map(renderBlock)}
      </ReaderNoteTargets>
      {notes.length > 0 ? (
        <section className="mt-6 flex flex-col gap-3 border-t pt-6">
          <Heading level={2} tone="muted" variant="note">
            {t("internalLibrary.footnotesHeading")} (
            {format.number(notes.length)})
          </Heading>
          <div className="flex flex-col gap-2.5" role="list">
            {notes.map((note) => (
              <div key={note.noteId} data-reader-note="" role="listitem">
                {note.blocks.map(renderBlock)}
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </ReaderDocumentTargets>
  );
};
