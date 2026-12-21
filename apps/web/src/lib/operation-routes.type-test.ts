import { expectTypeOf } from "bun:test";

import type { ApiClient } from "@stll/api-client";
import type { FeedbackSubmitResponse } from "@stll/api-contract/feedback";
import type { GeneratedVisualPage } from "@stll/api-contract/generated-visual";
import type { LegalResolveResponse } from "@stll/api-contract/legal-resolve";
import type { OperationTree, WireAnswer } from "@stll/api-contract/operations";
import type { ChatTurnResumeProbe } from "@stll/chat/resume-contract";

import type { WebRoutes } from "@/generated/api-routes.gen";

// Compare every enrolled path and method. The printer still owns the common
// refusal envelope, so select only the statuses declared by each operation.
// Keep all request fields intact, including the optional replay header.
type PrintedOperations<TPrinted, TShape> = TShape extends {
  response: infer Answers;
}
  ? {
      [K in keyof TPrinted]: K extends "response"
        ? Pick<TPrinted[K], keyof Answers & keyof TPrinted[K]>
        : TPrinted[K];
    }
  : {
      [K in keyof TShape]: K extends keyof TPrinted
        ? PrintedOperations<TPrinted[K], TShape[K]>
        : never;
    };

type ClientOperations<T> = T extends { response: unknown }
  ? { [K in keyof T]: K extends "response" ? WireAnswer<T[K]> : T[K] }
  : { [K in keyof T]: ClientOperations<T[K]> };

type Operations = OperationTree<ChatTurnResumeProbe>;
type Client = ClientOperations<Operations>;
expectTypeOf<Client>().toEqualTypeOf<
  PrintedOperations<WebRoutes, Operations>
>();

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
>().toEqualTypeOf<ArrayBuffer>();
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
