import { panic } from "better-result";

/**
 * The value-based fee schedules of § 13 RVG (lawyers) and § 34 GKG (courts),
 * in euro cents, one entry per version of the statute. A schedule gives the
 * fee at a rate of 1.0: a first fee up to EUR 500, then one increase for
 * every started step, wider as the value grows.
 */

type FeeStep = {
  /** The value this band ends at; null for the open last band. */
  upTo: bigint | null;
  /** The value each increase covers, once started. */
  step: bigint;
  increase: bigint;
};

export type FeeSchedule = {
  /** The first day whose mandates or proceedings the version governs. */
  from: string;
  firstFee: bigint;
  steps: readonly FeeStep[];
};

const FIRST_BAND_END = 50_000n;

/** Both statutes use the same bands; only the amounts differ. */
const BANDS = [
  { upTo: 200_000n, step: 50_000n },
  { upTo: 1_000_000n, step: 100_000n },
  { upTo: 2_500_000n, step: 300_000n },
  { upTo: 5_000_000n, step: 500_000n },
  { upTo: 20_000_000n, step: 1_500_000n },
  { upTo: 50_000_000n, step: 3_000_000n },
  { upTo: null, step: 5_000_000n },
] as const;

type BandIncreases = readonly [
  bigint,
  bigint,
  bigint,
  bigint,
  bigint,
  bigint,
  bigint,
];

const schedule = (
  from: string,
  firstFee: bigint,
  increases: BandIncreases,
): FeeSchedule => ({
  from,
  firstFee,
  steps: BANDS.map((band, index) => ({
    ...band,
    increase: increases[index] ?? panic("Every band has an increase"),
  })),
});

/** § 13 Abs. 1 RVG, newest version first. */
export const LAWYER_FEE_SCHEDULES = [
  schedule("2025-06-01", 5150n, [
    4150n,
    5950n,
    5500n,
    8600n,
    9950n,
    14_000n,
    17_500n,
  ]),
  schedule("2021-01-01", 4900n, [
    3900n,
    5600n,
    5200n,
    8100n,
    9400n,
    13_200n,
    16_500n,
  ]),
] as const;

/** § 34 Abs. 1 GKG, newest version first, with the KV 1100 minimum fee. */
export const COURT_FEE_SCHEDULES = [
  {
    ...schedule("2025-06-01", 4000n, [
      2100n,
      2250n,
      3050n,
      4050n,
      14_000n,
      21_000n,
      21_000n,
    ]),
    paymentOrderMinimum: 3800n,
  },
  {
    ...schedule("2021-01-01", 3800n, [
      2000n,
      2100n,
      2900n,
      3800n,
      13_200n,
      19_800n,
      19_800n,
    ]),
    paymentOrderMinimum: 3600n,
  },
] as const;

/** The version in force on `date`, or null before the oldest one here. */
export const scheduleOn = <Schedule extends FeeSchedule>(
  schedules: readonly Schedule[],
  date: string,
): Schedule | null => schedules.find(({ from }) => from <= date) ?? null;

/** The fee at a rate of 1.0 for a value in cents. */
export const feeAtValue = (
  { firstFee, steps }: FeeSchedule,
  value: bigint,
): bigint => {
  let fee = firstFee;
  let reached = FIRST_BAND_END;
  for (const { upTo, step, increase } of steps) {
    if (value <= reached) {
      break;
    }
    const covered = upTo === null || value < upTo ? value : upTo;
    // Every started step counts in full.
    fee += ((covered - reached + step - 1n) / step) * increase;
    reached = covered;
  }
  return fee;
};
