import { expectTypeOf } from "bun:test";

import type { ApiClient } from "@stll/api-client";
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
