import { expect, test } from "bun:test";

import { FOLIO_COLLAB_SEED_CLAIM_STALE_MS } from "@stll/api-contract/folio-collab";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  createSeedClaim,
  SEED_CLAIM_REUSE_MS,
} from "./folio-collaboration-seed-claim";
import {
  FolioCollaborationSeedPreparingError,
  waitForFolioCollaborationSeed,
} from "./folio-collaboration-seed-receipt";

type Join = { generation: number; shouldSeed: boolean };

const open = () => {
  const clock = { now: 1_000_000 };
  const claim = createSeedClaim<Join>({ now: () => clock.now });
  /** A join whose answer takes `answeredAfterMs` to arrive. */
  const join = async (answer: Join, answeredAfterMs = 0) =>
    await claim.track(async () => {
      clock.now += answeredAfterMs;
      return await Promise.resolve(answer);
    });
  return { claim, clock, join };
};

const wanted = { generation: 2, shouldSeed: true };

test("a claim is held well inside the server's window, counted from the request", async () => {
  const { claim, clock, join } = open();
  expect(claim.held()).toBeNull();
  const answeredAfterMs = 5000;
  await join(wanted, answeredAfterMs);
  clock.now += SEED_CLAIM_REUSE_MS - answeredAfterMs;
  expect(claim.held()).toEqual(wanted);
  clock.now += 1;
  expect(claim.held()).toBeNull();
  // It stays forgotten when the clock is set back.
  clock.now -= 10_000;
  expect(claim.held()).toBeNull();
});

test("a clock set behind the request forgets the claim", async () => {
  const { claim, clock, join } = open();
  await join(wanted);
  clock.now -= 1;
  expect(claim.held()).toBeNull();
});

test("the latest answer decides, and a join without one changes nothing", async () => {
  const { claim, join } = open();
  await join(wanted);
  const failure = new RangeError("The join was refused");
  expect(
    await rejectionOf(
      claim.track(async () => await Promise.reject<Join>(failure)),
    ),
  ).toBe(failure);
  expect(claim.held()).toEqual(wanted);

  const later = { generation: 4, shouldSeed: true };
  await join(later);
  expect(claim.held()).toEqual(later);
  await join({ generation: 4, shouldSeed: false });
  expect(claim.held()).toBeNull();
});

const AGE_STEP_MS = 500;

test.each([0, 1000, 5000, 10_000])(
  "at every age a claim is reused, or the wait outlasts the server's hold: request latency %d ms",
  async (latencyMs) => {
    const ages = Array.from(
      { length: FOLIO_COLLAB_SEED_CLAIM_STALE_MS / AGE_STEP_MS + 1 },
      (_, step) => step * AGE_STEP_MS,
    );
    const outcomes = await Promise.all(
      ages.map(async (ageMs) => {
        const { claim, clock, join } = open();
        await join(wanted, latencyMs);
        const heldUntil = clock.now + FOLIO_COLLAB_SEED_CLAIM_STALE_MS;
        clock.now += ageMs;
        const opened = await waitForFolioCollaborationSeed<Join>({
          join: async () =>
            await claim.track(async () => {
              if (clock.now <= heldUntil) {
                throw new FolioCollaborationSeedPreparingError({
                  message: "Preparing",
                });
              }
              return await Promise.resolve({ generation: 3, shouldSeed: true });
            }),
          ownClaim: claim.held,
          signal: new AbortController().signal,
          wait: async (delayMs) => {
            clock.now += delayMs;
            await Promise.resolve();
          },
        });
        return { ageMs, opens: opened.isOk() };
      }),
    );
    expect(outcomes.filter(({ opens }) => !opens)).toEqual([]);
  },
);
