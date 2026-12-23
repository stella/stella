import type {
  decideMany,
  decideWithoutRecovery,
} from "@/api/lib/workflow/decisions/decide";

type Generation = NonNullable<Parameters<typeof decideMany>[0]["generation"]>;
type Without<TGeneration, TKey extends string> = TGeneration extends unknown
  ? Omit<TGeneration, TKey>
  : never;
type CustomerGeneration = Extract<Generation, { dataClass: "customer" }>;

declare const generation: CustomerGeneration;
declare const withoutCompletion: Without<CustomerGeneration, "completion">;
declare const withoutAdmission: Without<CustomerGeneration, "admission">;

export const complete: Generation = generation;
// @ts-expect-error A customer decision states its completion.
export const missingCompletion: Generation = withoutCompletion;
// @ts-expect-error A customer decision states its admission.
export const missingAdmission: Generation = withoutAdmission;
export const unlisted: Generation = {
  ...withoutCompletion,
  // @ts-expect-error A cloud-only decision is on the backlog.
  completion: "example.new-decision",
};

type UnrecoveredId = Parameters<typeof decideWithoutRecovery>[0]["id"];
// @ts-expect-error A decision without a local run is on the backlog.
export const unlistedId: UnrecoveredId = "example.new-decision";
