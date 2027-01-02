import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  type ChatCloudStart,
  type ChatLocalFolderOption,
  chatLocalFolderOptions,
  type ChatLocalHarnessOption,
  chatLocalHarnessOptionsFor,
  type LocalRunFolderProblem,
  type LocalRunTargetState,
} from "@stll/api-contract/chat-local-run-state";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_KIND,
  type ChatLocalRunHarness,
  type ChatLocalRunReadiness,
  type ChatLocalRunTarget,
  type ChatRunTarget,
  type DesktopSetUpHarness,
  isDesktopSetUpHarness,
} from "@stll/api-contract/chat-run-target";
import { desktopAgentSettingsUrl } from "@stll/api-contract/desktop-account-link";
import {
  DESKTOP_RUNNER_LINKED_FOLDER_STATE,
  type DesktopRunnerApprovalMode,
} from "@stll/api-contract/desktop-runner";
import { BidiText } from "@stll/ui/bidi-text";
import {
  ChevronDownIcon,
  CloudIcon,
  KeyRoundIcon,
  LaptopIcon,
  PlusIcon,
} from "@stll/ui/icons";
import {
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
} from "@stll/ui/menu";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { LocalHarnessIcon } from "@/components/ai-provider-icons";
import {
  CHAT_LOCAL_HARNESS_NAMES,
  CHAT_OWN_FOLDER_VALUE,
  CLOUD_PERMISSION_KEYS,
  cloudRunTargetWithin,
  defaultHarnessModel,
  LOCAL_RUN_PERMISSION_KEYS,
  localRunMaxApprovals,
  localRunModelLabel,
  localRunTargetFor,
  type PermissionView,
  permissionView,
  runFolderValue,
  runOnPlaceValue,
  sameRunTarget,
  withRunFolder,
} from "@/components/chat/chat-run-target-menu.logic";
import { useOrganizationModelKey } from "@/components/require-ai-key";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { AUTOMATIC_APPROVALS } from "@/features/chat/new-chat-target.logic";
import { localRunnersOptions } from "@/features/chat/queries";
import { useDesktopLaunch } from "@/features/chat/use-desktop-launch";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { openDesktopUrl } from "@/lib/desktop-bridge";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";

type UnavailableState = Exclude<
  ChatLocalHarnessOption["state"],
  "ready" | "limit_until"
>;

const UNAVAILABLE_LABEL_KEY = {
  needs_login: "chat.localRun.stateNeedsLogin",
  not_installed: "chat.localRun.stateNotInstalled",
  unsupported: "chat.localRun.stateUnsupported",
  unavailable: "chat.localRun.stateUnavailable",
  offline: "chat.localRun.stateOffline",
  organization_off: "chat.localRun.stateOrganizationOff",
} as const satisfies Record<UnavailableState, TranslationKey>;

/** Why a linked folder cannot take a turn now. */
const FOLDER_PROBLEM_KEY = {
  offline: "chat.localRun.folderStateOffline",
  moved: "chat.localRun.folderStateMoved",
  protected: "chat.localRun.folderStateProtected",
  unreadable: "chat.localRun.folderStateUnreadable",
  computer_offline: "chat.localRun.stateOffline",
  unlinked: "chat.localRun.folderStateUnlinked",
} as const satisfies Record<LocalRunFolderProblem, TranslationKey>;

/** How a harness that runs in one mode behaves, said once in its place. */
const FIXED_PERMISSION_KEY = {
  codex: "chat.localRun.permissionSandboxed",
  "claude-code": "chat.localRun.permissionAskDescription",
  antigravity: "chat.localRun.permissionAskDescription",
} as const satisfies Record<ChatLocalRunHarness, TranslationKey>;

/**
 * Why a harness cannot take a turn now, as the Run on menu and the composer
 * bar both say it; `null` while it can.
 */
