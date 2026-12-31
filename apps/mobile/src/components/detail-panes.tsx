import { useTransition } from "react";

import { useTranslations } from "use-intl";

import { useIsMounted } from "@stll/ui/effects";

import { ChatThreadView } from "@/components/chat-thread-view";
import { ChatTitle } from "@/components/chat-title";
import { EntityDetailSheet } from "@/components/entity-detail-sheet";
import { KeyboardAvoidingPane } from "@/components/keyboard-avoiding-pane";
import { MatterName } from "@/components/matter-name";
import { MatterOverview } from "@/components/matter-overview";
import { Pane } from "@/components/pane";
import { useSelection } from "@/components/selection";
import { SafeAreaView } from "@/components/ui/safe-area-view";
import type {
  MatterSelection,
  TaskSelection,
  ThreadSelection,
} from "@/components/use-selections";
import { useSession } from "@/connection/session-provider";

/**
 * The thread selected in the chats' list, beside it: its messages and the
 * message box, which rides above the keyboard as on the thread's own screen.
 */
export const ThreadPane = ({ thread }: { thread: ThreadSelection }) => {
  const t = useTranslations("tabs");
  const { state } = useSession();

  return (
    <Pane
      title={
        <ChatTitle
          fallback={thread.title ?? t("chat")}
          fresh={thread.fresh === true}
          threadId={thread.threadId}
        >
          {(title) => title}
        </ChatTitle>
      }
    >
      <KeyboardAvoidingPane>
        {state.status === "signed-in" ? (
          <ChatThreadView
            dictated={undefined}
            fresh={thread.fresh === true}
            matterId={thread.matterId}
            shareId={undefined}
            source={state.source}
            threadId={thread.threadId}
          />
        ) : null}
      </KeyboardAvoidingPane>
    </Pane>
  );
};

/** The matter selected in the matters' list, beside it, as its own screen opens. */
export const MatterPane = ({ matter }: { matter: MatterSelection }) => {
  const { state } = useSession();

  return (
    <Pane
      title={
        <MatterName fallback={matter.name} matterId={matter.workspaceId}>
          {(name) => name}
        </MatterName>
      }
    >
      {state.status === "signed-in" ? (
        <MatterOverview
          // Another matter is another overview.
          key={matter.workspaceId}
          source={state.source}
          workspaceId={matter.workspaceId}
        />
      ) : null}
    </Pane>
  );
};

/** The task selected in the tasks' list, beside it, as its sheet shows it. */
export const TaskPane = ({ task }: { task: TaskSelection }) => {
  const { state } = useSession();
  const selection = useSelection();
  const mounted = useIsMounted();
  const transition = useTransition();

  return state.status === "signed-in" ? (
    <SafeAreaView edges={["top"]}>
      <EntityDetailSheet
        inline
        transition={transition}
        entityId={task.entityId}
        onDeleted={() => {
          // The list may have opened another task during the request.
          if (mounted()) {
            selection.select("task", null);
          }
        }}
        source={state.source}
        workspaceId={task.workspaceId}
      />
    </SafeAreaView>
  ) : null;
};
