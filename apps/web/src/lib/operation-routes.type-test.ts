import { expectTypeOf } from "bun:test";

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
expectTypeOf<
  Contacts["export"]["get"]["response"][200]
>().toEqualTypeOf<Response>();
