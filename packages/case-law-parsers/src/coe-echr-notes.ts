import type { Document, Element } from "slimdom";

import type { Inline, ParagraphNote } from "@stll/legal-ast/document-ast";

import {
  formatWordNumber,
  integer,
  readWordInlineText,
  wordAttr,
  wordChild,
  wordDescendants,
  type WordVisibleChildren,
} from "./coe-echr-word";

type NoteKind = "footnote" | "endnote";
type NoteBody = { source: Element; membership: ParagraphNote };
type WordNoteDiagnostic = {
  type: "unsupported-note-number-format";
  noteKind: NoteKind;
  format: string;
};

type WordNotesParts = {
  settings: Document | undefined;
  footnotes: Document | undefined;
  endnotes: Document | undefined;
};

const customMarkOf = (
  reference: Element,
  visibleChildren: WordVisibleChildren,
): string | undefined => {
  const flag = wordAttr(reference, "customMarkFollows");
  if (
    flag === undefined ||
    flag === "0" ||
    flag === "false" ||
    flag === "off"
  ) {
    return undefined;
  }
  const run = reference.parentElement;
  if (run === null) {
    return "";
  }
  const siblings = visibleChildren(run);
  const index = siblings.indexOf(reference);
  const next = index === -1 ? undefined : siblings.at(index + 1);
  const inlineMark = readWordInlineText(next)?.trim();
  if (inlineMark !== undefined) {
    return inlineMark;
  }
  const parent = run.parentElement;
  if (parent === null) {
    return "";
  }
  const runs = visibleChildren(parent);
  const runIndex = runs.indexOf(run);
  const nextRun = runIndex === -1 ? undefined : runs.at(runIndex + 1);
  return nextRun === undefined
    ? ""
    : (visibleChildren(nextRun)
        .map(readWordInlineText)
        .find((text) => text !== undefined)
        ?.trim() ?? "");
};

export const createWordNoteReader = (
  { settings, footnotes, endnotes }: WordNotesParts,
  body: Element,
  visibleChildren: WordVisibleChildren,
) => {
  const sections = wordDescendants(body, "sectPr").filter(
    (element) =>
      element.parentElement === body ||
      (element.parentElement?.localName === "pPr" &&
        element.parentElement.parentElement?.localName === "p"),
  );
  let section = 0;
  const inReferenceOrder: NoteBody[] = [];
  const diagnostics: WordNoteDiagnostic[] = [];
  let issue: string | undefined;
  const reader = (kind: NoteKind, document: Document | undefined) => {
    const config =
      settings === undefined
        ? undefined
        : wordDescendants(settings, `${kind}Pr`).at(0);
    const setting = (name: string) =>
      wordAttr(wordChild(wordChild(sections.at(section), `${kind}Pr`), name)) ??
      wordAttr(wordChild(config, name));
    const start = () => integer(setting("numStart")) ?? 1;
    let number = start();
    const unsupported = new Set<string>();
    const nextNumberLabel = () => {
      const format = setting("numFmt") ?? "decimal";
      const value = number++;
      const label = formatWordNumber(value, format);
      if (label !== undefined) {
        return label;
      }
      if (!unsupported.has(format)) {
        unsupported.add(format);
        diagnostics.push({
          type: "unsupported-note-number-format",
          noteKind: kind,
          format,
        });
      }
      return String(value);
    };
    const sources = new Map<string, Element>();
    for (const source of document === undefined
      ? []
      : wordDescendants(document, kind)) {
      const id = wordAttr(source, "id");
      const type = wordAttr(source, "type");
      if (id !== undefined && (type === undefined || type === "normal")) {
        sources.set(id, source);
      }
    }
    const seen = new Map<string, NoteBody>();
    const reference = (element: Element): Inline[] => {
      const id = wordAttr(element, "id");
      const source = id === undefined ? undefined : sources.get(id);
      if (id === undefined || source === undefined) {
        issue ??= `HUDOC Word document has an unresolved ${kind} reference`;
        return [];
      }
      const customMark = customMarkOf(element, visibleChildren);
      if (customMark === "") {
        issue ??= `HUDOC Word document has an unresolved custom ${kind} mark`;
        return [];
      }
      let note = seen.get(id);
      if (note === undefined) {
        const label = customMark ?? nextNumberLabel();
        note = {
          source,
          membership: { type: "footnote", label, noteId: `${kind}-${id}` },
        };
        seen.set(id, note);
        inReferenceOrder.push(note);
      }
      return customMark === undefined && note.membership.label !== ""
        ? [
            {
              type: "superscript",
              children: [{ type: "text", text: `[${note.membership.label}]` }],
            },
          ]
        : [];
    };
    return {
      reference,
      sectionBreak: () => {
        const restart = setting("numRestart");
        const beginsNewPage =
          wordAttr(wordChild(sections.at(section), "type")) !== "continuous";
        if (
          restart === "eachSect" ||
          (restart === "eachPage" && beginsNewPage)
        ) {
          number = start();
        }
      },
      pageBreak: () => {
        if (setting("numRestart") === "eachPage") {
          number = start();
        }
      },
    };
  };
  const footnote = reader("footnote", footnotes);
  const endnote = reader("endnote", endnotes);
  return {
    reference: (node: Element, kind: NoteKind) =>
      (kind === "footnote" ? footnote : endnote).reference(node),
    sectionBreak: () => {
      section += 1;
      footnote.sectionBreak();
      endnote.sectionBreak();
    },
    pageBreak: () => {
      footnote.pageBreak();
      endnote.pageBreak();
    },
    inReferenceOrder,
    diagnostics,
    issue: () => issue,
  };
};
