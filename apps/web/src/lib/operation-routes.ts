import type { OperationTree, WireAnswer } from "@stll/api-contract/operations";
import type { ChatTurnResumeProbe } from "@stll/chat/resume-contract";

import type { WebRoutes as Generated } from "@/generated/api-routes.gen";

// Keep the factory's shared refusal envelope and all unmigrated methods.
// Only descend into branches touched by a feature contract.
type ApplyOperations<TBase, TOperations> = TOperations extends {
  response: infer Answers;
}
  ? TBase extends { response: infer Current }
    ? {
        [K in keyof TOperations]: K extends "response"
          ? {
              [
                Status in keyof Current | keyof Answers
              ]: Status extends keyof Answers
                ? WireAnswer<Answers[Status]>
                : Current[Status & keyof Current];
            }
          : TOperations[K];
      }
    : never
  : {
      [K in keyof TBase]: K extends keyof TOperations
        ? ApplyOperations<TBase[K], TOperations[K]>
        : TBase[K];
    };

export type WebRoutes = ApplyOperations<
  Generated,
  OperationTree<ChatTurnResumeProbe>
>;
