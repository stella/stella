import { type Choice, choice, expect, host, test } from "@anomaly/tear/mbt";
import { Result, TaggedError } from "better-result";

import { completeInvitationAcceptance } from "@/lib/account/invitation-acceptance.logic";
import type { InvitationAcceptance } from "@/lib/account/invitation-acceptance.logic";

const sequence = [
  { stage: "accept", weight: 1 },
  { stage: "activate", weight: 3 },
  { stage: "refresh", weight: 3 },
  { stage: "leave", weight: 0 },
  { stage: "invalidate", weight: 1 },
] as const;
const handoffSteps = sequence.map(({ stage }) => stage);
type Stage = (typeof handoffSteps)[number];
type Failure = Exclude<Stage, "leave"> | "none";
type Action =
  | { op: "continue"; failure: Failure; acceptance: InvitationAcceptance }
  | { op: "openAnother" };

class InvitationStepRefusal extends TaggedError("InvitationStepRefusal")<{
  message: string;
}> {}

type Snapshot = {
  invitation: number;
  accepted: boolean;
  left: boolean;
  calls: Stage[];
  activeOrganization: number | null;
  cachedOrganization: number | null;
  destinationOrganization: number | null;
  outcome: "idle" | "completed" | "refused";
};

const initialView = (): Snapshot => ({
  invitation: 1,
  accepted: false,
  left: false,
  calls: [],
  activeOrganization: null,
  cachedOrganization: null,
  destinationOrganization: null,
  outcome: "idle",
});
type App = {
  view: Snapshot;
  consumed: Set<number>;
};

const flow = host<App, Action, Action, Snapshot>({
  open: () => ({ view: initialView(), consumed: new Set() }),
  async act({ view, consumed }, action) {
    view.calls = [];
    if (action.op === "openAnother") {
      // Route id changes remount the invitation decision.
      view.invitation += 1;
      view.accepted = false;
      view.left = false;
      view.outcome = "idle";
      return action;
    }

    const { invitation } = view;
    const proceed = async (stage: Stage, effect?: () => void) => {
      view.calls.push(stage);
      await Promise.resolve();
      if (
        action.failure === stage ||
        (stage === "accept" && consumed.has(invitation))
      ) {
        return Result.err(
          new InvitationStepRefusal({
            message: `Invitation failed at ${stage}`,
          }),
        );
      }
      effect?.();
      return Result.ok();
    };
    const outcome = await completeInvitationAcceptance({
      accepted: view.accepted,
      accept: async () => {
        const accepted = await proceed("accept", () => {
          consumed.add(invitation);
        });
        return Result.isError(accepted)
          ? accepted
          : Result.ok(action.acceptance);
      },
      recordAccepted: () => {
        view.accepted = true;
      },
      activate: async () =>
        await proceed("activate", () => {
          view.activeOrganization = invitation;
        }),
      refreshSession: async () =>
        await proceed("refresh", () => {
          view.cachedOrganization = view.activeOrganization;
        }),
      leaveInvitation: async () => {
        (
          await proceed("leave", () => {
            view.left = true;
            view.destinationOrganization = view.cachedOrganization;
          })
        ).unwrap("Navigation is never a generated failure stage");
      },
      invalidateSession: async () => await proceed("invalidate"),
    });
    view.outcome = outcome.isErr() ? "refused" : "completed";
    return action;
  },
  observe: ({ view }) => ({ ...view, calls: [...view.calls] }),
});

export default test<Action, Snapshot, { flow: typeof flow }>({
  id: "invitation-acceptance-handoff",
  maxSteps: 16,
  hosts: { flow },
  state: initialView,
  choices({ state }): Choice<Action>[] {
    return state.left
      ? [choice({ op: "openAnother" })]
      : [
          ...sequence.flatMap(({ stage, weight }) =>
            stage === "leave"
              ? []
              : [
                  choice(
                    {
                      op: "continue",
                      failure: stage,
                      acceptance: "joined",
                    } as const,
                    weight,
                  ),
                ],
          ),
          choice({ op: "continue", failure: "none", acceptance: "joined" }, 3),
          choice(
            { op: "continue", failure: "none", acceptance: "role_kept" },
            2,
          ),
          choice({ op: "openAnother" }),
        ];
  },
  act(w, action) {
    const s = w.state;
    w.hosts.flow.send(action);
    if (action.op === "openAnother") {
      s.invitation += 1;
      s.accepted = false;
      s.left = false;
      s.outcome = "idle";
      s.calls = [];
      return;
    }

    // The failed stage is observable, while only earlier stages take effect.
    const begin = s.accepted ? handoffSteps.indexOf("activate") : 0;
    // A kept role is shown first; the handoff waits for the next click.
    const last =
      !s.accepted && action.acceptance === "role_kept"
        ? handoffSteps.indexOf("activate")
        : handoffSteps.length;
    const fail = handoffSteps.findIndex(
      (stage, index) =>
        index >= begin && index < last && stage === action.failure,
    );
    const end = fail === -1 ? last : fail;
    const succeeded = new Set(handoffSteps.slice(begin, end));
    s.calls = handoffSteps.slice(begin, fail === -1 ? end : end + 1);
    s.outcome = fail === -1 ? "completed" : "refused";
    s.accepted ||= succeeded.has("accept");
    if (succeeded.has("activate")) {
      s.activeOrganization = s.invitation;
    }
    if (succeeded.has("refresh")) {
      s.cachedOrganization = s.invitation;
    }
    if (succeeded.has("leave")) {
      s.left = true;
      s.destinationOrganization = s.invitation;
    }
  },
  check({ snapshots, state }) {
    const actual = snapshots.flow;
    expect(actual.calls, "invitation-handoff-order").toEqual([...state.calls]);
    expect(actual.accepted, "acceptance-survives-partial-handoff").toEqual(
      state.accepted,
    );
    expect(actual.left, "navigation-waits-for-session").toEqual(state.left);
    expect(actual.outcome, "failures-reach-mutation-owner").toEqual(
      state.outcome,
    );
    expect(actual.activeOrganization, "activate-invited-organization").toEqual(
      state.activeOrganization,
    );
    expect(
      actual.destinationOrganization,
      "destination-uses-invited-session",
    ).toEqual(state.destinationOrganization);
  },
});
