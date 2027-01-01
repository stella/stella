import { Suspense, use, useState } from "react";

import { panic } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import {
  type ChatLocalRunApprovalAnswer,
  localRunAnswersSent,
  localRunApprovalOffers,
} from "@stll/api-contract/chat-local-run-approval-answers";
import {
  CHAT_LOCAL_RUN_GRANTING_ANSWERS,
  type ChatLocalRunApprovalChange,
  type ChatLocalRunApprovalGrant,
  type ChatLocalRunApprovalScope,
  type ChatLocalRunApprovalValue,
  isLocalRunCommandShortened,
  localRunApprovalListing,
  localRunApprovalPathsView,
} from "@stll/api-contract/chat-local-run-approval-paths";
import {
  type ChatLocalRunApprovalAsk,
  type ChatLocalRunRequest,
  type ChatLocalRunRequestAnswer,
  firstLocalRunRequest,
  type LocalRunRequestUnanswered,
  unansweredLocalRunRequest,
} from "@stll/api-contract/chat-local-run-request";
import {
  localRunApprovalSubtitle,
  localRunProposedPlan,
  localRunToolView,
} from "@stll/api-contract/chat-local-run-steps";
import {
  CHAT_TOOL_GRANT_SCOPES,
  type ChatToolGrantScope,
  type ConnectorGrantCoverage,
  externalMcpConnectorSlugOf,
} from "@stll/api-contract/chat-tool-grants";
import {
  getCompleteConnectorInputRows,
  humanizeIdentifier,
} from "@stll/api-contract/chat-tool-input-rows";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { QuestionCard } from "@/components/chat-input-card";
import {
  useAskedToolTitle,
  useLocalRunSubtitleText,
} from "@/components/local-run-subtitle";
import { useToolGrant } from "@/components/use-tool-grant";
import {
  useWaitingCallRead,
  type WaitingCallRead,
} from "@/components/use-waiting-call-read";
import { WriteFailureNotice } from "@/components/write-failure";
import { platformTimer, type Timer } from "@/connection/deadline";
import type { AccessTokenSource } from "@/connection/session";
import type { RequestAnswerDelivery } from "@/state/chat-pending-input";

/**
 * Why steps the run asked about went on without the person's answer, said
 * neutrally: the run's output beside them stands as it is.
 */
export const LocalRunRequestNotices = ({
  reasons,
}: {
  reasons: readonly LocalRunRequestUnanswered[];
}) => {
  const t = useTranslations("chat");
  return reasons.map((reason) => (
    <Text key={reason} variant="caption">
      {t(`localRun.request.${reason}`)}
    </Text>
  ));
};

/**
 * What the approval is about, beneath its title: the step a coding agent
 * takes itself, or every argument of another tool's call, uncut. An ask that
 * names no tool has only its message.
 */
const LocalRunApprovalAbout = ({
  ask: { input, message, scope, toolName },
}: {
  ask: ChatLocalRunApprovalAsk;
}) => {
  const t = useTranslations("chat");
  const subtitleText = useLocalRunSubtitleText();
  if (toolName === null) {
    return <Text selectable>{message}</Text>;
  }
  if (localRunToolView({ name: toolName, input, output: undefined }) === null) {
    return getCompleteConnectorInputRows({
      emptyLabel: t("inputEmpty"),
      input,
      requestLabel: t("inputRequest"),
    }).map((row) => (
      <View className="gap-0.5" key={row.key}>
        <Text variant="caption">{row.label}</Text>
        <Text selectable>{row.value}</Text>
      </View>
    ));
  }
  const about =
    localRunProposedPlan({ name: toolName, input }) ??
    subtitleText(localRunApprovalSubtitle({ name: toolName, input, scope }));
  return about === null || about === "" ? null : (
    <Text selectable>{about}</Text>
  );
};

/**
 * Every file and folder an approval touches, whatever tool asks: the first
 * ones, then how many follow, which opens the rest. A long path wraps.
 */