const useHarnessStateLabel = () => {
  const t = useTranslations();
  const format = useFormatter();
  return (option: ChatLocalHarnessOption): string | null => {
    switch (option.state) {
      case "ready":
        return null;
      case "limit_until":
        return t("chat.localRun.stateLimitUntil", {
          time: format.dateTime(
            new Date(option.resetsAt),
            MEDIUM_DATE_SHORT_TIME_FORMAT,
          ),
        });
      case "needs_login":
      case "not_installed":
      case "unsupported":
      case "unavailable":
      case "offline":
      case "organization_off":
        return t(UNAVAILABLE_LABEL_KEY[option.state]);
      default:
        option satisfies never;
        return panic("Unknown harness state");
    }
  };
};

/**
 * Why the member's computers cannot take a turn on the chosen target now,
 * as the composer bar says it; `null` while they can.
 */
export const useLocalRunTargetStateLabel = () => {
  const t = useTranslations();
  const harnessLabel = useHarnessStateLabel();
  return (state: LocalRunTargetState): string | null => {
    switch (state.type) {
      case "ready":
        return null;
      case "harness":
        return harnessLabel(state.option);
      case "model_unavailable":
        return t("chat.localRun.stateModelUnavailable");
      case "not_allowed":
        return t("chat.localRun.stateUnavailable");
      case "folder":
        return t(FOLDER_PROBLEM_KEY[state.problem]);
      case "folder_pending":
        return t("chat.localRun.folderStatePending");
      default:
        state satisfies never;
        return panic("Unknown local run target state");
    }
  };
};

/**
 * Why a new chat started in the cloud although the member last chose their
 * computer, as the where chip says it.
 */
export const useCloudStartLabel = () => {
  const t = useTranslations();
  const stateLabel = useLocalRunTargetStateLabel();
  return ({ harness, why }: ChatCloudStart): string => {
    switch (why.type) {
      case "unavailable":
        return t("chat.runOn.startedInCloud", {
          harness: CHAT_LOCAL_HARNESS_NAMES[harness],
          state: stateLabel(why.state) ?? t("chat.localRun.stateUnavailable"),
        });
      case "check_failed":
        return t("chat.runOn.startedInCloudCheckFailed");
      default:
        why satisfies never;
        return panic("Unknown cloud start");
    }
  };
};

/**
 * What a member does about a harness that cannot take a turn now, said in
 * its row of the where chip; a usage limit says when it lifts instead.
 */
const UNAVAILABLE_HINT_KEY = {
  needs_login: "chat.runOn.hintSignIn",
  not_installed: "chat.runOn.hintInstall",
  unsupported: "chat.runOn.hintUpdate",
  unavailable: "chat.runOn.hintCheck",
  offline: "chat.runOn.hintOffline",
  organization_off: "chat.runOn.hintOrganizationOff",
} as const satisfies Record<UnavailableState, TranslationKey>;

/**
 * Agents the member installs and signs in to themselves, outside stella
 * desktop: what to do about one that cannot take a turn yet.
 */
const MEMBER_SETUP_HINT_KEY =
  "chat.runOn.hintAntigravity" satisfies TranslationKey;

export const useHarnessHint = () => {
  const t = useTranslations();
  const stateLabel = useHarnessStateLabel();
  return (option: ChatLocalHarnessOption): string | null => {
    const memberSetup = !isDesktopSetUpHarness(option.harness);
    switch (option.state) {
      case "ready":
        return null;
      case "limit_until":
        return stateLabel(option);
      case "needs_login":
      case "not_installed":
      case "unsupported":
      case "unavailable":
        return memberSetup
          ? t(MEMBER_SETUP_HINT_KEY)
          : t(UNAVAILABLE_HINT_KEY[option.state]);
      case "offline":
      case "organization_off":
        return t(UNAVAILABLE_HINT_KEY[option.state]);
      default:
        option satisfies never;
        return panic("Unknown harness state");
    }
  };
};

/** A place and the line under it that says what choosing it means. */
const PlaceLabel = ({
  title,
  description,
}: {
  title: string;
  description: string;
}) => (
  <span className="flex min-w-0 flex-col py-0.5">
    <span>{title}</span>
    <span className="text-muted-foreground text-2xs text-pretty">
      {description}
    </span>
  </span>
);

const NO_HARNESS_OPTIONS: readonly ChatLocalHarnessOption[] = [];

/**
 * The member's computers could not be read: nothing is claimed about them,
 * and the member can read them again.
 */
