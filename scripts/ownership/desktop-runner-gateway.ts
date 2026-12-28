import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  group: "root-connection",
  id: "desktop-runner-gateway",
  capability: "Serving desktop runner sockets and queuing their run commands",
  owner: ["apps/api/src/lib/desktop-runner/runtime.ts"],
  summary:
    "The gateway authenticates each runner socket with the desktop account token and a single-use device proof, binds it to account, organization, installation and device key, and speaks the runner protocol over it. " +
    "Postgres holds runner sessions, run assignments with leases, queued commands and the acknowledged event log; a doorbell nudges the task holding a socket and a sweep catches lost nudges. " +
    "A change that takes a member's access away asks `access-ended.ts` to end the runs that lost it. " +
    "The control half picks a computer, queues commands and reads a run's events for the rest of the API.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/desktop-runner/runtime"],
    allowed: [
      {
        path: "apps/api/src/server.ts",
        reason: "Starts the gateway at boot and drains it on shutdown.",
      },
      {
        path: "apps/api/src/handlers/desktop-runner/connect.ts",
        reason: "Hands the upgrade request to the gateway.",
      },
      {
        path: "apps/api/src/lib/feature-access/turned-off.ts",
        reason:
          "Names what ends when a member turns agents on their computer off.",
      },
      {
        path: "apps/api/src/handlers/chat/queue/chat-queue-sender.ts",
        reason:
          "Checks a queued message bound for the member's computer finds one connected before sending it.",
      },
      {
        path: "apps/api/src/handlers/chat/limit-reminder/limit-resume-sender.ts",
        reason:
          "Checks the member's computer is connected, and its agent no longer limited, before continuing a chat after a usage limit reset.",
      },
      {
        path: "apps/api/src/handlers/chat/messages/list.ts",
        reason:
          "Reads whether the thread's active turn on the member's computer takes a message mid-turn, for the page.",
      },
      {
        path: "apps/api/src/handlers/chat/local-run-plan.ts",
        reason:
          "Routes a chat turn bound for the member's computer through the control and reads its run back.",
      },
      {
        path: "apps/api/src/mcp/agent-run-app-calls.ts",
        reason:
          "Keeps what the MCP server answered a run's token for a tool a chat app presents, so the chat turn can pair the run's reported calls with it.",
      },
      {
        path: "apps/api/src/mcp/context.ts",
        reason:
          "Reads which chat a run's token belongs to, for a tool that answers from the chat's matters, and uses up the member's approval of a call.",
      },
      {
        path: "apps/api/src/lib/ai-execution/customer-completion.ts",
        reason:
          "Starts an AI action's completion on the acting member's computer through the control and waits for its answer on the run bell.",
      },
      {
        path: "apps/api/src/lib/agent-skills/law-member-computer-effects.ts",
        reason:
          "Cancels, through the control, the law suggestion run of a member who took back their agreement or stopped for today.",
      },
      {
        path: "apps/api/src/lib/ai-execution/action-place-deps.ts",
        reason:
          "Reads the member's computers and their open completions to decide where an AI action can run.",
      },
      {
        path: "apps/api/src/handlers/chat/multi-model-consult-local.ts",
        reason:
          "Starts local multi-model consult completions on the acting member's computer through the control and waits for their answers on the run bell.",
      },
      {
        path: "apps/api/src/handlers/chat/local-runners.ts",
        reason:
          "Reads the member's computers and harness reports for the chat composer.",
      },
      {
        path: "apps/api/src/lib/desktop-runner/site-grants.ts",
        reason:
          "Sends the member's website approvals, after a change to them, to their runs still going through the control.",
      },
      {
        path: "apps/api/src/handlers/chat/turns/steer.ts",
        reason:
          "Queues a message for the open run of the member's running chat turn through the control.",
      },
      {
        path: "apps/api/src/handlers/chat/turns/answer-request.ts",
        reason:
          "Hands the member's answer to what the open run of their running chat turn asked, through the control.",
      },
      {
        path: "apps/api/src/handlers/chat/document-calls/claim.ts",
        reason:
          "Gives a page of the member the change their run asked for in the open document, through the control.",
      },
      {
        path: "apps/api/src/handlers/chat/document-calls/answer.ts",
        reason:
          "Stores what the page's editor returned for that change and wakes the run's waiting call, through the control.",
      },
      {
        path: "apps/api/src/handlers/chat/local-folder-approval.ts",
        reason:
          "Records the member's OK for turns to work in a folder linked on one of their computers.",
      },
      {
        path: "apps/api/src/handlers/chat/messages/local-files-undo.ts",
        reason:
          "Asks the turn's computer to undo the turn's file changes and reads where that undo stands.",
      },
      {
        path: "apps/api/src/handlers/chat/threads/background-tasks.ts",
        reason:
          "Reads what a chat's runs left running in the background on the member's computers.",
      },
      {
        path: "apps/api/src/handlers/chat/threads/stop-background-tasks.ts",
        reason:
          "Asks the member's computers to end what a chat's runs left running in the background.",
      },
      {
        path: "apps/api/src/handlers/chat/fork/create.ts",
        reason:
          "Copies what the steps of a forked thread's messages stored to the fork, on the owner connection that alone writes it.",
      },
      {
        path: "apps/api/src/handlers/chat/local-run-step-content.ts",
        reason:
          "Reads what a step of the member's own run produced, as stored with the step's thread.",
      },
      {
        path: "apps/api/src/handlers/chat/run-outputs/awaited-step-content.ts",
        reason:
          "Stores a step a finished run announced it still had to send, for the computer the run ran on.",
      },
      {
        path: "apps/api/src/handlers/chat/run-outputs/step-content.ts",
        reason:
          "Stores what a step produced for the run whose agent token sends it, against that run's storage budget.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
