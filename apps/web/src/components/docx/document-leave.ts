import { useRouter, useRouterState } from "@tanstack/react-router";

import {
  DOCX_EDITOR_SLOT,
  docxEditorSlotForPane,
} from "@/components/docx/docx-editor-host.logic";
import type { DocxEditorSurface } from "@/components/docx/use-docx-editor-viewport";
import {
  DOCUMENT_PANE,
  DOCUMENT_PANE_SEARCH_VALUES,
} from "@/components/inspector/document-pane";
import { leavesAppFrame } from "@/routes/-route-pending-view";

export type DocumentAddress = { pathname: string; search: object };

type DocumentMove = { current: DocumentAddress; next: DocumentAddress };

const documentOf = ({ pathname, search }: DocumentAddress) => [
  pathname,
  "entity" in search ? search.entity : undefined,
  "field" in search ? search.field : undefined,
];

export const staysOnDocument = ({ current, next }: DocumentMove): boolean => {
  const nextDocument = documentOf(next);
  return documentOf(current).every(
    (part, index) => part === nextDocument[index],
  );
};

const hasEditorOnPage = ({ search }: DocumentAddress): boolean => {
  const asked = "pane" in search ? search.pane : undefined;
  const pane =
    DOCUMENT_PANE_SEARCH_VALUES.find((value) => value === asked) ??
    DOCUMENT_PANE.document;
  return docxEditorSlotForPane(pane) === DOCX_EDITOR_SLOT.main;
};

/**
 * Whether a navigation takes the editor off the document's page: it goes on
 * from the document, or to a pane that reads it elsewhere. Any other change of
 * the address leaves the editor where it is.
 */
export const leavesDocumentPage = (move: DocumentMove): boolean =>
  !staysOnDocument(move) ||
  (hasEditorOnPage(move.current) && !hasEditorOnPage(move.next));

type UseIsDocumentBeingLeftOptions = {
  /** The version the editor shows. The address may still name the one before. */
  fieldId: string;
  surface: DocxEditorSurface;
};

/**
 * Whether a navigation that will take the editor down is under way. Its edit
 * was finished before the navigation began, so text taken now would go with
 * the editor. Read from the router: it ends with the navigation, whether that
 * arrives, fails or turns back.
 */
export const useIsDocumentBeingLeft = ({
  fieldId,
  surface,
}: UseIsDocumentBeingLeftOptions): boolean => {
  const router = useRouter();
  return useRouterState({
    select: ({ location, matches, resolvedLocation }) => {
      if (
        resolvedLocation === undefined ||
        resolvedLocation.href === location.href
      ) {
        return false;
      }
      if (surface === "fullView") {
        const { pathname, search } = resolvedLocation;
        // After a save the address moves on to the version already shown.
        return [search, { ...search, field: fieldId }].every((shown) =>
          leavesDocumentPage({
            current: { pathname, search: shown },
            next: location,
          }),
        );
      }
      // The page on screen, not the one the address left: beside the next
      // page's loading view stands an editor that page keeps.
      const shownRoute = matches.at(-1);
      const [nextRoutes] = router.getMatchedRoutes(location.pathname);
      const nextRouteId: unknown = nextRoutes.at(-1)?.id;
      return (
        shownRoute !== undefined &&
        typeof nextRouteId === "string" &&
        leavesAppFrame(router.routesById, {
          current: {
            pathname: resolvedLocation.pathname,
            routeId: shownRoute.routeId,
          },
          next: { pathname: location.pathname, routeId: nextRouteId },
        })
      );
    },
  });
};
