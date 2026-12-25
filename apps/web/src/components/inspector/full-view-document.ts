/**
 * Which document this window shows in full view, so its tab comes forward when
 * the document is opened and stays where it is when the page is only reloaded
 * or its data refreshed.
 */

const DOCUMENT_ROUTE = /\/document\/?$/u;

const documentAt = (address: string): string | null => {
  const { pathname, searchParams } = new URL(address);
  return DOCUMENT_ROUTE.test(pathname) ? searchParams.get("entity") : null;
};

/** The document a reloaded page already showed; null after any other load. */
const reloadedDocument = (): string | null => {
  const load = performance.getEntriesByType("navigation").at(0);
  return load !== undefined && "type" in load && load.type === "reload"
    ? documentAt(load.name)
    : null;
};

type FullViewDocument =
  { status: "page-loaded" } | { status: "known"; entityId: string | null };

let shown: FullViewDocument = { status: "page-loaded" };

/** Records the document on screen; true when it was not the one there before. */
export const showInFullView = (entityId: string): boolean => {
  const before = shown.status === "known" ? shown.entityId : reloadedDocument();
  shown = { status: "known", entityId };
  return before !== entityId;
};

/**
 * Called when the document's page unmounts. React also unmounts a page that
 * stays on screen, so the window's address says whether the document was left.
 */
export const leaveFullView = (entityId: string): void => {
  if (
    shown.status === "known" &&
    shown.entityId === entityId &&
    documentAt(window.location.href) !== entityId
  ) {
    shown = { status: "known", entityId: null };
  }
};

export const startPageLoadForTest = (): void => {
  shown = { status: "page-loaded" };
};