export const ReadinessRetry = ({
  retry,
}: {
  retry: () => Promise<unknown>;
}) => {
  const t = useTranslations();
  return (
    <>
      <p className="text-muted-foreground text-2xs px-2 pb-1.5 text-pretty">
        {t("chat.runOn.checkFailed")}
      </p>
      <MenuItem
        onClick={() => {
          detached(retry(), "chat-run-on.retry-readiness");
        }}
      >
        {t("common.retry")}
      </MenuItem>
    </>
  );
};

/**
 * An agent on a computer that is not connected. Choosing it opens stella
 * desktop on this click and says so until a computer connects; the agent
 * is then offered in its place. A launch that times out leaves the row as
 * it was. The menu stays open meanwhile.
 */
const OfflineHarnessItem = ({
  activeOrganizationId,
  harness,
  name,
  hint,
}: {
  activeOrganizationId: string;
  harness: ChatLocalRunHarness;
  name: string;
  hint: string;
}) => {
  const t = useTranslations();
  const desktop = useDesktopLaunch(activeOrganizationId);
  const opening = desktop.state.type === "opening";
  return (
    <MenuItem
      closeOnClick={false}
      disabled={opening}
      onClick={() => {
        detached(desktop.launch(), "chat-run-on.open-desktop");
      }}
    >
      {/* PlaceLabel's layout; the description is a status region that
          stays mounted, so the change to the opening message is announced. */}
      <span className="flex min-w-0 items-start gap-2 py-0.5">
        <LocalHarnessIcon
          className="mt-0.5 size-4 shrink-0"
          harness={harness}
        />
        <span className="flex min-w-0 flex-col">
          <span>{name}</span>
          <span
            className="text-muted-foreground text-2xs text-pretty"
            role="status"
          >
            {opening ? t("settings.account.desktopCardOpeningTitle") : hint}
          </span>
        </span>
      </span>
    </MenuItem>
  );
};

/** A harness the member sets up at its card in stella desktop's Settings. */
type DesktopSetupOption = {
  harness: DesktopSetUpHarness;
  state: Exclude<UnavailableState, "offline" | "organization_off">;
};

/** Each harness's sign-in, named by its button in stella desktop. */
const SIGN_IN_STEPS_KEY = {
  codex: "chat.runOn.stepsSignInCodex",
  "claude-code": "chat.runOn.stepsSignInClaudeCode",
} as const satisfies Record<DesktopSetUpHarness, TranslationKey>;

/**
 * The way to the harness's card by hand, said once the link to it was
 * handed over: stella desktop may not be on this computer, or may be one
 * too old to know the link, and nothing tells this page which.
 */
const useDesktopSetupSteps = () => {
  const t = useTranslations();
  return (option: DesktopSetupOption): string => {
    const harness = CHAT_LOCAL_HARNESS_NAMES[option.harness];
    switch (option.state) {
      case "needs_login":
        return t(SIGN_IN_STEPS_KEY[option.harness]);
      case "not_installed":
        return t("chat.runOn.stepsInstall", { harness });
      case "unsupported":
      case "unavailable":
        return t("chat.runOn.stepsCheck", { harness });
      default:
        option.state satisfies never;
        return panic("Unknown harness setup state");
    }
  };
};

/**
 * An agent its computer reports but cannot run yet: signed out, not
 * installed, a version it cannot use, or not available. Choosing it opens
 * stella desktop's Settings at the agent's card, where a signed-out agent's
 * sign-in starts; the row then says how to get there by hand. The menu
 * stays open meanwhile.
 */
const DesktopSetupHarnessItem = ({
  option,
  name,
  hint,
}: {
  option: DesktopSetupOption;
  name: string;
  hint: string;
}) => {
  const steps = useDesktopSetupSteps();
  const [opened, setOpened] = useState(false);
  return (
    <MenuItem
      closeOnClick={false}
      onClick={() => {
        openDesktopUrl(desktopAgentSettingsUrl(option.harness));
        setOpened(true);
      }}
    >
      {/* PlaceLabel's layout; the description is a status region that
          stays mounted, so the change to the steps is announced. */}
      <span className="flex min-w-0 items-start gap-2 py-0.5">
        <LocalHarnessIcon
          className="mt-0.5 size-4 shrink-0"
          harness={option.harness}
        />
        <span className="flex min-w-0 flex-col">
          <span>{name}</span>
          <span
            className="text-muted-foreground text-2xs text-pretty"
            role="status"
          >
            {opened ? steps(option) : hint}
          </span>
        </span>
      </span>
    </MenuItem>
  );
};

