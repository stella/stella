import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";

import type { HarnessEvent } from "../../harness/events";
import { createActionApprovals } from "./action-approvals";
import type { ApprovalTicket } from "./tools";

const SITES = ["example.com", "court.cz", null] as const;

type TrackedReq = {
  idx: number;
  requestId: string | null;
  site: string | null;
  sensitive: boolean;
  acceptedDecision: "approve" | "approve_for_session" | "deny" | null;
  firstFinishStatus: "completed" | "failed" | null;
  controller: AbortController;
  ticket: ApprovalTicket | null;
};

type ApprovalsHarness = {
  approvals: ReturnType<typeof createActionApprovals>;
  allowedSites: Set<string>;
  reqs: TrackedReq[];
  events: HarnessEvent[];
  idMap: Map<string, number>;
  nextNormalizedId: number;
  lateAnswersTaken: number;
  streamClosed: boolean;
  closeHarness: () => void;
  drainPromise: Promise<void>;
};

type Act =
  | {
      op: "request";
      site: string | null;
      sensitive: boolean;
      preAborted: boolean;
    }
  | {
      op: "answer";
      idx: number;
      decision: "approve" | "approve_for_session" | "deny";
    }
  | { op: "abort"; idx: number }
  | { op: "cancelAndReplay"; idx: number }
  | { op: "settleAllowed" }
  | { op: "finishTicket"; idx: number; status: "completed" | "failed" }
  | { op: "closeStream" };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  streamClosed: boolean;
  lateAnswersTaken: number;
  reqCount: number;
  openReqIndices: number[];
  approvedTicketIndices: number[];
  sensitiveAutoApproved: number[];
  deniedApproved: number[];
  finishedTickets: {
    normalizedId: number;
    expectedStatus: "succeeded" | "failed";
  }[];
  events: { type: string; normalizedId?: number; status?: string }[];
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
};

const normalizeId = (h: ApprovalsHarness, rawId: string): number => {
  const existing = h.idMap.get(rawId);
  if (existing !== undefined) {
    return existing;
  }
  const next = h.nextNormalizedId++;
  h.idMap.set(rawId, next);
  return next;
};

