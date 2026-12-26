import * as v from "valibot";

import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";

import type { LawSuggestionComputerState } from "./law-suggestion-computer-query";

const SETTINGS_PATH = "/v1/organization-settings";
const ANSWER_PATH = `${SETTINGS_PATH}/my-law-suggestions`;
/** Ahead of the clock of any run, as a pause that still stands is. */
export const PAUSED_UNTIL = "2126-11-04T00:00:00.000Z";

const answerBody = v.object({
  answer: v.string(),
  revision: v.optional(v.nullable(v.string())),
});

export const MEMBER = {
  id: "law-suggestions-member",
  activeOrganizationId: "law-suggestions-organization",
  email: "member@example.test",
  name: "Member",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

type ServedWrite =
  | { type: "agree"; revision: string | null }
  | { type: "decline" }
  | { type: "stop" };

/** `missing`: an API from before the routes. `broken`: it cannot answer. */
type ServedReads = "answered" | "missing" | "broken";

/** What the server holds, which a test may change behind the page's back. */
type ServedMember = {
  state: LawSuggestionComputerState;
  reads: ServedReads;
  writes: ServedWrite[];
  answerReads: number;
};

/** What the server says of the computers while the switches stand like this. */
const COMPUTERS = {
  on: { status: "ready" },
  off: { status: "feature_off" },
  organization_off: { status: "organization_off" },
} as const satisfies Record<
  LawSuggestionComputerState["agentsOnComputer"],
  OrganizationAIAvailability["computer"]
>;

type LawSuggestionsApiOptions = {
  state?: Partial<LawSuggestionComputerState>;
  /** `missing`: an API that does not say with AI availability what runs. */
  availabilityRun?: "said" | "missing";
  reads?: ServedReads;
  /** Answers what the member's own answer does not cover. */
  other?: (pathname: string) => Response | undefined;
};

/**
 * One member's stored answer behind the routes the screens call. It keeps the
 * server's rules: agreeing needs the revision it stored last, stopping needs
 * an agreement, and every change moves the revision on.
 */
export const lawSuggestionsApi = ({
  state,
  availabilityRun = "said",
  reads = "answered",
  other,
}: LawSuggestionsApiOptions = {}) => {
  const server: ServedMember = {
    state: {
      organization: "on",
      agentsOnComputer: "on",
      answer: "never_asked",
      pausedUntil: null,
      running: "idle",
      revision: null,
      ...state,
    },
    reads,
    writes: [],
    answerReads: 0,
  };
  let revisions = 0;
  const store = (changed: Partial<LawSuggestionComputerState>) => {
    revisions += 1;
    server.state = {
      ...server.state,
      ...changed,
      revision: `revision-${revisions}`,
    };
    return Response.json(server.state);
  };
  const conflict = () =>
    Response.json(
      { code: "version_conflict", message: "The answer changed" },
      { status: 409 },
    );

  const answer = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === `${ANSWER_PATH}/stop`) {
      server.writes.push({ type: "stop" });
      return server.state.answer === "agreed"
        ? store({ running: "idle", pausedUntil: PAUSED_UNTIL })
        : conflict();
    }
    if (pathname === ANSWER_PATH && request.method === "POST") {
      const body = v.parse(answerBody, await request.json());
      if (body.answer === "declined") {
        server.writes.push({ type: "decline" });
        return store({ answer: "declined", running: "idle" });
      }
      const revision = body.revision ?? null;
      server.writes.push({ type: "agree", revision });
      return revision === server.state.revision
        ? store({ answer: "agreed", pausedUntil: null })
        : conflict();
    }
    if (pathname === ANSWER_PATH) {
      server.answerReads += 1;
      if (server.reads === "missing") {
        return Response.json({ message: "Not found" }, { status: 404 });
      }
      return server.reads === "broken"
        ? Response.json({ message: "Unavailable" }, { status: 500 })
        : Response.json(server.state);
    }
    if (pathname === `${SETTINGS_PATH}/ai-availability`) {
      const { agentsOnComputer, organization, running } = server.state;
      const mayRun = agentsOnComputer === "on" && organization === "on";
      return Response.json({
        available: false,
        instanceProvisioned: false,
        orgConfigured: false,
        unavailableReason: null,
        providerConfiguration: "allowed",
        deferredServiceTierAvailable: false,
        mockAnswers: false,
        computer: COMPUTERS[agentsOnComputer],
        computerActionKinds: [],
        ...(availabilityRun === "said" && mayRun
          ? { lawSuggestionRun: running }
          : {}),
      } satisfies OrganizationAIAvailability);
    }
    return other?.(pathname) ?? Response.json(null);
  };
  const serve = async (input: RequestInfo | URL, init?: RequestInit) =>
    await answer(new Request(input, init));
  serve.preconnect = () => undefined;
  return { server, fetch: serve };
};