type ChatRunTargetMenuProps = {
  activeOrganizationId: string;
  /** Reads the member's computers only while the menu is open. */
  enabled: boolean;
  /** `null` while the place is not read: none is marked as chosen. */
  selected: ChatRunTarget | null;
  onSelect: (target: ChatRunTarget) => void;
  /** Why a new chat started in the cloud, said first; `null` otherwise. */
  startedInCloud: ChatCloudStart | null;
};

/** The shell owns the member's availability read. Never infer billing from a model name. */
const CloudAccount = ({ organizationId }: { organizationId: string }) => {
  const t = useTranslations();
  if (!useOrganizationModelKey(organizationId)) {
    return (
      <p className="text-muted-foreground text-2xs px-2 py-1.5">
        {t("chat.runOn.cloudDescription")}
      </p>
    );
  }
  return (
    <div className="flex items-center gap-2 px-2 py-1">
      <KeyRoundIcon aria-hidden="true" className="size-4 shrink-0" />
      <PlaceLabel
        title={t("chat.runOn.organizationKey")}
        description={t("chat.runOn.usageBilling")}
      />
    </div>
  );
};

type PlaceChoiceProps = {
  chosen: ChatRunTarget | null;
  offerComputer: boolean;
  showSetup: boolean;
  organizationId: string;
  maxApprovals: DesktopRunnerApprovalMode;
  choose: (target: ChatRunTarget) => void;
  showComputer: () => void;
};

const PlaceChoice = ({
  chosen,
  offerComputer,
  showSetup,
  organizationId,
  maxApprovals,
  choose,
  showComputer,
}: PlaceChoiceProps) => {
  const t = useTranslations();
  const selected = chosen ?? CHAT_CLOUD_RUN_TARGET;
  const onComputer = selected.kind === "local";
  return (
    <MenuRadioGroup value={chosen?.kind ?? null}>
      {offerComputer && (
        <>
          <MenuGroupLabel>{t("chat.runOn.where")}</MenuGroupLabel>
          <div className={cn(SEGMENTS_CLASS_NAME, "grid-cols-2")}>
            <MenuRadioItem
              appearance="segment"
              closeOnClick
              onClick={() =>
                choose(
                  cloudRunTargetWithin(
                    onComputer &&
                      selected.approvals === AUTOMATIC_APPROVALS.local
                      ? AUTOMATIC_APPROVALS.cloud
                      : selected.approvals,
                    maxApprovals,
                  ),
                )
              }
              value={CHAT_RUN_TARGET_KIND.cloud}
            >
              <CloudIcon aria-hidden="true" />
              {t("chat.runOn.cloud")}
            </MenuRadioItem>
            <MenuRadioItem
              appearance="segment"
              closeOnClick={false}
              onClick={showComputer}
              value={CHAT_RUN_TARGET_KIND.local}
            >
              <LaptopIcon aria-hidden="true" />
              {t("chat.runOn.yourComputer")}
            </MenuRadioItem>
          </div>
        </>
      )}
      {chosen?.kind === CHAT_RUN_TARGET_KIND.cloud && !showSetup && (
        <CloudAccount organizationId={organizationId} />
      )}
    </MenuRadioGroup>
  );
};

type AgentList = "current" | "ready" | "setup";

type AgentChoicesOptions = {
  options: readonly ChatLocalHarnessOption[];
  selected: ChatRunTarget;
  agentList: AgentList;
};

