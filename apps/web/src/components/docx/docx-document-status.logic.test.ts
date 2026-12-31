import { describe, expect, test } from "bun:test";

import { keysOf } from "@/lib/arrays";

import {
  docxStatusNeedsAttention,
  resolveDocxDocumentStatus,
  shownDocxDocumentStatus,
} from "./docx-document-status.logic";
import type { DocxDocumentStatus } from "./docx-document-status.logic";
import { DOCX_EDITOR_SLOT } from "./docx-editor-host.logic";
import { ROOM_CONNECTING } from "./folio-collaboration-lifecycle";
import {
  DOCX_TIMING_SURFACE,
  type DocxEditorSurface,
} from "./use-docx-editor-viewport";

const STATUSES = keysOf({
  copyKept: true,
  finishing: true,
  loading: true,
  reconnecting: true,
  saved: true,
  saveFailed: true,
  saving: true,
  storageFull: true,
  synced: true,
  viewOnly: true,
} satisfies Record<DocxDocumentStatus, true>);
const SURFACES = keysOf(DOCX_TIMING_SURFACE);
const HEADERS = Object.values(DOCX_EDITOR_SLOT);

const headersShowing = (
  status: DocxDocumentStatus,
  surface: DocxEditorSurface,
  isPhone: boolean,
) =>
  HEADERS.filter(
    (header) =>
      shownDocxDocumentStatus({ header, isPhone, status, surface }) !== null,
  );

describe("where the status of a document stands", () => {
  test.each(STATUSES)(
    "a computer says %s once, above the document",
    (status) => {
      expect(headersShowing(status, "fullView", false)).toEqual([
        DOCX_EDITOR_SLOT.main,
      ]);
      expect(headersShowing(status, "inspector", false)).toEqual([
        DOCX_EDITOR_SLOT.inspector,
      ]);
    },
  );

  test.each(STATUSES)(
    "a phone's headers say %s only when it asks for something",
    (status) => {
      // A finish is said above the menu the person leaves by.
      const isInHeaders =
        docxStatusNeedsAttention(status) && status !== "finishing";
      for (const surface of SURFACES) {
        expect(headersShowing(status, surface, true)).toEqual(
          isInHeaders ? HEADERS : [],
        );
      }
    },
  );

  test("a failed save, a kept copy, a lost connection and a finish ask for something", () => {
    expect(STATUSES.filter(docxStatusNeedsAttention)).toEqual([
      "copyKept",
      "finishing",
      "reconnecting",
      "saveFailed",
      "storageFull",
    ]);
  });
});

describe("what the document says", () => {
  const solo = {
    autosaveStatus: "synced",
    collaborationState: ROOM_CONNECTING,
    isFinishing: false,
    isLoadingDraft: false,
    isUnlocked: true,
  } as const;

  test("a document that is only read says nothing", () => {
    expect(
      resolveDocxDocumentStatus({ ...solo, isUnlocked: false }),
    ).toBeNull();
  });

  test("an edited document says how its last save went", () => {
    expect(resolveDocxDocumentStatus(solo)).toBe("saved");
    expect(
      resolveDocxDocumentStatus({ ...solo, autosaveStatus: "pending" }),
    ).toBe("saving");
    expect(
      resolveDocxDocumentStatus({ ...solo, autosaveStatus: "failed" }),
    ).toBe("saveFailed");
    expect(
      resolveDocxDocumentStatus({ ...solo, autosaveStatus: "storageFull" }),
    ).toBe("storageFull");
    expect(resolveDocxDocumentStatus({ ...solo, autosaveStatus: "kept" })).toBe(
      "copyKept",
    );
  });

  test("a document whose edit is ending says it until the answer is there", () => {
    // The editor is locked by then, and its last checkpoint is stored.
    expect(
      resolveDocxDocumentStatus({
        ...solo,
        isFinishing: true,
        isUnlocked: false,
      }),
    ).toBe("finishing");
  });

  test("a draft that is still opening says so", () => {
    expect(resolveDocxDocumentStatus({ ...solo, isLoadingDraft: true })).toBe(
      "loading",
    );
  });
});
