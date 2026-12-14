import { choice, expect, host, test } from "@anomaly/tear/mbt";

import {
  createWorkflow,
  expectedStep,
  keys,
  memoryStore,
  type Outcome,
  outcomes,
} from "./workflow";

type Action = { op: Outcome };
type Snapshot = ReturnType<typeof expectedStep>;
const initial = () => ({
  remaining: keys.length,
  completed: false,
  events: [],
  takeover: false,
});
const cleanup = host<
  { run: ReturnType<typeof createWorkflow>; last: Snapshot },
  Action,
  Action,
  Snapshot
>({
  open: () => ({ run: createWorkflow(memoryStore()), last: initial() }),
  async act(app, action) {
    const { successor, ...observed } = await app.run(action.op);
    app.last = { ...observed, takeover: successor !== null };
    return action;
  },
  observe: (app) => app.last,
});

export default test<
  Action,
  { expected: Snapshot },
  { cleanup: typeof cleanup }
>({
  id: "entity-cleanup-recovery",
  hosts: { cleanup },
  maxSteps: 14,
  // Takeover happens inside the storage call, before the old worker settles.
  concurrency: 1,
  state: () => ({ expected: initial() }),
  choices: () => outcomes.map((op) => choice({ op })),
  act(w, a) {
    w.state.expected = expectedStep(a.op, w.state.expected);
    w.hosts.cleanup.send(a);
  },
  check(w) {
    expect(w.snapshots.cleanup, "delivery-order-and-recovery").toEqual({
      ...w.state.expected,
      events: [...w.state.expected.events],
    });
  },
});
