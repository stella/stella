import { panic } from "better-result";
import * as v from "valibot";

export const JOURNEY_EXCEPTION_DIRECTORY = "apps/web/e2e/core/exceptions";

const exceptionSchema = v.strictObject({
  id: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]*$/u)),
  owner: v.pipe(v.string(), v.nonEmpty()),
  reason: v.pipe(v.string(), v.nonEmpty()),
  expiresAt: v.pipe(v.string(), v.isoTimestamp()),
  /** Surfaces, or `area:<name>` for the known gaps of one area. */
  covers: v.pipe(v.array(v.string()), v.nonEmpty()),
});
export type JourneyException = v.InferOutput<typeof exceptionSchema>;

const gapsSchema = v.record(v.string(), v.pipe(v.string(), v.nonEmpty()));
/** Each known gap with the area that owes its journey. */
export type JourneyGaps = v.InferOutput<typeof gapsSchema>;

export const parseJourneyGaps = (source: string): JourneyGaps =>
  v.parse(gapsSchema, JSON.parse(source));

export const isArea = (claim: string) => claim.startsWith("area:");

/** False once the last known gap of every area it names is closed. */
export const excusesSomething = (
  { covers }: Pick<JourneyException, "covers">,
  gaps: JourneyGaps,
) => {
  const open = new Set(Object.values(gaps).map((area) => `area:${area}`));
  return covers.some((claim) => !isArea(claim) || open.has(claim));
};

export const journeyExceptionSource = (id: string) =>
  `${JOURNEY_EXCEPTION_DIRECTORY}/${id}.json`;

export const isJourneyExceptionSource = (file: string) =>
  file.startsWith(`${JOURNEY_EXCEPTION_DIRECTORY}/`);

/** One exception per file, so two changes never edit the same list. */
export const parseJourneyException = (
  file: string,
  source: string,
): JourneyException => {
  const exception = v.parse(exceptionSchema, JSON.parse(source));
  return journeyExceptionSource(exception.id) === file
    ? exception
    : panic(`${file} must carry its own name as the id`);
};
