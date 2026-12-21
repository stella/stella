import { expectTypeOf } from "bun:test";

import type { ApiClient } from "@stll/api-client";
import type { FeedbackSubmitResponse } from "@stll/api-contract/feedback";
import type { GeneratedVisualPage } from "@stll/api-contract/generated-visual";
import type { LegalResolveResponse } from "@stll/api-contract/legal-resolve";
import type { OperationTree, WireAnswer } from "@stll/api-contract/operations";
import type { ChatTurnResumeProbe } from "@stll/chat/resume-contract";

import type { WebRoutes } from "@/generated/api-routes.gen";

type Method = Record<
  "body" | "params" | "query" | "headers" | "response",
  unknown
>;

type ClientOperations<T> = T extends Method
  ? { [K in keyof T]: K extends "response" ? WireAnswer<T[K]> : T[K] }
  : { [K in keyof T]: ClientOperations<T[K]> };

type Operations = OperationTree<ChatTurnResumeProbe>;
type Client = ClientOperations<Operations>;

// Compare each method separately. Whole-tree equality can succeed before
// the checker reaches a nested request or response field.
type Same<A, B> =
  (<T>(value: T) => T extends A ? 1 : 2) extends <T>(
    value: T,
  ) => T extends B ? 1 : 2
    ? true
    : false;
type DifferentKeys<A, B> = {
  [K in keyof A | keyof B]: K extends keyof A & keyof B
    ? Same<Pick<A, K>, Pick<B, K>> extends true
      ? never
      : K
    : K;
}[keyof A | keyof B];

// The printer adds common refusals. Check every declared answer and every
// other non-error status without mirroring the server's refusal list.
type CheckedStatus<
  Code extends string | number,
  Declared,
> = Code extends Declared
  ? Code
  : `${Code}` extends `${4 | 5}${string}`
    ? never
    : Code;

type AnswerDrift<A, B> = CheckedStatus<
  DifferentKeys<A, B> & (string | number),
  keyof A
>;

type Mismatches<Expected, Printed, Path extends string = ""> = [
  Printed,
] extends [never]
  ? Path
  : Expected extends Method
    ? Printed extends Method
      ? | `${Path}/${Exclude<DifferentKeys<Expected, Printed>, "response" | symbol>}`
        | `${Path}/response/${AnswerDrift<Expected["response"], Printed["response"]>}`
      : Path
    : {
        [K in keyof Expected & string]: K extends keyof Printed
          ? Mismatches<Expected[K], Printed[K], `${Path}/${K}`>
          : `${Path}/${K}`;
      }[keyof Expected & string];

type Drift = Mismatches<Client, WebRoutes>;
expectTypeOf<never>().toEqualTypeOf<Drift>();

type Contacts = Client["v1"]["contacts"];
expectTypeOf<
  Contacts[":contactId"]["get"]["response"][200]["createdAt"]
>().toEqualTypeOf<string>();
type Export = Awaited<
  ReturnType<ApiClient<WebRoutes>["v1"]["contacts"]["export"]["get"]>
>;
type ExportData = Extract<Export, { error: null }>["data"];
expectTypeOf<ExportData>().toEqualTypeOf<
  Contacts["export"]["get"]["response"][200]
>();
expectTypeOf<Extract<ExportData, string>>().toEqualTypeOf<string>();
expectTypeOf<Exclude<ExportData, string>["version"]>().toEqualTypeOf<1>();
expectTypeOf<Export["response"]>().toEqualTypeOf<Response>();

type V1 = WebRoutes["v1"];
type Resolved = WireAnswer<{ 200: LegalResolveResponse }>[200];
type Feedback = WebRoutes["public"]["feedback"]["post"]["response"];
expectTypeOf<Feedback[200]>().toEqualTypeOf<FeedbackSubmitResponse>();
expectTypeOf<Feedback[400]["error"]["hint"]>().toEqualTypeOf<string>();
expectTypeOf<Feedback[422]["error"]["hint"]>().toEqualTypeOf<string>();
expectTypeOf<Feedback[429]["error"]["hint"]>().toEqualTypeOf<string>();
expectTypeOf<
  V1["user-files"][":fileId"]["visual"]["get"]["response"][200]
>().toEqualTypeOf<GeneratedVisualPage>();
expectTypeOf<
  V1["case"][":country"]["decisions"]["resolve"]["get"]["response"][200]
>().toEqualTypeOf<Resolved>();
expectTypeOf<
  V1["law"][":country"]["citations"]["resolve"]["get"]["response"][200]
>().toEqualTypeOf<Resolved>();
expectTypeOf<
  V1["external-preview"]["file"]["post"]["response"][200]
>().toEqualTypeOf<Blob>();
expectTypeOf<
  V1["chat"]["threads"][":threadId"]["messages"][":messageId"]["files.zip"]["get"]["response"][200]
>().toEqualTypeOf<Blob>();
type Downloads = V1["files"][":workspaceId"];
expectTypeOf<
  Downloads["scrubbed"][":fieldId"]["get"]["response"][200]
>().toEqualTypeOf<Blob>();
expectTypeOf<
  Downloads["stamped"][":fieldId"]["get"]["response"][200]
>().toEqualTypeOf<Blob>();
expectTypeOf<
  V1["lists"][":workspaceId"]["verifications"]["chronology"]["export"]["get"]["response"][200]
>().toEqualTypeOf<string | Blob>();
expectTypeOf<
  V1["workspaces"][":workspaceId"]["document-reviews"]["runs"][":runId"]["export"]["get"]["response"][200]
>().toEqualTypeOf<string | Blob>();

type CreatedKey = V1["api-keys"]["post"]["response"][200];
expectTypeOf<Pick<CreatedKey, "audience">>().toExtend<{
  audience?: string;
}>();
expectTypeOf<Record<never, never>>().toExtend<Pick<CreatedKey, "audience">>();
expectTypeOf<
  V1["time-entries"][":workspaceId"]["export"]["pdf"]["get"]["response"][200]
>().toEqualTypeOf<Blob>();
type Turn = V1["chat"]["threads"][":threadId"]["turns"][":turnId"];
expectTypeOf<
  Turn["resume"]["get"]["response"][200]
>().toEqualTypeOf<ChatTurnResumeProbe>();
expectTypeOf<Turn["join"]["get"]["response"][200]>().toEqualTypeOf<
  ChatTurnResumeProbe | ReadableStream<Uint8Array>
>();
expectTypeOf<
  V1["notifications"]["events"]["get"]["response"][200]
>().toEqualTypeOf<ReadableStream<Uint8Array>>();
expectTypeOf<
  V1["files"][":workspaceId"]["print-pdf"][":fieldId"]["get"]["response"][200]
>().toEqualTypeOf<Blob>();