const ApprovalPaths = ({ paths }: { paths: readonly string[] }) => {
  const t = useTranslations("chat");
  const [extent, setExtent] = useState<"first" | "all">("first");
  const { shown, more } = localRunApprovalPathsView(paths, extent);
  if (shown.length === 0) {
    return null;
  }
  return (
    <View className="gap-1">
      <Text variant="caption">{t("localRun.approvalPaths")}</Text>
      {shown.map((path) => (
        <Text key={path} selectable style={{ writingDirection: "ltr" }}>
          {path}
        </Text>
      ))}
      <MoreFiles
        count={more}
        onOpen={() => {
          setExtent("all");
        }}
      />
    </View>
  );
};

/** Says how many lines of a text its approval could not carry. */
const LinesNotShown = ({ count }: { count: number }) => {
  const t = useTranslations("chat");
  return count === 0 ? null : (
    <Text variant="caption">
      {t("localRun.approvalLinesNotShown", { count })}
    </Text>
  );
};

/** What the action was given that its step does not show. */
const ApprovalFields = ({
  fields,
}: {
  fields: readonly ChatLocalRunApprovalValue[];
}) =>
  fields.map(({ hiddenLines, name, value }) => (
    <View className="gap-0.5" key={`${name}:${value}`}>
      <Text variant="caption">{humanizeIdentifier(name)}</Text>
      <Text selectable>{value}</Text>
      <LinesNotShown count={hiddenLines} />
    </View>
  ));

const CHANGE_LABELS = {
  add: "localRun.approvalChangeAdd",
  update: "localRun.approvalChangeUpdate",
  delete: "localRun.approvalChangeDelete",
  move: "localRun.approvalChangeMove",
} as const satisfies Record<ChatLocalRunApprovalChange["kind"], string>;

/** What the action does to each file: the first ones, then how many follow. */
const ApprovalChanges = ({
  changes,
}: {
  changes: readonly ChatLocalRunApprovalChange[];
}) => {
  const [extent, setExtent] = useState<"first" | "all">("first");
  const { shown, more } = localRunApprovalPathsView(changes, extent);
  return (
    <>
      {/* One file may be changed twice in one action. */}
      {shown.map((change) => (
        <ApprovalChange
          change={change}
          key={`${change.path}:${change.content}`}
        />
      ))}
      <MoreFiles
        count={more}
        onOpen={() => {
          setExtent("all");
        }}
      />
    </>
  );
};

/** One file and what happens to it; its contents open on request. */
const ApprovalChange = ({ change }: { change: ChatLocalRunApprovalChange }) => {
  const t = useTranslations("chat");
  const [content, setContent] = useState<"closed" | "open">("closed");
  const { hiddenLines, kind, movedTo, path } = change;
  return (
    <View className="gap-1">
      <Text variant="caption">{t(CHANGE_LABELS[kind])}</Text>
      <Text selectable style={{ writingDirection: "ltr" }}>
        {movedTo === null ? path : `${path} → ${movedTo}`}
      </Text>
      {content === "open" ? (
        <Text selectable style={{ writingDirection: "ltr" }}>
          {change.content}
        </Text>
      ) : null}
      <LinesNotShown count={hiddenLines} />
      {content === "closed" && change.content !== "" ? (
        <Button
          onPress={() => {
            setContent("open");
          }}
          size="sm"
          variant="ghost"
        >
          {t("localRun.approvalContentShow")}
        </Button>
      ) : null}
    </View>
  );
};

/** Opens the files a list leaves out, and says how many they are. */
const MoreFiles = ({
  count,
  onOpen,
}: {
  count: number;
  onOpen: () => void;
}) => {
  const t = useTranslations("chat");
  return count === 0 ? null : (
    <Button onPress={onOpen} size="sm" variant="ghost">
      {t("localRun.approvalMorePaths", { count })}
    </Button>
  );
};