const agentChoices = ({
  options,
  selected,
  agentList,
}: AgentChoicesOptions) => {
  const onComputer = selected.kind === "local";
  const showSetup = agentList === "setup";
  const ready = options.find(
    (option): option is ReadyHarnessOption => option.state === "ready",
  );

  const collapsed =
    onComputer &&
    agentList === "current" &&
    options.some(
      (option) =>
        option.state === "ready" && option.harness === selected.harness,
    ) &&
    options.some(
      (option) =>
        option.state === "ready" && option.harness !== selected.harness,
    );
  const hiddenSetup = (option: ChatLocalHarnessOption) =>
    ready !== undefined &&
    !showSetup &&
    option.state !== "ready" &&
    (!onComputer || selected.harness !== option.harness);
  const visible = options.filter(
    (option) =>
      !hiddenSetup(option) &&
      (!collapsed || option.harness === selected.harness),
  );
  return { ready, collapsed, visible, canConnect: options.some(hiddenSetup) };
};

export const ChatRunTargetMenu = ({
  activeOrganizationId,
  enabled,
  selected: chosen,
  onSelect,
  startedInCloud,
}: ChatRunTargetMenuProps) => {
  const t = useTranslations();
  // What a pick starts from, not where the chat runs, while that is unread.
  const selected = chosen ?? CHAT_CLOUD_RUN_TARGET;
  const [agentList, setAgentList] = useState<AgentList>("current");
  const showSetup = agentList === "setup";
  const hint = useHarnessHint();
  const cloudStartLabel = useCloudStartLabel();
  const runnersView = queryView(
    useQuery({
      ...localRunnersOptions(activeOrganizationId),
      enabled,
    }),
  );
  const readiness =
    runnersView.type === "items" ? runnersView.items : undefined;
  // Until the member's computers are read, no agent is listed; a member who
  // may not run turns on a computer sees only the way back to the cloud.
  // With a linked folder chosen, the agents listed are the folder's
  // computer's, which its turns run on.
  const listed = chatLocalHarnessOptionsFor(readiness, selected);
  const options = listed ?? NO_HARNESS_OPTIONS;
  const choose = (target: ChatRunTarget) => {
    if (chosen === null || !sameRunTarget(target, chosen)) {
      onSelect(target);
    }
  };
  const maxApprovals = localRunMaxApprovals(readiness);
  const permissions =
    chosen === null || (showSetup && chosen.kind === "cloud")
      ? null
      : permissionView(chosen, options, maxApprovals);
  const permissionKeys =
    selected.kind === CHAT_RUN_TARGET_KIND.cloud
      ? CLOUD_PERMISSION_KEYS
      : LOCAL_RUN_PERMISSION_KEYS;
  const onComputer = selected.kind === CHAT_RUN_TARGET_KIND.local;
  const { ready, collapsed, visible, canConnect } = agentChoices({
    options,
    selected,
    agentList,
  });
  const showAgents = onComputer || chosen === null || showSetup;
  // Moving to the computer picks its first ready agent on its recommended
  // model and keeps the menu open, so the member can change the agent, the
  // folder or the permissions next. With no agent ready, the agents' rows
  // below say what to set up.
  const showComputer = () => {
    if (onComputer) {
      return;
    }
    if (ready === undefined) {
      setAgentList("setup");
    } else {
      choose(
        localRunTargetFor({
          selected,
          option: ready,
          model: defaultHarnessModel(ready).id,
          maxApprovals,
        }),
      );
    }
  };

  return (
    <>
      {startedInCloud !== null && (
        <>
          <p className="text-muted-foreground px-2 py-1.5 text-xs text-pretty">
            {cloudStartLabel(startedInCloud)}
          </p>
          <MenuSeparator />
        </>
      )}
      <PlaceChoice
        chosen={chosen}
        offerComputer={
          readiness?.status === "enabled" ||
          runnersView.type === "error" ||
          chosen?.kind !== "cloud"
        }
        showSetup={showSetup}
        organizationId={activeOrganizationId}
        maxApprovals={maxApprovals}
        choose={choose}
        showComputer={showComputer}
      />
      {((showAgents && options.length > 0) || runnersView.type === "error") && (
        <>
          <MenuSeparator />
          <MenuRadioGroup
            value={chosen === null ? null : runOnPlaceValue(chosen)}
          >
            <MenuGroupLabel>
              {t("settings.account.betaLocalAgents")}
            </MenuGroupLabel>
            {runnersView.type === "error" && (
              <ReadinessRetry retry={runnersView.retry} />
            )}
            {showAgents &&
              visible.map((option) => {
                const name = CHAT_LOCAL_HARNESS_NAMES[option.harness];
                if (option.state === "offline") {
                  return (
                    <OfflineHarnessItem
                      activeOrganizationId={activeOrganizationId}
                      harness={option.harness}
                      hint={hint(option) ?? ""}
                      key={option.harness}
                      name={name}
                    />
                  );
                }
                if (
                  option.state === "limit_until" ||
                  option.state === "organization_off"
                ) {
                  // Nothing on this computer changes it: a usage limit lifts
                  // on its own, and the organization decides the other.
                  return (
                    <MenuItem disabled key={option.harness}>
                      <PlaceLabel
                        description={hint(option) ?? ""}
                        title={name}
                      />
                    </MenuItem>
                  );
                }
                if (option.state !== "ready") {
                  const { harness } = option;
                  if (!isDesktopSetUpHarness(harness)) {
                    // Set up outside stella desktop: there is nothing to open.
                    return (
                      <MenuItem disabled key={harness}>
                        <span className="flex min-w-0 items-start gap-2">
                          <LocalHarnessIcon
                            className="mt-1 size-4 shrink-0"
                            harness={harness}
                          />
                          <PlaceLabel
                            description={hint(option) ?? ""}
                            title={name}
                          />
                        </span>
                      </MenuItem>
                    );
                  }
                  return (
                    <DesktopSetupHarnessItem
                      hint={hint(option) ?? ""}
                      key={option.harness}
                      name={name}
                      option={{ harness, state: option.state }}
                    />
                  );
                }
                // The agent keeps the chat's model when it is the one chosen.
                const target =
                  selected.kind === "local" &&
                  selected.harness === option.harness
                    ? selected
                    : localRunTargetFor({
                        selected,
                        option,
                        model: defaultHarnessModel(option).id,
                        maxApprovals,
                      });
                return (
                  <MenuRadioItem
                    aria-label={name}
                    aria-expanded={collapsed ? false : undefined}
                    closeOnClick={!collapsed}
                    key={option.harness}
                    onClick={() =>
                      collapsed ? setAgentList("ready") : choose(target)
                    }
                    value={runOnPlaceValue(target)}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <LocalHarnessIcon
                        className="size-4 shrink-0"
                        harness={option.harness}
                      />
                      <span className="min-w-0 flex-1">
                        <PlaceLabel
                          title={name}
                          description={t("onboarding.aiSubscription")}
                        />
                      </span>
                      <TruncatedText
                        render={<BidiText as="span" />}
                        className="text-muted-foreground text-xs"
                      >
                        {localRunModelLabel(readiness, target) ?? target.model}
                      </TruncatedText>
                      {collapsed && <ChevronDownIcon aria-hidden="true" />}
                    </span>
                  </MenuRadioItem>
                );
              })}
          </MenuRadioGroup>
        </>
      )}
      {permissions?.type === "fixed" && (
        <>
          <MenuSeparator />
          <MenuGroup>
            <MenuGroupLabel>{t("chat.localRun.permissions")}</MenuGroupLabel>
            <p className="text-muted-foreground text-2xs px-2 pb-1.5 text-pretty">
              {t(FIXED_PERMISSION_KEY[permissions.harness])}
            </p>
          </MenuGroup>
        </>
      )}
      {permissions?.type === "choice" && (
        <PermissionChoice
          hint={
            selected.kind === CHAT_RUN_TARGET_KIND.cloud
              ? t("chat.runOn.browserScope")
              : t("chat.runOn.localScope")
          }
          keys={permissionKeys}
          modes={permissions.modes}
          onChoose={(mode) => choose({ ...selected, approvals: mode })}
          selected={selected.approvals}
        />
      )}
      {showAgents && canConnect && (
        <MenuItem closeOnClick={false} onClick={() => setAgentList("setup")}>
          <PlusIcon aria-hidden="true" />
          {t("chat.runOn.connectAgent")}
        </MenuItem>
      )}
      {onComputer && (
        <FolderChoice
          readiness={readiness}
          selected={selected}
          choose={choose}
        />
      )}
    </>
  );
};

