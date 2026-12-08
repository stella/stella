import { lazy, Suspense, useRef, useState } from "react";

import {
  getRouteApi,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";

import { DECISION_ANCHOR_RESOLUTION } from "@stll/api-contract/case-law-anchor-redirects";
import { decisionHasNoDocument } from "@stll/decision-reader/decision-body-state.logic";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";

import { useRequireAccount } from "@/components/auth/use-require-account";
import type { DecisionReaderAIGate } from "@/components/authenticated-decision-tools";
import { createCaseDecisionDetailsTab } from "@/components/inspector/case-decision-details-view";
import {
  CASE_DECISION_PLACEMENT,
  createCaseDecisionViewTab,
  isCaseDecisionGenericTab,
  navigateToCaseDecisionMain,
} from "@/components/inspector/case-decision-view";
import type { CaseDecisionViewPayload } from "@/components/inspector/case-decision-view";
import {
  InspectorFindBar,
  useInspectorFind,
} from "@/components/inspector/inspector-find";
import { INSPECTOR_PANE_INTENT } from "@/components/inspector/inspector-store-types";
import type { InspectorOwnerRouteId } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { registerMainDecisionReader } from "@/components/inspector/main-decision-reader";
import { MoveToSideButton } from "@/components/inspector/move-to-side-button";
import { useInspectorView } from "@/components/inspector/use-inspector-view";
import type { DocumentRest } from "@/components/legal-reader/document-rest-status";
import { OpenOriginalButton } from "@/components/legal-reader/open-original-button";
import { DECISION_AI_MODE } from "@/features/case-law/components/case-viewer/decision-ai-mode";
import { DecisionAppealReviewsHeaderButton } from "@/features/case-law/components/case-viewer/decision-appeal-reviews";
import { buildDecisionFacts } from "@/features/case-law/components/case-viewer/decision-facts.logic";
import { fragmentBlockAnchor } from "@/features/case-law/components/case-viewer/decision-paragraph-landing.logic";
import { DecisionWorkspace } from "@/features/case-law/components/case-viewer/decision-workspace";
import { decisionCaseListLink } from "@/features/case-law/decision-case-list-link";
import {
  pageSourceCaseFileCursor,
  useDecisionDocument,
  usePublicDecisionPage,
} from "@/features/case-law/decision-document";
import type { DecisionPageSource } from "@/features/case-law/queries/decisions";
import { useHeldDecisionAnchors } from "@/features/case-law/use-held-decision-anchors";
import { useRecordOpenedLawDocument } from "@/features/law-search-history/law-search-history-query";
import { useClientAuthStatus } from "@/hooks/use-client-auth-status";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import { detached } from "@/lib/detached";
import { createUuid } from "@/lib/uuid";
import {
  extractId,
  fileMayHoldOthersOf,
  type PublicCaseLawDecision,
} from "@/routes/law/-case-detail.logic";
import { PublicDecisionFileNote } from "@/routes/law/-components/public-decision-file-note";
import { PublicDecisionTextNotice } from "@/routes/law/-components/public-decision-text-notice";

import {
  DecisionReaderColumn,
  DecisionReaderContent,
  DecisionReaderFrame,
} from "./-case-detail.pending";

const AuthenticatedDecisionTools = lazy(async () => {
  const module = await import("@/components/authenticated-decision-tools");
  return {
    default: module.AuthenticatedDecisionTools,
  };
});

const decisionRouteApi = getRouteApi("/law/$country/cases/$court/$slug");
const languageDecisionRouteApi = getRouteApi(
  "/law/$country/cases/$court/$language/$slug",
);

/** A decision at its address without a language segment. */
export function PublicDecisionPage() {
  const { decision, document } = decisionRouteApi.useLoaderData();
  const initialSearchQuery = decisionRouteApi.useSearch({
    select: (search) => search.q,
  });

  return (
    <PublicDecisionDocument
      key={`${decision.id}:${initialSearchQuery ?? ""}`}
      initialSearchQuery={initialSearchQuery}
      routeId={decisionRouteApi.id}
      source={document}
    />
  );
}

/** A decision in one of the languages its court published it in. */
export function PublicLanguageDecisionPage() {
  const { decision, document } = languageDecisionRouteApi.useLoaderData();
  const initialSearchQuery = languageDecisionRouteApi.useSearch({
    select: (search) => search.q,
  });

  return (
    <PublicDecisionDocument
      key={`${decision.id}:${initialSearchQuery ?? ""}`}
      initialSearchQuery={initialSearchQuery}
      routeId={languageDecisionRouteApi.id}
      source={document}
    />
  );
}

type PublicDecisionDocumentProps = Omit<
  PublicDecisionViewerProps,
  "decision" | "rest"
> & {
  /** The cache entry the route's loader filled. */
  source: DecisionPageSource;
};

/** The decision the loader read, then the rest of it once it is read. */
const PublicDecisionDocument = ({
  source,
  ...viewer
}: PublicDecisionDocumentProps) => {
  const { decision, rest } = useDecisionDocument(
    usePublicDecisionPage(source),
    pageSourceCaseFileCursor(source),
  );
  return <PublicDecisionViewer {...viewer} decision={decision} rest={rest} />;
};

type PublicDecisionViewerProps = {
  decision: PublicCaseLawDecision;
  initialSearchQuery?: string | undefined;
  /** How the rest of the decision is coming in after its head. */
  rest: DocumentRest;
  /** The decision route rendering the page, which owns its details tab. */
  routeId: InspectorOwnerRouteId;
};

export function PublicDecisionViewer({
  decision,
  initialSearchQuery,
  rest,
  routeId,
}: PublicDecisionViewerProps) {
  useRecordOpenedLawDocument({
    kind: "decision",
    documentId: decision.id,
    courtId: decision.courtId,
    documentIdentity:
      decision.courtAbbreviation === null
        ? { kind: "unknown" }
        : {
            kind: "decision",
            courtAbbreviation: decision.courtAbbreviation,
            courtTier: decision.courtTier,
          },
    title: { identifier: decision.caseNumber, description: decision.court },
  });
  const decisionId = extractId(decision.id);
  // The block the URL names. A results row that could not open beside the
  // list lands here instead, at the passage and on the words it matched.
  const routeAnchorId = useRouterState({
    select: ({ location }) =>
      location.hash === "" ? undefined : location.hash,
  });
  // A fragment a reparse moved is replaced in place, so the address bar,
  // a copied link and the back button name the block it lands on now.
  const routeBlockAnchor = fragmentBlockAnchor(routeAnchorId);
  // A decision without a document holds no anchors of its own.
  const shownAst = parseDocumentAst(decision.documentAst);
  const shownAnchors = new Set(
    shownAst === null ? [] : shownAst.blocks.map(({ anchorId }) => anchorId),
  );
  // While only the head of a long decision is on screen, a fragment it does
  // not hold lands once the whole decision is, rather than reading as gone.
  const landsNow = (fragment: string | undefined) => {
    if (fragment === undefined || rest.type === "complete") {
      return true;
    }
    const block = fragmentBlockAnchor(fragment);
    return block !== undefined && shownAnchors.has(block);
  };
  const heldRouteAnchor = landsNow(routeAnchorId)
    ? routeBlockAnchor
    : undefined;
  const resolveRouteAnchor = useHeldDecisionAnchors({
    decisionId: decision.id,
    anchors: heldRouteAnchor === undefined ? [] : [heldRouteAnchor],
    currentAnchors: shownAnchors,
  });
  const routeAnchorResolution =
    heldRouteAnchor === undefined
      ? undefined
      : resolveRouteAnchor(heldRouteAnchor);
  const movedRouteAnchor =
    routeAnchorResolution?.type === DECISION_ANCHOR_RESOLUTION.MOVED
      ? routeAnchorResolution.anchorId
      : undefined;
  const replaceRouteHash = useNavigate();
  useExternalSyncEffect(() => {
    if (movedRouteAnchor === undefined) {
      return;
    }
    detached(
      replaceRouteHash({
        to: ".",
        // Only the fragment moves; the page's search (case-file notice,
        // initial query) stays.
        search: true,
        hash: movedRouteAnchor,
        replace: true,
        resetScroll: false,
      }),
      "case-law.replace-moved-anchor",
    );
  }, [movedRouteAnchor, replaceRouteHash]);
  const landingRoute = `${decision.id}#${routeAnchorId ?? ""}`;
  const [prevLandingRoute, setPrevLandingRoute] = useState(landingRoute);
  const [citationLanding, setCitationLanding] = useState<{
    route: string;
    anchorId: string;
    sessionId: string;
  } | null>(null);
  if (prevLandingRoute !== landingRoute) {
    setPrevLandingRoute(landingRoute);
    setCitationLanding(null);
  }
  const requestedAnchorId =
    citationLanding?.route === landingRoute
      ? citationLanding.anchorId
      : routeAnchorId;
  const initialAnchorId = landsNow(requestedAnchorId)
    ? requestedAnchorId
    : undefined;
  const landingSessionId =
    citationLanding?.route === landingRoute
      ? citationLanding.sessionId
      : undefined;
  // The reader arrived by a docket that found this decision alone in a case
  // file whose other decisions the read may not have reached.
  const fileMayHoldOthers = useRouterState({
    select: ({ location }) => fileMayHoldOthersOf(location.search),
  });
  const authStatus = useClientAuthStatus();
  const inspector = useInspectorView();
  const navigate = useNavigate();

  // When the inspector's active tab is another decision, the two swap
  // places: this one moves to the side and the side one takes over the
  // main view. Otherwise the main view falls back to the case list.
  const willSwap = useInspectorTabsStore((s) => {
    const activeTab = s.tabs.find((tab) => tab.id === s.activeId);
    return (
      activeTab !== undefined &&
      isCaseDecisionGenericTab(activeTab) &&
      activeTab.payload.decisionId !== decision.id
    );
  });

  const noDocument = decisionHasNoDocument(decision);
  const panelRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const find = useInspectorFind({
    contentRef,
    enabled: !noDocument,
    highlightKey: `decision-page-${decision.id}`,
    initialQuery: initialSearchQuery,
    panelRef,
  });
  const openMainPassage = useLatestCallback(
    ({ anchorId, searchQuery }: CaseDecisionViewPayload) => {
      if (searchQuery !== undefined) {
        find.openFindAtQuery(searchQuery);
      }
      if (anchorId === undefined) {
        return;
      }
      setCitationLanding({
        route: landingRoute,
        anchorId,
        sessionId: createUuid(),
      });
    },
  );
  useExternalSyncEffect(
    () =>
      registerMainDecisionReader({
        decisionId: decision.id,
        openPassage: openMainPassage,
      }),
    [decision.id, openMainPassage],
  );
  const originalUrl =
    buildDecisionFacts({
      decisionType: decision.decisionType,
      judges: decision.judges,
      metadata: decision.metadata,
      source: decision.source,
      sourceUrl: decision.sourceUrl,
    }).source?.url ?? null;

  const moveToSide = () => {
    const { activeId, tabs } = useInspectorTabsStore.getState();
    const activeTab = tabs.find((tab) => tab.id === activeId);
    const swapTarget =
      activeTab !== undefined &&
      isCaseDecisionGenericTab(activeTab) &&
      activeTab.payload.decisionId !== decision.id
        ? activeTab
        : undefined;
    if (swapTarget !== undefined) {
      inspector.close(swapTarget.id);
    }
    inspector.open({
      decisionPlacement: CASE_DECISION_PLACEMENT.side,
      // The same decision, read the same way: docking it must not silently
      // drop the passage and the words the reader arrived on.
      ...createCaseDecisionViewTab({
        caseNumber: decision.caseNumber,
        country: decision.country,
        court: decision.court,
        decisionId: decision.id,
        language: decision.language,
        languageAlternates: decision.languageAlternates,
        slug: decision.slug,
        ...(requestedAnchorId === undefined
          ? {}
          : { anchorId: requestedAnchorId }),
        ...(find.findQuery === "" ? {} : { searchQuery: find.findQuery }),
      }),
    });
    if (swapTarget !== undefined) {
      detached(
        navigateToCaseDecisionMain(navigate, swapTarget.payload),
        "case-law.swap-with-side",
      );
      return;
    }
    detached(navigate(decisionCaseListLink(decision)), "case-law.move-to-side");
  };

  return (
    <DecisionReaderFrame panelRef={panelRef}>
      <DecisionDetailsTab
        decision={decision}
        key={decision.id}
        routeId={routeId}
      />
      <ChromeHeaderActions>
        <DecisionAppealReviewsHeaderButton
          country={decision.country}
          reviews={decision.appealReviews}
        />
        <OpenOriginalButton
          className="hidden md:inline-flex"
          href={originalUrl}
        />
        <MoveToSideButton
          className="hidden md:inline-flex"
          onClick={moveToSide}
          swaps={willSwap}
        />
      </ChromeHeaderActions>
      {fileMayHoldOthers && <PublicDecisionFileNote />}
      {!noDocument && <InspectorFindBar find={find} />}
      <DecisionReaderContent contentRef={contentRef}>
        {noDocument && <PublicDecisionTextNotice sourceUrl={originalUrl} />}
        {!noDocument &&
          (authStatus.isAuthenticated ? (
            <MemberDecisionWorkspace
              decision={decision}
              decisionId={decisionId}
              initialAnchorId={initialAnchorId}
              landingSessionId={landingSessionId}
              rest={rest}
              user={authStatus.user}
            />
          ) : (
            <GuestDecisionWorkspace
              decision={decision}
              decisionId={decisionId}
              initialAnchorId={initialAnchorId}
              landingSessionId={landingSessionId}
              rest={rest}
            />
          ))}
      </DecisionReaderContent>
    </DecisionReaderFrame>
  );
}

type DecisionReaderProps = {
  decision: PublicCaseLawDecision;
  decisionId: ReturnType<typeof extractId>;
  initialAnchorId?: string | undefined;
  landingSessionId?: string | undefined;
  rest: DocumentRest;
};

/**
 * A member's reader mounts once and stays mounted. The member chunk arrives
 * after the text and mounts beside it, never around it: a provider above the
 * reader that was not there on its first render would replace the reader,
 * and the member would lose their scroll position, focus and selection. The
 * chunk's arrival only hands the reader its AI gate, which turns the gated
 * offer into the member's AI on the same reader.
 */
const MemberDecisionWorkspace = ({
  user,
  ...reader
}: DecisionReaderProps & { user: AuthenticatedUser }) => {
  const [aiGate, setAIGate] = useState<DecisionReaderAIGate | null>(null);

  return (
    <AuthenticatedUserProvider user={user}>
      <DecisionReaderColumn>
        <DecisionWorkspace
          {...reader}
          {...(aiGate === null
            ? { aiMode: DECISION_AI_MODE.gated }
            : {
                aiMode: DECISION_AI_MODE.enabled,
                ensureAIAvailable: aiGate.ensureAIAvailable,
              })}
        />
      </DecisionReaderColumn>
      <Suspense fallback={null}>
        <AuthenticatedDecisionTools
          decisionId={reader.decisionId}
          ref={setAIGate}
        />
      </Suspense>
    </AuthenticatedUserProvider>
  );
};

const GuestDecisionWorkspace = ({
  decision,
  decisionId,
  initialAnchorId,
  landingSessionId,
  rest,
}: DecisionReaderProps) => {
  const ensureAccount = useRequireAccount();

  return (
    <DecisionReaderColumn>
      <DecisionWorkspace
        aiMode="gated"
        decision={decision}
        decisionId={decisionId}
        initialAnchorId={initialAnchorId}
        landingSessionId={landingSessionId}
        onRequestAnalysis={() => {
          ensureAccount();
        }}
        rest={rest}
      />
    </DecisionReaderColumn>
  );
};

/**
 * The facts of the decision on screen live in the inspector, not above the
 * text. The tab belongs to the page: the facts of a decision whose text is
 * gone describe nothing, so leaving closes it and a reload elsewhere does not
 * restore it. Unmount closes it too: the next decision on the same route is
 * a new page. A details tab the reader opened before arriving is theirs and
 * stays. The seed never takes the focus away from a decision the reader had
 * open on the side, so a swap lands on the decision, not on its facts.
 *
 * It also owns the pane state for the whole decision mount: this effect runs
 * before the chat tab's, and both seed with `pane: "keep"`, so the pane is
 * decided once here and never twice.
 */
const DecisionDetailsTab = ({
  decision,
  routeId,
}: {
  decision: PublicCaseLawDecision;
  routeId: InspectorOwnerRouteId;
}) => {
  useMountEffect(() => {
    const store = useInspectorTabsStore.getState();
    const activeTab = store.tabs.find((tab) => tab.id === store.activeId);
    const keepActive =
      activeTab !== undefined && isCaseDecisionGenericTab(activeTab)
        ? activeTab.id
        : null;
    // An inspector that held nothing before the seed belongs to a reader who
    // did not open it: the decision's tabs land on the rail collapsed. Any
    // other inspector already carries the reader's own expand or collapse,
    // which persists across pages, so the seed leaves it alone.
    const seedsIntoEmptyInspector = store.tabs.length === 0;
    const tab = createCaseDecisionDetailsTab({
      caseNumber: decision.caseNumber,
      country: decision.country,
      court: decision.court,
      decisionId: decision.id,
      language: decision.language,
      languageAlternates: decision.languageAlternates,
      slug: decision.slug,
    });
    const openedByReader = store.tabs.some(({ id }) => id === tab.id);
    store.openView({
      ...tab,
      ...(openedByReader ? {} : { ownerRouteId: routeId }),
      pane: INSPECTOR_PANE_INTENT.keep,
    });
    if (keepActive !== null) {
      store.setActive(keepActive);
    }
    if (seedsIntoEmptyInspector) {
      store.setMinimized(true);
    }
    return () => {
      const seeded = useInspectorTabsStore
        .getState()
        .tabs.find(({ id }) => id === tab.id);
      if (seeded?.type === "view" && seeded.ownerRouteId === routeId) {
        useInspectorTabsStore.getState().closeTab(tab.id);
      }
    };
  });
  return null;
};