const approvalsHost = host<ApprovalsHarness, Act, Reply, Snap>({
  open: () => {
    const approvals = createActionApprovals();
    const allowedSites = new Set<string>();
    const events: HarnessEvent[] = [];
    const { promise: harnessDone, resolve: closeHarness } =
      Promise.withResolvers<undefined>();

    const fakeHarness: AsyncIterable<HarnessEvent> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          await harnessDone;
          return { done: true, value: undefined };
        },
      }),
    };

    const h: ApprovalsHarness = {
      approvals,
      allowedSites,
      reqs: [],
      events,
      idMap: new Map(),
      nextNormalizedId: 1,
      lateAnswersTaken: 0,
      streamClosed: false,
      closeHarness: () => closeHarness(undefined),
      drainPromise: Promise.resolve(),
    };

    h.drainPromise = (async () => {
      for await (const ev of approvals.withEvents(fakeHarness)) {
        h.events.push(ev);
        if (ev.type === "approval.requested") {
          const unassigned = h.reqs.find((r) => r.requestId === null);
          if (unassigned !== undefined) {
            unassigned.requestId = ev.request.requestId;
          }
        }
      }
      h.streamClosed = true;
    })();

    return h;
  },
  act: async (h, a) => {
    if (a.op === "request") {
      const idx = h.reqs.length;
      const controller = new AbortController();
      if (a.preAborted) {
        controller.abort();
      }
      const rec: TrackedReq = {
        idx,
        requestId: null,
        site: a.site,
        sensitive: a.sensitive,
        acceptedDecision: null,
        firstFinishStatus: null,
        controller,
        ticket: null,
      };
      h.reqs.push(rec);

      const site = a.site;
      const reason = (() => {
        if (site === null) {
          return "no_site" as const;
        }
        return a.sensitive
          ? ("possible_secret" as const)
          : ("site_not_allowed" as const);
      })();
      const requestPromise = h.approvals
        .request({
          action: "open",
          url: site !== null ? `https://${site}/page` : "about:blank",
          reason,
          site,
          signal: controller.signal,
          allowedNow: () =>
            !a.sensitive && site !== null && h.allowedSites.has(site),
          allowSite:
            site !== null
              ? () => {
                  h.allowedSites.add(site);
                }
              : null,
        })
        .then((ticket) => {
          rec.ticket = ticket;
          return undefined;
        });

      await flushMicrotasks();
      await Promise.race([requestPromise, Promise.resolve()]);
      return { op: "request", ok: true };
    }

    if (a.op === "answer") {
      const rec = h.reqs.at(a.idx);
      const requestId = rec?.requestId ?? null;
      if (requestId === null) {
        return { op: "answer", ok: false };
      }
      const ok = h.approvals.answer(requestId, a.decision);
      if (ok && rec !== undefined) {
        rec.acceptedDecision = a.decision;
      }
      await flushMicrotasks();
      return { op: "answer", ok };
    }

    if (a.op === "abort") {
      const rec = h.reqs.at(a.idx);
      if (rec === undefined) {
        return { op: "abort", ok: false };
      }
      rec.controller.abort();
      await flushMicrotasks();
      return { op: "abort", ok: true };
    }

    if (a.op === "cancelAndReplay") {
      const requestId = h.reqs.at(a.idx)?.requestId ?? null;
      if (requestId === null) {
        return { op: "cancelAndReplay", ok: false };
      }
      // The sidecar declines all pending questions when a run is cancelled.
      // A reconnect can replay an approval before that run's stream closes.
      h.approvals.declineAll();
      const siteCount = h.allowedSites.size;
      const taken = h.approvals.answer(requestId, "approve_for_session");
      if (taken || h.allowedSites.size !== siteCount) {
        h.lateAnswersTaken += 1;
      }
      await flushMicrotasks();
      return { op: "cancelAndReplay", ok: !taken };
    }

    if (a.op === "settleAllowed") {
      h.approvals.settleAllowed(() => undefined);
      await flushMicrotasks();
      return { op: "settleAllowed", ok: true };
    }

    if (a.op === "finishTicket") {
      const rec = h.reqs.at(a.idx);
      const ticket = rec?.ticket ?? null;
      if (ticket === null) {
        return { op: "finishTicket", ok: false };
      }
      if (
        rec !== undefined &&
        !h.streamClosed &&
        ticket.decision !== "deny" &&
        rec.firstFinishStatus === null
      ) {
        rec.firstFinishStatus = a.status;
      }
      ticket.finish(a.status);
      await flushMicrotasks();
      return { op: "finishTicket", ok: true };
    }

    h.closeHarness();
    await h.drainPromise;
    await flushMicrotasks();
    return { op: "closeStream", ok: true };
  },
  observe: (h) => ({
    streamClosed: h.streamClosed,
    lateAnswersTaken: h.lateAnswersTaken,
    reqCount: h.reqs.length,
    openReqIndices: h.reqs.filter((r) => r.ticket === null).map((r) => r.idx),
    approvedTicketIndices: h.reqs
      .filter((r) => r.ticket !== null && r.ticket.decision !== "deny")
      .map((r) => r.idx),
    sensitiveAutoApproved: h.reqs
      .filter(
        (r) =>
          r.sensitive &&
          r.acceptedDecision !== "approve" &&
          r.acceptedDecision !== "approve_for_session" &&
          r.ticket !== null &&
          r.ticket.decision !== "deny",
      )
      .map((r) => r.idx),
    deniedApproved: h.reqs
      .filter(
        (r) =>
          r.acceptedDecision === "deny" &&
          r.ticket !== null &&
          r.ticket.decision !== "deny",
      )
      .map((r) => r.idx),
    finishedTickets: h.reqs.flatMap((r) =>
      r.firstFinishStatus !== null && r.requestId !== null
        ? [
            {
              normalizedId: normalizeId(h, r.requestId),
              expectedStatus:
                r.firstFinishStatus === "completed"
                  ? ("succeeded" as const)
                  : ("failed" as const),
            },
          ]
        : [],
    ),
    events: h.events.map((ev) => {
      if (ev.type === "approval.requested") {
        return {
          type: ev.type,
          normalizedId: normalizeId(h, ev.request.requestId),
        };
      }
      if (ev.type === "interaction.resolved") {
        return { type: ev.type, normalizedId: normalizeId(h, ev.requestId) };
      }
      if (ev.type === "tool.completed") {
        return {
          type: ev.type,
          normalizedId: normalizeId(h, ev.toolCall.id),
          status: ev.result.status,
        };
      }
      return { type: ev.type };
    }),
  }),
  close: async (h) => {
    h.closeHarness();
    await h.drainPromise;
  },
});

export default test<
  Act,
  Record<string, never>,
  { approvals: typeof approvalsHost }