const FolderChoice = ({
  readiness,
  selected,
  choose,
}: {
  readiness: ChatLocalRunReadiness | undefined;
  selected: ChatLocalRunTarget;
  choose: (target: ChatLocalRunTarget) => void;
}) => {
  const t = useTranslations();
  const folders = chatLocalFolderOptions(readiness);
  if (folders.length === 0 && selected.folder === undefined) {
    return null;
  }
  return (
    <>
      <MenuSeparator />
      <MenuRadioGroup value={runFolderValue(selected)}>
        <MenuGroupLabel>{t("common.folder")}</MenuGroupLabel>
        <MenuRadioItem
          onClick={() => choose(withRunFolder(selected, undefined))}
          value={CHAT_OWN_FOLDER_VALUE}
        >
          {t("chat.localRun.folderOwn")}
        </MenuRadioItem>
        {folders.map((option) => (
          <LinkedFolderItem
            key={`${option.folder.desktopId}:${option.folder.linkId}`}
            onChoose={() => choose(withRunFolder(selected, option.folder))}
            option={option}
          />
        ))}
        <p className="text-muted-foreground text-2xs px-2 pb-1.5 text-pretty">
          {t("chat.localRun.folderHint")}
        </p>
      </MenuRadioGroup>
    </>
  );
};

