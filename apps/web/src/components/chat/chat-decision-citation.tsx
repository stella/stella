import { createContext, lazy, Suspense, useContext, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { useQueries, useQuery } from "@tanstack/react-query";
import type { QueryFunctionContext } from "@tanstack/react-query";
import { panic } from "better-result";
import type { Element } from "hast";

import { createCaseLawDecisionPath } from "@stll/api-contract/case-law-decision-route";
import type { CaseLawDecisionRouteParams } from "@stll/api-contract/case-law-decision-route";
import type { CitedDecisionParagraph } from "@stll/api-contract/chat-reference-href";

import { answerQuoteChecksByKey } from "@/components/chat/answer-quote.logic";
import type { AnswerQuoteCheck } from "@/components/chat/answer-quote.logic";
import {
  openCaseLawDecision,
  openReadCaseLawDecision,
} from "@/components/chat/case-law-open";
import { chatAppOrigins } from "@/components/chat/chat-app-origins";
import {
  CitationReadFeedback,
  UnreadInlineCitation,
} from "@/components/chat/chat-decision-citation-feedback";
import {
  indexSourceCitationMetadata,
  readyCitationMetadata,
} from "@/components/chat/chat-decision-citation-metadata.logic";
import type { DecisionCitationRead } from "@/components/chat/chat-decision-citation-metadata.logic";
import {
  analyzeChatAnswerMarkdown,
  chatAnswerDecisionTargets,
} from "@/components/chat/chat-decision-citations.logic";
import type { ChatUIMessage } from "@/components/chat/chat-ui-tools-types";
import { useExternalSourceStore } from "@/components/chat/external-source-store";
import { citingSentenceOfLink } from "@/components/chat/rehype-citing-sentence";
import { collectAnswerExternalSources } from "@/components/chat/source-chips.logic";
import { CitationChip } from "@/components/references/citation-chip";
import { InlineDecisionCitation } from "@/components/references/inline-decision-citation";
import { env } from "@/env";
import { publicCaseLawPageCountryFromParam } from "@/features/case-law/case-law-jurisdiction";
import { useOpenDecisionTab } from "@/features/case-law/open-decision-tab";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import {
  decisionBySlugOptions,
  decisionOptions,
} from "@/features/case-law/queries/decisions";
import type { ChatThreadAnonymization } from "@/features/chat/chat-runtime-registry";
import { detached } from "@/lib/detached";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { queryView } from "@/lib/query-view.logic";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import type { SafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type CitationCacheRequest =
  | { type: "id"; key: string; options: ReturnType<typeof decisionOptions> }
  | {
      type: "route";
      key: string;
      options: ReturnType<typeof decisionBySlugOptions>;
    };

/** Whether a reader may check this answer's citations. */
type AnswerCitationCheck =
  { type: "off" } | { type: "on"; threadId: SafeId<"chatThread"> };

type AnswerDecisionContextValue = {
  reads: ReadonlyMap<string, DecisionCitationRead>;
  routes: ReadonlyMap<string, DecisionCitationRead>;
  quoteChecks: ReadonlyMap<string, AnswerQuoteCheck> | null;
  citationCheck: AnswerCitationCheck;
};
type CommonCitationProps = {
  passage?: ReactNode;
  /** The block the citation points into, as the answer's link names it. */
  paragraph?: CitedDecisionParagraph | undefined;
  readerUrl?: string | undefined;
  originalUrl?: string | null | undefined;
  interactive: boolean;
  renderPassage?: boolean | undefined;
  /** The answer's prose just before the citation (`rehypeCitationLeadIn`). */
  leadIn?: string | undefined;
  /** Trailing bare court abbreviation absorbed by `rehypeCitationLeadIn`. */
  absorbedCourt?: string | undefined;
  /** The parsed link, which names the sentence the citation supports. */
  citingLink?: Element | undefined;
};
type ChatDecisionCitationProps = CommonCitationProps & { decisionId: string };
type ChatRouteDecisionCitationProps = CommonCitationProps & {
  params: CaseLawDecisionRouteParams;
};

const LinkedCitationCheck = lazy(async () => {
  const module = await import("@/components/chat/linked-citation-check");
  return { default: module.LinkedCitationCheck };
});

const AnswerDecisionContext = createContext<AnswerDecisionContextValue | null>(
  null,
);

// Native navigation (modifier click, middle click, copied link) follows the
// href, so the cited paragraph has to live in the URL, not only in onOpen.
const withAnchor = (href: string, anchorId: string | undefined): string => {
  if (anchorId === undefined) {
    return href;
  }
  const hashIndex = href.indexOf("#");
  const base = hashIndex === -1 ? href : href.slice(0, hashIndex);
  return `${base}#${encodeURIComponent(anchorId)}`;
};

type InlineCitationProps = Omit<
  ComponentProps<typeof InlineDecisionCitation>,
  "check"
> &
  Pick<CommonCitationProps, "citingLink">;

/**
 * One chip whether or not its answer can be checked right now. Every new turn
 * leaves that open until the chat is read again, and a chip drawn anew would
 * close the card a person has open and drop an answer already paid for. The
 * chip holds only the token those answers are kept under; what runs a check
 * loads with its section.
 */
const InlineCitation = ({ citingLink, ...inline }: InlineCitationProps) => {
  const [checks] = useState(() => ({}));
  const offer = useContext(AnswerDecisionContext)?.citationCheck;
  // Only a finished answer's check asks for the sentence: finding it reads
  // the whole paragraph for case numbers.
  const sentence =
    offer?.type === "on" ? citingSentenceOfLink(citingLink) : null;

  return (
    <InlineDecisionCitation
      {...inline}
      check={
        offer?.type === "on" && sentence !== null ? (
          <Suspense fallback={null}>
            <LinkedCitationCheck
              checks={checks}
              decision={inline.decision}
              sentence={sentence}
              threadId={offer.threadId}
            />
          </Suspense>
        ) : undefined
      }
    />
  );
};

const CitationView = ({
  read,
  passage,
  readerUrl,
  originalUrl,
  paragraph,
  renderPassage = true,
  leadIn,
  absorbedCourt,
  citingLink,
  onOpen,
}: CommonCitationProps & {
  read: DecisionCitationRead;
  onOpen: () => void;
}) => {
  const metadata = readyCitationMetadata(read);
  if (metadata === null) {
    // Inside an answer's prose the citation stays the answer's words; only a
    // citation drawn on its own surface reports its read beside it.
    return renderPassage ? (
      <>
        {absorbedCourt !== undefined ? `${absorbedCourt} ` : null}
        <UnreadInlineCitation
          onOpen={onOpen}
          originalUrl={originalUrl}
          passage={passage}
          read={read}
        />
      </>
    ) : (
      <CitationReadFeedback read={read} />
    );
  }
  const decision = {
    ...metadata,
    readerUrl: withAnchor(readerUrl ?? metadata.readerUrl, paragraph?.anchorId),
    originalUrl: originalUrl === undefined ? metadata.originalUrl : originalUrl,
  };
  // A failed refresh of a decision already shown keeps the chip as it is:
  // inside prose nothing is added to the line (the query cache reports it).
  if (renderPassage) {
    return (
      <InlineCitation
        absorbedCourt={absorbedCourt}
        citingLink={citingLink}
        citingText={passage}
        decision={decision}
        leadIn={leadIn}
        onOpenInSidePanel={onOpen}
        paragraphNumber={paragraph?.courtParagraphNumber ?? null}
      />
    );
  }
  return (
    <>
      <CitationChip
        kind="decision"
        decision={decision}
        passage={passage}
        paragraphNumber={paragraph?.courtParagraphNumber ?? null}
        onOpenInSidePanel={onOpen}
      />
      <CitationReadFeedback read={read} />
    </>
  );
};

const ActiveChatDecisionCitation = ({
  decisionId,
  ...props
}: ChatDecisionCitationProps) => {
  const answer = useContext(AnswerDecisionContext);
  const scopedRead = answer?.reads.get(decisionId);
  const view = queryView(
    useQuery({
      ...decisionOptions(decisionId),
      enabled: scopedRead?.type !== "source",
    }),
  );
  const { open } = useOpenDecisionTab();
  return (
    <CitationView
      {...props}
      read={
        scopedRead?.type === "source" ? scopedRead : { type: "query", view }
      }
      onOpen={() =>
        detached(
          view.type === "items"
            ? openReadCaseLawDecision(view.items, open, {
                anchorId: props.paragraph?.anchorId,
              })
            : openCaseLawDecision({ type: "ref", ref: decisionId }, open, {
                anchorId: props.paragraph?.anchorId,
              }),
          "chat-decision-citation.open",
        )
      }
    />
  );
};

const ActiveChatRouteDecisionCitation = ({
  params,
  options,
  ...props
}: ChatRouteDecisionCitationProps & {
  options: ReturnType<typeof decisionBySlugOptions>;
}) => {
  const answer = useContext(AnswerDecisionContext);
  const scopedRead = answer?.routes.get(createCaseLawDecisionPath(params));
  const view = queryView(
    useQuery({
      // Public law, which no save here changes.
      ...resourceQueryOptions(options, { type: "independent" }),
      enabled: scopedRead?.type !== "source",
    }),
  );
  const { open } = useOpenDecisionTab();
  return (
    <CitationView
      {...props}
      read={
        scopedRead?.type === "source" ? scopedRead : { type: "query", view }
      }
      onOpen={() =>
        detached(
          view.type === "items"
            ? openReadCaseLawDecision(view.items, open, {
                anchorId: props.paragraph?.anchorId,
              })
            : openCaseLawDecision({ type: "route", params }, open, {
                anchorId: props.paragraph?.anchorId,
              }),
          "chat-decision-citation.open-route",
        )
      }
    />
  );
};

/** Observes the rendered answer's query cache; only active citation adapters schedule reads. */
export const ChatAnswerDecisionProvider = ({
  message,
  isAwaitingUser,
  threadAnonymization,
  turnStatus,
  children,
}: {
  message: ChatUIMessage;
  /** Only an answer known to hold no withheld value offers a check. */
  threadAnonymization: ChatThreadAnonymization;
  isAwaitingUser: boolean;
  /** A running turn is still writing the sentences a check would judge. */
  turnStatus: "running" | "finished";
  children: ReactNode;
}) => {
  const storedSources = useExternalSourceStore((state) => state.sourcesByUrl);
  const appOrigins = chatAppOrigins();
  const uniqueExternalSources = collectAnswerExternalSources(message.parts);
  const sources = [...uniqueExternalSources, ...Object.values(storedSources)];
  const targets = chatAnswerDecisionTargets({
    hrefs: analyzeChatAnswerMarkdown(message, isAwaitingUser),
    sources,
    appOrigins,
  });
  const checkable =
    turnStatus === "finished" && threadAnonymization.status === "plain";
  const checkEnabled = useCallerFeatureEnabled(CALLER_FEATURE.citationCheck, {
    enabled: checkable && targets.length > 0,
  });
  const citationCheck: AnswerCitationCheck =
    checkEnabled && checkable
      ? { type: "on", threadId: threadAnonymization.threadId }
      : { type: "off" };
  const reads = new Map<string, DecisionCitationRead>();
  const routes = new Map<string, DecisionCitationRead>();
  for (const [id, metadata] of indexSourceCitationMetadata(
    sources,
    appOrigins,
  )) {
    if (metadata !== null) {
      const read = {
        type: "source",
        metadata,
      } as const satisfies DecisionCitationRead;
      reads.set(id, read);
      routes.set(
        new URL(metadata.readerUrl, env.VITE_PUBLIC_APP_URL).pathname,
        read,
      );
    }
  }
  const requests: CitationCacheRequest[] = [];
  for (const target of targets) {
    switch (target.type) {
      case "id":
        if (!reads.has(target.decisionId)) {
          requests.push({
            key: target.decisionId,
            type: "id",
            options: decisionOptions(target.decisionId),
          });
        }
        break;
      case "route": {
        const key = createCaseLawDecisionPath(target.params);
        const country = publicCaseLawPageCountryFromParam(
          target.params.country,
        );
        if (!routes.has(key) && country !== null) {
          requests.push({
            key,
            type: "route",
            options: decisionBySlugOptions({
              country,
              slug: target.params.slug,
              ...(target.params.language === undefined
                ? {}
                : { language: target.params.language }),
            }),
          });
        }
        break;
      }
      default:
        target satisfies never;
        panic("Unhandled answer citation target");
    }
  }
  const queries = useQueries({
    // Adapt both key shapes to one fetcher signature rather than distributing
    // queryOptions' optional generic callbacks through the dynamic array.
    queries: requests.map((request) =>
      resourceQueryOptions(
        {
          queryKey: request.options.queryKey,
          queryFn: async (context: QueryFunctionContext) => {
            switch (request.type) {
              case "id":
                return (
                  request.options.queryFn ??
                  panic("Decision id options must provide a fetcher")
                )({ ...context, queryKey: request.options.queryKey });
              case "route":
                return (
                  request.options.queryFn ??
                  panic("Decision slug options must provide a fetcher")
                )({ ...context, queryKey: request.options.queryKey });
              default:
                request satisfies never;
                return panic("Unhandled citation cache request");
            }
          },
          staleTime: ROUTE_QUERY_STALE_TIME_MS,
          enabled: false,
        },
        { type: "independent" },
      ),
    ),
  });
  for (const [index, request] of requests.entries()) {
    const query = queries.at(index);
    if (query === undefined) {
      return panic("Every citation must have a cache observer");
    }
    const read = {
      type: "query",
      view: queryView(query),
    } as const satisfies DecisionCitationRead;
    if (request.type === "id") {
      reads.set(request.key, read);
    } else {
      routes.set(request.key, read);
    }
  }
  return (
    <AnswerDecisionContext
      value={{
        reads,
        routes,
        quoteChecks: answerQuoteChecksByKey(message.metadata?.answerQuotes),
        citationCheck,
      }}
    >
      {children}
    </AnswerDecisionContext>
  );
};

/**
 * The decisions this answer cites by id, as their readers load them (full
 * text and blocks), for checking its quotations against. The same cache
 * entries the citation chips read, so a quotation adds no request of its own;
 * outside an answer there are none.
 */
export const useAnswerCitedDecisions = (): PublicCaseLawDecision[] => {
  const answer = useContext(AnswerDecisionContext);
  if (answer === null) {
    return [];
  }
  // Decisions cited by id or by route, as the answer already read them. A
  // decision still loading, or failed, leaves its quotations unverified
  // rather than wrong; its citation chip already reports a failed read.
  const decisions = new Map<string, PublicCaseLawDecision>();
  for (const read of [...answer.reads.values(), ...answer.routes.values()]) {
    if (read.type === "query" && read.view.type === "items") {
      decisions.set(read.view.items.id, read.view.items);
    }
  }
  return [...decisions.values()];
};

/**
 * The server's checks of this answer's quotations, by quotation key; null
 * outside an answer and for an answer stored without them.
 */
export const useAnswerQuoteChecks = (): ReadonlyMap<
  string,
  AnswerQuoteCheck
> | null => useContext(AnswerDecisionContext)?.quoteChecks ?? null;

/** A quotation remains prose; its decision annotation owns metadata and actions. */
// Explicit ReactNode: returning the bare passage infers a type containing
// React 19's Promise<AwaitedReactNode> member, which promise-function-async
// would otherwise flag on this sync component.
export const ChatDecisionCitation = (
  props: ChatDecisionCitationProps,
): ReactNode => {
  if (!props.interactive) {
    if (props.renderPassage === false) {
      return false;
    }
    return props.absorbedCourt !== undefined ? (
      <>
        {props.absorbedCourt} {props.passage}
      </>
    ) : (
      props.passage
    );
  }
  return <ActiveChatDecisionCitation {...props} />;
};

/** Slug identity is resolved by the canonical public read, never synthesized from the URL. */
export const ChatRouteDecisionCitation = ({
  params,
  ...props
}: ChatRouteDecisionCitationProps): ReactNode => {
  const country = publicCaseLawPageCountryFromParam(params.country);
  if (!props.interactive || country === null) {
    if (props.renderPassage === false) {
      return false;
    }
    return props.absorbedCourt !== undefined ? (
      <>
        {props.absorbedCourt} {props.passage}
      </>
    ) : (
      props.passage
    );
  }
  return (
    <ActiveChatRouteDecisionCitation
      {...props}
      params={params}
      options={decisionBySlugOptions({
        country,
        slug: params.slug,
        ...(params.language === undefined ? {} : { language: params.language }),
      })}
    />
  );
};