>({
  id: "action-approvals",
  maxSteps: 16,
  concurrency: 3,
  hosts: { approvals: approvalsHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.approvals;
    const out: Choice<Act>[] = [];

    if (!snap.streamClosed && snap.reqCount < 6) {
      for (const site of SITES) {
        out.push(
          choice<Act>(
            { op: "request", site, sensitive: false, preAborted: false },
            2,
          ),
        );
      }
      out.push(
        choice<Act>(
          {
            op: "request",
            site: "example.com",
            sensitive: true,
            preAborted: false,
          },
          1,
        ),
      );
      out.push(
        choice<Act>(
          {
            op: "request",
            site: "example.com",
            sensitive: false,
            preAborted: true,
          },
          1,
        ),
      );
    }

    for (const idx of snap.openReqIndices) {
      out.push(choice<Act>({ op: "answer", idx, decision: "approve" }, 2));
      out.push(
        choice<Act>({ op: "answer", idx, decision: "approve_for_session" }, 2),
      );
      out.push(choice<Act>({ op: "answer", idx, decision: "deny" }, 2));
      out.push(choice<Act>({ op: "abort", idx }, 2));
      out.push(choice<Act>({ op: "cancelAndReplay", idx }, 2));
    }

    if (snap.reqCount > 0) {
      out.push(choice<Act>({ op: "answer", idx: 0, decision: "approve" }, 1));
    }

    out.push(choice<Act>({ op: "settleAllowed" }, 2));

    for (const idx of snap.approvedTicketIndices) {
      out.push(
        choice<Act>({ op: "finishTicket", idx, status: "completed" }, 2),
      );
      out.push(choice<Act>({ op: "finishTicket", idx, status: "failed" }, 1));
    }

    if (!snap.streamClosed && snap.reqCount > 0) {
      out.push(choice<Act>({ op: "closeStream" }, 1));
    }

    return out;
  },
  act(w, a) {
    w.hosts.approvals.send(a);
  },
  check(w) {
    const snap = w.snapshots.approvals;
    expect(
      snap.lateAnswersTaken,
      "cancelled-approvals-cannot-grant-sites",
    ).toEqual(0);
    const requested = new Set<number>();
    const resolved = new Map<number, number>();
    const completed = new Map<number, number>();

    for (const ev of snap.events) {
      if (ev.type === "approval.requested" && ev.normalizedId !== undefined) {
        assert(
          !requested.has(ev.normalizedId),
          "unique-request-id",
          `duplicate requestId #${ev.normalizedId}`,
        );
        requested.add(ev.normalizedId);
      }
      if (ev.type === "interaction.resolved" && ev.normalizedId !== undefined) {
        assert(
          requested.has(ev.normalizedId),
          "resolved-after-requested",
          `resolved unknown #${ev.normalizedId}`,
        );
        resolved.set(ev.normalizedId, (resolved.get(ev.normalizedId) ?? 0) + 1);
      }
      if (ev.type === "tool.completed" && ev.normalizedId !== undefined) {
        assert(
          (resolved.get(ev.normalizedId) ?? 0) >= 1,
          "completed-after-resolved",
          `tool.completed before interaction.resolved for #${ev.normalizedId}`,
        );
        completed.set(
          ev.normalizedId,
          (completed.get(ev.normalizedId) ?? 0) + 1,
        );
      }
    }

    for (const count of resolved.values()) {
      expect(count, "resolved-at-most-once").toEqual(1);
    }
    for (const count of completed.values()) {
      expect(count, "completed-at-most-once").toEqual(1);
    }

    // Sensitive requests are never auto-approved by settleAllowed(), and denied requests never produce approved tickets.
    expect(
      snap.sensitiveAutoApproved.length,
      "sensitive-never-auto-approved",
    ).toEqual(0);
    expect(snap.deniedApproved.length, "denied-never-approved").toEqual(0);

    // Every approved ticket first finished while stream was open emits its own completion with matching status.
    const completedStatusById = new Map<number, string | undefined>();
    for (const ev of snap.events) {
      if (ev.type === "tool.completed" && ev.normalizedId !== undefined) {
        completedStatusById.set(ev.normalizedId, ev.status);
      }
    }
    for (const ft of snap.finishedTickets) {
      expect(
        completedStatusById.get(ft.normalizedId),
        "finished-ticket-emits-matching-completion",
      ).toEqual(ft.expectedStatus);
    }

    if (snap.streamClosed) {
      for (const id of requested) {
        expect(resolved.get(id) ?? 0, "all-resolved-on-close").toEqual(1);
      }
      expect(snap.openReqIndices.length, "no-open-requests-on-close").toEqual(
        0,
      );
    }
  },
});