type ReadyHarnessOption = Extract<ChatLocalHarnessOption, { state: "ready" }>;

/** A row of choices laid out as one segmented control. */
const SEGMENTS_CLASS_NAME = "bg-muted mx-2 grid gap-1 rounded-md p-1";

const PermissionChoice = ({
  hint,
  keys,
  modes,
  selected,
  onChoose,
}: {
  hint: string;
  keys: typeof LOCAL_RUN_PERMISSION_KEYS | typeof CLOUD_PERMISSION_KEYS;
  modes: Extract<PermissionView, { type: "choice" }>["modes"];
  selected: DesktopRunnerApprovalMode;
  onChoose: (mode: DesktopRunnerApprovalMode) => void;
}) => {
  const t = useTranslations();
  return (
    <>
      <MenuSeparator />
      <MenuRadioGroup value={selected}>
        <MenuGroupLabel>{t("chat.localRun.permissions")}</MenuGroupLabel>
        <p className="text-muted-foreground text-2xs px-2 pb-1.5 text-pretty">
          {hint}
        </p>
        {modes.map(({ mode, availability }) => {
          const label = t(keys[mode].label);
          const restricted = availability !== "available";
          const reason =
            availability === "computer"
              ? t("chat.localRun.permissionUnavailable")
              : t("chat.localRun.permissionAboveLimit");
          return (
            <MenuRadioItem
              aria-label={
                restricted
                  ? t("chat.localRun.selectionStateLabel", {
                      selection: label,
                      state: reason,
                    })
                  : label
              }
              closeOnClick={false}
              disabled={restricted}
              key={mode}
              onClick={() => onChoose(mode)}
              value={mode}
            >
              <PlaceLabel
                title={label}
                description={restricted ? reason : t(keys[mode].description)}
              />
            </MenuRadioItem>
          );
        })}
      </MenuRadioGroup>
    </>
  );
};

/**
 * A folder linked on one of the member's computers, by its name only; one
 * that cannot take a turn now says why and cannot be chosen.
 */
const LinkedFolderItem = ({
  option,
  onChoose,
}: {
  option: ChatLocalFolderOption;
  onChoose: () => void;
}) => {
  const t = useTranslations();
  const { state } = option;
  return (
    <MenuRadioItem
      disabled={state !== DESKTOP_RUNNER_LINKED_FOLDER_STATE.available}
      onClick={onChoose}
      value={option.folder.linkId}
    >
      <EntityKindIcon className="size-3.5 shrink-0" kind="folder" />
      <span className="flex min-w-0 flex-col py-0.5">
        <TruncatedText render={<BidiText as="span" />}>
          {option.folder.name}
        </TruncatedText>
        {state === DESKTOP_RUNNER_LINKED_FOLDER_STATE.available ? null : (
          <span className="text-muted-foreground text-2xs">
            {t(FOLDER_PROBLEM_KEY[state])}
          </span>
        )}
      </span>
    </MenuRadioItem>
  );
};