/** Says that the step cuts the command, and opens the whole of it. */
const ApprovalCommand = ({ command }: { command: string }) => {
  const t = useTranslations("chat");
  const [extent, setExtent] = useState<"start" | "all">("start");
  return extent === "all" ? (
    <View className="gap-1">
      <Text variant="caption">{t("localRun.approvalCommand")}</Text>
      <Text selectable style={{ writingDirection: "ltr" }}>
        {command}
      </Text>
    </View>
  ) : (
    <View className="gap-1">
      <Text variant="caption">{t("localRun.approvalCommandShortened")}</Text>
      <Button
        onPress={() => {
          setExtent("all");
        }}
        size="sm"
        variant="ghost"
      >
        {t("localRun.approvalCommandShow")}
      </Button>
    </View>
  );
};

const GRANT_LABELS = {
  folder: "localRun.approvalGrantFolder",
  tool: "localRun.approvalGrantTool",
  rule: "localRun.approvalGrantRule",
} as const satisfies Record<ChatLocalRunApprovalGrant["type"], string>;

const GRANTED_BY = {
  approve: "localRun.approvalAlsoAllows",
  approve_for_session: "localRun.approvalAlsoAllowsInConversation",
} as const satisfies Record<ChatLocalRunApprovalGrant["by"], string>;

/** Says that the agent decides what it remembers, and its name for it. */
const ApprovalLasting = ({ option }: { option: string | null }) => {
  const t = useTranslations("chat");
  return (
    <View className="gap-0.5">
      <Text variant="caption">{t("localRun.approvalAgentRemembers")}</Text>
      {option === null ? null : <Text selectable>{option}</Text>}
    </View>
  );
};

/** What an answer allows beyond the one action, under the answer giving it. */
const ApprovalGrants = ({
  grants,
}: {
  grants: readonly ChatLocalRunApprovalGrant[];
}) => {
  const t = useTranslations("chat");
  return CHAT_LOCAL_RUN_GRANTING_ANSWERS.map((by) => {
    const given = grants.filter((grant) => grant.by === by);
    return given.length === 0 ? null : (
      <View className="gap-1" key={by}>
        <Text variant="caption">{t(GRANTED_BY[by])}</Text>
        {given.map(({ type, name }) => (
          <View key={`${type}:${name}`}>
            <Text variant="caption">{t(GRANT_LABELS[type])}</Text>
            <Text selectable style={{ writingDirection: "ltr" }}>
              {name}
            </Text>
          </View>
        ))}
      </View>
    );
  });
};

/**
 * All an approval allows, whatever tool asks: its whole command, what else it
 * was given, every path it touches, and what else the answer opens.
 */
const ApprovalScope = ({
  answers,
  scope,
}: {
  answers: readonly ChatLocalRunApprovalAnswer[];
  scope: ChatLocalRunApprovalScope;
}) => {
  const t = useTranslations("chat");
  switch (scope.type) {
    case "unknown":
      return (
        <Text variant="caption">{t("localRun.approvalScopeUnknown")}</Text>
      );
    case "known": {
      const { changes, paths, values } = localRunApprovalListing(scope);
      return (
        <>
          {scope.command !== null &&
          isLocalRunCommandShortened(scope.command) ? (
            <ApprovalCommand command={scope.command} />
          ) : null}
          <ApprovalChanges changes={changes} />
          <ApprovalFields fields={values} />
          <ApprovalPaths paths={paths} />
          <ApprovalGrants
            grants={scope.grants.filter(({ by }) => answers.includes(by))}
          />
          {scope.lasting !== null && answers.includes("approve_for_session") ? (
            <ApprovalLasting option={scope.lasting.option} />
          ) : null}
        </>
      );
    }
    default:
      scope satisfies never;
      return panic("Unknown approval scope");
  }
};

/**
 * What the run on the person's computer asks while its turn keeps running:
 * the request the longest waiting call of the live answer waits on.
 * Its answer goes to the run beside the turn; the turn's stream then closes
 * the request, which hides the card. The run may also go on without it, and
 * its end closes the request the same way, and the card then says why.
 */
