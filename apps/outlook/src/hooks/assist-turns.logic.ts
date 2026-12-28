import { Result } from "better-result";

import type { AIRanOn } from "@stll/api-contract/ai-execution";
import type { OutlookAISkill } from "@stll/api-contract/outlook-ai";
import type { SkillIconName } from "@stll/ui/skill-icon";

import type { AskEmailSource } from "@/lib/api-schemas";
import type { MailSnapshot } from "@/types";

export type AssistKind = "answer" | "draft" | "summary";

/** The skill a request follows, by what names it to the server and to people. */
export type AssistSkill = Pick<OutlookAISkill, "chat" | "name"> & {
  icon: SkillIconName;
};

export type AssistTurnState =
  | { type: "loading" }
  | {
      sources: AskEmailSource[];
      text: string;
      /** Where the answer ran: the member's computer or the cloud. */
      ranOn: AIRanOn;
      type: "ready";
    }
  | {
      message: string;
      /** What can be done: the same request again, the skill in stella's chat,
       *  or nothing here, as with a skill that is gone. */
      next: "chat" | "none" | "retry";
      type: "error";
    };

export type AssistTurn = {
  readonly id: string;
  /** The text sent to the model: the question, or the reply instruction. */
  readonly instruction: string;
  readonly kind: AssistKind;
  /** What the user asked for, shown as the turn's heading. */
  readonly prompt: string;
  readonly skill: AssistSkill | null;
  readonly state: AssistTurnState;
};

/** The email and matter a request reads, taken when it is sent. */
type AssistContext = {
  snapshot: MailSnapshot;
  workspaceId: string | null;
};

export type AssistRequest = AssistContext &
  Pick<AssistTurn, "instruction" | "kind" | "prompt" | "skill">;

type CreateAssistTurnsOptions = {
  errorFallback: string;
  maxTurns: number;
  newId: () => string;
  onChange: (turns: AssistTurn[]) => void;
  /** Answers one request; a rejection becomes `errorFallback`. */
  send: (request: AssistRequest) => Promise<AssistTurnState>;
};

/** Names a request: asked again while it runs, it is the same one. */
export const assistRequestName = ({
  instruction,
  kind,
  skill,
  workspaceId,
}: Pick<
  AssistRequest,
  "instruction" | "kind" | "skill" | "workspaceId"
>): string =>
  JSON.stringify([kind, workspaceId, skill?.chat.id ?? null, instruction]);

/**
 * The assistant's turns for one email, newest last; a failed turn can be
 * sent again in place. Both calls resolve once the answer is in, which holds
 * the request's name for as long as it runs.
 */
export const createAssistTurns = ({
  errorFallback,
  maxTurns,
  newId,
  onChange,
  send,
}: CreateAssistTurnsOptions) => {
  let turns: AssistTurn[] = [];

  const commit = (next: AssistTurn[]) => {
    turns = next;
    onChange(turns);
  };

  const setState = (id: string, state: AssistTurnState) =>
    commit(turns.map((turn) => (turn.id === id ? { ...turn, state } : turn)));

  const start = async (id: string, request: AssistRequest) => {
    const answered = await Result.tryPromise(async () => await send(request));
    setState(
      id,
      Result.isOk(answered)
        ? answered.value
        : { message: errorFallback, next: "retry", type: "error" },
    );
  };

  return {
    ask: async (request: AssistRequest) => {
      const turn: AssistTurn = {
        id: newId(),
        instruction: request.instruction,
        kind: request.kind,
        prompt: request.prompt,
        skill: request.skill,
        state: { type: "loading" },
      };
      commit([...turns, turn].slice(-maxTurns));
      await start(turn.id, request);
    },
    /** Sends a failed turn's request again, against the current email. */
    retry: async (id: string, context: AssistContext) => {
      const turn = turns.find((candidate) => candidate.id === id);
      if (
        turn?.state.type !== "error" ||
        turn.state.next !== "retry" ||
        (turn.skill && turn.skill.chat.workspaceId !== context.workspaceId)
      ) {
        return;
      }
      const request: AssistRequest = {
        instruction: turn.instruction,
        kind: turn.kind,
        prompt: turn.prompt,
        skill: turn.skill,
        snapshot: context.snapshot,
        workspaceId: context.workspaceId,
      };
      setState(id, { type: "loading" });
      await start(id, request);
    },
  };
};
