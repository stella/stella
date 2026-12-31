import type { AutosaveStatus } from "./docx-edit-mode.logic";
import { DOCX_EDITOR_SLOT } from "./docx-editor-host.logic";
import type { DocxEditorSlotName } from "./docx-editor-host.logic";
import type {
  FolioCollaborationRoom,
  FolioCollaborationRoomState,
} from "./folio-collaboration-lifecycle";
import type { DocxEditorSurface } from "./use-docx-editor-viewport";

/** What an open document says about its own saving, in one word at a time. */
export type DocxDocumentStatus =
  | "loading"
  | "saving"
  /** The edit is ending, and whoever leaves the document waits for it. */
  | "finishing"
  | "saved"
  | "synced"
  | "saveFailed"
  | "storageFull"
  | "copyKept"
  | "reconnecting"
  | "viewOnly";

/** The person has something to do, or to wait for, before closing. */
const NEEDS_ATTENTION = {
  copyKept: true,
  finishing: true,
  loading: false,
  reconnecting: true,
  saved: false,
  synced: false,
  saveFailed: true,
  saving: false,
  storageFull: true,
  viewOnly: false,
} as const satisfies Record<DocxDocumentStatus, boolean>;

export const docxStatusNeedsAttention = (status: DocxDocumentStatus): boolean =>
  NEEDS_ATTENTION[status];

const STATUS_BY_AUTOSAVE = {
  failed: "saveFailed",
  kept: "copyKept",
  pending: "saving",
  storageFull: "storageFull",
  synced: "saved",
  syncing: "saving",
} as const satisfies Record<AutosaveStatus, DocxDocumentStatus>;

type RoomStatus = Extract<
  FolioCollaborationRoomState,
  { room: FolioCollaborationRoom }
>["status"];

const STATUS_BY_ROOM = {
  kept: "viewOnly",
  readOnly: "viewOnly",
  reconnecting: "reconnecting",
  synced: "synced",
} as const satisfies Record<RoomStatus, DocxDocumentStatus>;

type ResolveDocxDocumentStatusOptions = {
  autosaveStatus: AutosaveStatus;
  collaborationState: FolioCollaborationRoomState;
  isFinishing: boolean;
  isLoadingDraft: boolean;
  isUnlocked: boolean;
};

/** `null` while the document is only read: there is nothing to save. */
export const resolveDocxDocumentStatus = ({
  autosaveStatus,
  collaborationState,
  isFinishing,
  isLoadingDraft,
  isUnlocked,
}: ResolveDocxDocumentStatusOptions): DocxDocumentStatus | null => {
  if (collaborationState.room !== null) {
    return STATUS_BY_ROOM[collaborationState.status];
  }
  if (isFinishing) {
    return "finishing";
  }
  if (isLoadingDraft) {
    return "loading";
  }
  return isUnlocked ? STATUS_BY_AUTOSAVE[autosaveStatus] : null;
};

type ShownDocxDocumentStatusOptions = {
  /** The header that asks: the file row, or the side panel's own header. */
  header: DocxEditorSlotName;
  isPhone: boolean;
  status: DocxDocumentStatus | null;
  /** Where the document is on screen. */
  surface: DocxEditorSurface;
};

export const HEADER_BY_SURFACE = {
  fullView: DOCX_EDITOR_SLOT.main,
  inspector: DOCX_EDITOR_SLOT.inspector,
} as const satisfies Record<DocxEditorSurface, DocxEditorSlotName>;

/**
 * The status one header shows. It stands in the header above the document
 * only, so it is never said twice. A phone has no room for a word that asks
 * for nothing, and its side panel covers the page: there the panel's header
 * repeats what needs attention. A finish the person waits for is said by the
 * host there, above whatever covers the header.
 */
export const shownDocxDocumentStatus = ({
  header,
  isPhone,
  status,
  surface,
}: ShownDocxDocumentStatusOptions): DocxDocumentStatus | null => {
  if (status === null) {
    return null;
  }
  if (isPhone) {
    return docxStatusNeedsAttention(status) && status !== "finishing"
      ? status
      : null;
  }
  return HEADER_BY_SURFACE[surface] === header ? status : null;
};