export const LocalRunRequestCard = ({
  onAnswer,
  requests,
  source,
  threadId,
  timer = platformTimer,
}: {
  onAnswer: (
    requestId: string,
    answer: ChatLocalRunRequestAnswer,
  ) => Promise<RequestAnswerDelivery>;
  requests: readonly ChatLocalRunRequest[];
  source: AccessTokenSource;
  threadId: string;
  timer?: Timer;
}) => {
  // The request an answer is on its way for; the stream closes it.
  const [sent, setSent] = useState<string | null>(null);
  const request = firstLocalRunRequest(requests);
  if (request === null) {
    const reasons = [
      ...new Set(
        requests.flatMap(
          (closed) => unansweredLocalRunRequest(closed, true) ?? [],
        ),
      ),
    ];
    return reasons.length === 0 ? null : (
      <LocalRunRequestNotices reasons={reasons} />
    );
  }
  const { requestId } = request;
  const busy = sent === requestId;
  const answer = (
    reply: ChatLocalRunRequestAnswer,
    onNotTaken?: () => void,
  ) => {
    setSent(requestId);
    void (async () => {
      const outcome = await onAnswer(requestId, reply);
      if (outcome.type !== "answered") {
        onNotTaken?.();
      }
      // Not known to be taken: the person can answer again. Any other outcome
      // closes the request on the stream. A later request's answer keeps its
      // own mark.
      if (
        outcome.type === "not_sent" ||
        outcome.type === "unknown" ||
        outcome.type === "refused"
      ) {
        setSent((current) => (current === requestId ? null : current));
      }
    })();
  };
  const { ask } = request;
  if (ask.kind === "question") {
    return (
      <QuestionCard
        busy={busy}
        key={request.requestId}
        onAnswer={(reply, onNotTaken) => {
          if (reply.type !== "question") {
            return;
          }
          answer(
            reply.answers === null
              ? { type: "dismiss" }
              : { type: "question", answers: reply.answers },
            onNotTaken,
          );
        }}
        pause={{ interruptId: request.requestId, questions: ask.questions }}
      />
    );
  }
  return (
    <LocalRunApproval
      requestId={request.requestId}
      timer={timer}
      ask={ask}
      busy={busy}
      key={request.requestId}
      onAnswer={(decision) => {
        answer({ type: "approval", decision });
      }}
      source={source}
      threadId={threadId}
    />
  );
};

type LocalRunApprovalProps = {
  ask: ChatLocalRunApprovalAsk;
  busy: boolean;
  onAnswer: (decision: ChatLocalRunApprovalAnswer) => void;
  source: AccessTokenSource;
  threadId: string;
};

type AskedByRun = { requestId: string; timer: Timer };

/** One action to allow or deny. A connected service's is offered once the
 *  server has said what a standing approval would cover. */
const LocalRunApproval = ({
  requestId,
  timer,
  ...props
}: LocalRunApprovalProps & AskedByRun) => {
  const { toolName } = props.ask;
  return toolName === null || externalMcpConnectorSlugOf(toolName) === null ? (
    <LocalRunApprovalAnswers {...props} covers={null} />
  ) : (
    <ServiceRunApproval
      {...props}
      requestId={requestId}
      timer={timer}
      toolName={toolName}
    />
  );
};

const ServiceRunApproval = ({
  requestId,
  timer,
  toolName,
  ...props
}: LocalRunApprovalProps & AskedByRun & { toolName: string }) => {
  const { readInTime } = useWaitingCallRead(props);
  const [read] = useState(
    async () => await readInTime({ toolCallId: requestId, toolName }, timer),
  );
  return (
    <Suspense
      fallback={
        <View className="gap-3">
          <LocalRunApprovalHeading ask={props.ask} />
          <Loader size="sm" />
        </View>
      }
    >
      <ReadServiceRunApproval {...props} read={read} />
    </Suspense>
  );
};

const ReadServiceRunApproval = ({
  read,
  ...props
}: LocalRunApprovalProps & { read: Promise<WaitingCallRead> }) => (
  <LocalRunApprovalAnswers
    {...props}
    covers={use(read)?.grantCovers ?? "unknown"}
  />
);

const LocalRunApprovalHeading = ({ ask }: { ask: ChatLocalRunApprovalAsk }) => {
  const t = useTranslations("chat");
  const askedToolTitle = useAskedToolTitle();
  return (
    <View className="gap-0.5">
      <Text variant="label">{t("approvalTitle")}</Text>
      {ask.toolName === null ? null : (
        <Text variant="caption">
          {askedToolTitle({ name: ask.toolName, input: ask.input })}
        </Text>
      )}
    </View>
  );
};

/**
 * What the card offers of what the server would store. Where the server did
 * not say, an answer that would store an approval is left out.
 */
const offersOf = (
  ask: ChatLocalRunApprovalAsk,
  covers: ConnectorGrantCoverage | "unknown" | null,
): ReturnType<typeof localRunApprovalOffers> => {
  if (covers === "nothing") {
    return localRunApprovalOffers(ask, []);
  }
  const offers = localRunApprovalOffers(ask, CHAT_TOOL_GRANT_SCOPES);
  return covers === "unknown" && offers.conversation === "grant"
    ? { ...offers, conversation: null, always: false }
    : offers;
};

/** The action, with all that each answer allows. */
const LocalRunApprovalAnswers = ({
  ask,
  busy,
  covers,
  onAnswer,
  source,
  threadId,
}: LocalRunApprovalProps & {
  /** What a stored approval would cover of the connected service, `unknown`
   *  where the server did not say; `null` for a tool that is not a service's. */
  covers: ConnectorGrantCoverage | "unknown" | null;
}) => {
  const t = useTranslations("chat");
  const { failure, grant, granting } = useToolGrant({
    onGranted: () => {
      onAnswer("approve");
    },
    source,
    threadId,
  });
  // The server refuses to store what this member may not.
  const offers = offersOf(ask, covers);
  const held = busy || granting !== undefined;
  const store = (scope: ChatToolGrantScope) => {
    if (ask.toolName !== null) {
      void grant(ask.toolName, scope);
    }
  };
  const conversation = offers.conversation !== null && (
    <Button
      key="conversation"
      disabled={held}
      loading={granting === "conversation"}
      onPress={() => {
        if (offers.conversation === "grant") {
          store("conversation");
          return;
        }
        onAnswer("approve_for_session");
      }}
      size="sm"
      variant="outline"
    >
      {t("approvalAllowInConversation")}
    </Button>
  );
  return (
    <View className="gap-3">
      <LocalRunApprovalHeading ask={ask} />
      {ask.reason === null ? null : <Text selectable>{ask.reason}</Text>}
      <LocalRunApprovalAbout ask={ask} />
      <ApprovalScope answers={localRunAnswersSent(offers)} scope={ask.scope} />
      <DecisionBar
        footer
        cancel={
          <Button
            disabled={held}
            onPress={() => {
              onAnswer("deny");
            }}
            size="sm"
            variant="outline"
          >
            {t("approvalDeny")}
          </Button>
        }
        main={
          offers.once ? (
            <Button
              disabled={held}
              onPress={() => {
                onAnswer("approve");
              }}
              size="sm"
            >
              {t("approvalAllowOnce")}
            </Button>
          ) : (
            conversation
          )
        }
        others={[
          offers.once && conversation,
          offers.always && (
            <Button
              key="always"
              disabled={held}
              loading={granting === "always"}
              onPress={() => {
                store("always");
              }}
              size="sm"
              variant="outline"
            >
              {t("approvalAlwaysAllow")}
            </Button>
          ),
        ]}
      />
      <WriteFailureNotice failure={failure} message={t("grantFailed")} />
    </View>
  );
};
