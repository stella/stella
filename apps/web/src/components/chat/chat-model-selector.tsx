import { useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  type ChatCloudStart,
  localRunTargetState,
} from "@stll/api-contract/chat-local-run-state";
import type {
  ChatLocalRunTarget,
  ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { modelSelectionLabel } from "@stll/chat/model-selector";
import { BidiText } from "@stll/ui/bidi-text";
import {
  CircleHelpIcon,
  CloudIcon,
  LaptopIcon,
  SplitIcon,
} from "@stll/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { TruncatedText } from "@stll/ui/truncated-text";
import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import type { ProviderValue } from "@/components/ai-config-role-models.logic";
import { AIProviderIcon } from "@/components/ai-provider-icons";
import { ChatComposerChipsPending } from "@/components/chat/chat-composer-dock.pending";
import { ChatConsultPicker } from "@/components/chat/chat-consult-picker";
import { isAllLocalConsult } from "@/components/chat/chat-consult-picker.logic";
import {
  ChatModelOptionsMenu,
  chatRunOnTarget,
  type ComposerModelsMenuProps,
} from "@/components/chat/chat-model-options-menu";
import { EFFORT_LABEL_KEY } from "@/components/chat/chat-model-options-menu.logic";
import {
  ChatRunTargetMenu,
  useCloudStartLabel,
  useLocalRunTargetStateLabel,
} from "@/components/chat/chat-run-target-menu";
import {
  CHAT_LOCAL_HARNESS_NAMES,
  localRunModelLabel,
} from "@/components/chat/chat-run-target-menu.logic";
import { LocalFolderApproval } from "@/components/chat/local-folder-approval";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useChatConsult } from "@/features/chat/chat-consult-store";
import {
  localRunnersOptions,
  modelOptionsOptions,
} from "@/features/chat/queries";
import { useDesktopLaunch } from "@/features/chat/use-desktop-launch";
import { useFormatter } from "@/i18n/formatting-context";
import { useChatAnonymized } from "@/lib/chat-anonymized-store";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { queryView } from "@/lib/query-view.logic";

type ChatModelSelectorProps = {
  disabled?: boolean;
  models: ComposerModelsMenuProps;
};

/**
 * What the model chip shows: the choice, or `pending` while the label that
 * names it cannot be known yet (the stored choice, or the names the coding
 * agent or stella give its model, are still being read). A pending chip
 * holds the chip's box with a bar, so it never shows a label it then swaps.
 */
type TriggerView =
  | { type: "pending" }
  | {
      type: "ready";
      label: string;
      icon: React.ReactNode;
      /** An explicit choice reads as one; Auto stays quiet. */
      chosen: boolean;
    };

/**
 * The composer bar's two choices, from the composer's one choice owner:
 * where the chat runs (the cloud or the member's computer, with its coding
 * agent) and which model it uses there. A composer whose turns can run only
 * in the cloud says so without a choice; a member who may not run turns on a
 * computer sees the model chip alone.
 */
/**
 * A status-row chip keeps its width and its glyph's size in a narrow row (its
 * label truncates inside it instead), and dims while it cannot be used, as a
 * disabled button does.
 */
const STATUS_CHIP_TRIGGER_CLASS =
  "shrink-0 aria-disabled:cursor-default aria-disabled:opacity-64 [&_svg]:shrink-0";

/**
 * A chip that cannot be used yet (its choice is still loading, or the chat is
 * not ready) stays focusable and says why in its tooltip, as a disabled
 * `Button` with a reason does; the menu refuses to open meanwhile.
 */
const unavailableChip = (unavailable: boolean) =>
  unavailable ? ({ "aria-disabled": true } as const) : {};

export const ChatComposerChips = ({
  disabled = false,
  models,
}: ChatModelSelectorProps) => {
  const t = useTranslations();
  switch (models.state.type) {
    case "loading":
      // Until the stored choice is read, neither chip can say what it is.
      return <ChatComposerChipsPending />;
    case "failed":
      // Where turns run is known once the member picked it, and with it the
      // model of the agent there; stella's own is the thread's to say.
      return (
        <>
          <ComposerRunOnChip disabled={disabled} models={models} />
          {chatRunOnTarget(models.runTarget)?.kind === "local" && (
            <ChatModelSelector disabled={disabled} models={models} />
          )}
          <QueryViewFeedback
            layout="compact"
            message={t("common.loadFailed")}
            view={models.state.view}
          />
        </>
      );
    case "ready":
      return (
        <>
          <ComposerRunOnChip disabled={disabled} models={models} />
          <ChatModelSelector disabled={disabled} models={models} />
        </>
      );
    default:
      models.state satisfies never;
      return panic("Unknown stored choice state");
  }
};

const ComposerRunOnChip = ({
  disabled,
  models,
}: Required<ChatModelSelectorProps>) =>
  models.runTarget.type === "cloud_only" ? (
    <CloudOnlyPlace activeOrganizationId={models.activeOrganizationId} />
  ) : (
    <ChatRunOnChip
      activeOrganizationId={models.activeOrganizationId}
      disabled={disabled}
      onSelect={models.runTarget.select}
      selected={chatRunOnTarget(models.runTarget)}
      startedInCloud={
        models.runTarget.type === "choice"
          ? models.runTarget.startedInCloud
          : null
      }
    />
  );

/**
 * The member's computers, for what the row says about where a chat runs. They
 * are read only for a member who may use them, or while the chat runs on one;
 * for anyone else the read stays pending and the row says nothing.
 */
const useRunOnRunners = (
  activeOrganizationId: string,
  selected: ChatRunTarget | null = null,
) => {
  const mayRunOnComputer = useCallerFeatureEnabled(CALLER_FEATURE.localAgents);
  return queryView(
    useQuery({
      ...localRunnersOptions(activeOrganizationId),
      enabled: mayRunOnComputer || selected?.kind === "local",
    }),
  );
};

/**
 * Where a chat that offers no choice runs, for a member who can choose in
 * others: said, since their last choice may be their computer.
 */
const CloudOnlyPlace = ({
  activeOrganizationId,
}: {
  activeOrganizationId: string;
}) => {
  const t = useTranslations();
  const runnersView = useRunOnRunners(activeOrganizationId);
  // A failed read proves nothing about the member's computers, and where this
  // chat runs is certain either way.
  if (
    runnersView.type !== "error" &&
    (runnersView.type !== "items" || runnersView.items.status !== "enabled")
  ) {
    return null;
  }
  const place = t("chat.runOn.cloud");
  return (
    <span
      className="text-muted-foreground flex shrink-0 items-center gap-1 text-xs"
      data-composer-chip="run-on"
    >
      <CloudIcon aria-hidden="true" className="size-3.5" />
      <span className="sr-only">{t("chat.runOn.chipLabel", { place })}</span>
      <span aria-hidden="true" className="@max-xl/composer-status:hidden">
        {place}
      </span>
    </span>
  );
};

type ChatRunOnChipProps = {
  activeOrganizationId: string;
  disabled: boolean;
  selected: ChatRunTarget | null;
  onSelect: (target: ChatRunTarget) => void;
  startedInCloud: ChatCloudStart | null;
};

/**
 * Where the chat runs: [Cloud], or [Your computer · Codex], with the linked
 * folder's name when the chat works in one, and why the computer or folder
 * cannot take a turn now when it says so (offline, signed out, or stella
 * desktop opening). A new chat that started in the cloud although the
 * member last chose their computer says why in its name and tooltip. A place
 * that could not be read (`null`) is said to be so, never guessed. Its
 * name for assistive technology says the place in full ("Runs on: Your
 * computer, Codex").
 */
const ChatRunOnChip = ({
  activeOrganizationId,
  disabled,
  selected,
  onSelect,
  startedInCloud,
}: ChatRunOnChipProps) => {
  const t = useTranslations();
  const stateLabel = useLocalRunTargetStateLabel();
  const cloudStartLabel = useCloudStartLabel();
  const desktop = useDesktopLaunch(activeOrganizationId);
  const [open, setOpen] = useState(false);
  const runnersView = useRunOnRunners(activeOrganizationId, selected);
  const readiness =
    runnersView.type === "items" ? runnersView.items : undefined;
  const readFailed = runnersView.type === "error";
  // A member who may not run turns on a computer has one place: no chip. A
  // failed read proves nothing, so the chip stays and says so.
  if (
    !readFailed &&
    readiness?.status !== "enabled" &&
    selected?.kind !== "local"
  ) {
    return null;
  }
  const view = (() => {
    if (selected === null) {
      const unread = t("chat.runOn.checkFailed");
      return {
        label: unread,
        name: unread,
        icon: <CircleHelpIcon aria-hidden="true" className="size-3.5" />,
      };
    }
    if (selected.kind !== "local") {
      const place = t("chat.runOn.cloud");
      return {
        label: place,
        name:
          startedInCloud === null
            ? place
            : t("chat.runOn.placeState", {
                place,
                state: cloudStartLabel(startedInCloud),
              }),
        icon: <CloudIcon aria-hidden="true" className="size-3.5" />,
      };
    }
    const harness = CHAT_LOCAL_HARNESS_NAMES[selected.harness];
    const targetState =
      readiness === undefined ? null : localRunTargetState(readiness, selected);
    // A failed read claims nothing about the agent; the model's own state
    // is the model chip's to say. An offline computer whose desktop is
    // opening says so instead.
    const placeState = () => {
      if (readFailed) {
        return t("chat.runOn.checkFailed");
      }
      if (targetState === null || targetState.type === "model_unavailable") {
        return null;
      }
      if (
        desktop.state.type === "opening" &&
        targetState.type === "harness" &&
        targetState.option.state === "offline"
      ) {
        return t("settings.account.desktopCardOpeningTitle");
      }
      return stateLabel(targetState);
    };
    const state = placeState();
    // A linked folder is named, never its path: the API knows only the name.
    const { folder } = selected;
    const selection =
      folder === undefined
        ? t("chat.runOn.localSelection", { harness })
        : t("chat.runOn.localFolderSelection", {
            harness,
            folder: folder.name,
          });
    const place =
      folder === undefined
        ? t("chat.runOn.localPlace", { harness })
        : t("chat.runOn.localFolderPlace", { harness, folder: folder.name });
    return {
      label:
        state === null
          ? selection
          : t("chat.localRun.selectionStateLabel", { selection, state }),
      name:
        state === null ? place : t("chat.runOn.placeState", { place, state }),
      icon: <LaptopIcon aria-hidden="true" className="size-3.5" />,
    };
  })();
  const name =
    selected === null
      ? view.name
      : t("chat.runOn.chipLabel", { place: view.name });

  return (
    <Menu
      onOpenChange={(next) => {
        setOpen(next && !disabled);
      }}
      open={open && !disabled}
    >
      {/* A quiet caption in the status row, as the matter picker beside
          it. In a narrow status row (a side pane) the chip shows its icon
          alone rather than shrinking with the row, so its width stays put
          while its menu is open; the aria-label and tooltip still name the
          place. */}
      <MenuTrigger
        appearance="caption"
        aria-label={name}
        className={STATUS_CHIP_TRIGGER_CLASS}
        data-composer-chip="run-on"
        {...unavailableChip(disabled)}
        tooltip={disabled ? t("common.loading") : name}
      >
        {view.icon}
        <TruncatedText
          className="max-w-44 @max-xl/composer-status:hidden"
          render={<BidiText as="span" />}
        >
          {view.label}
        </TruncatedText>
      </MenuTrigger>
      <MenuPopup align="start" className="w-80" side="top" sideOffset={6}>
        <ChatRunTargetMenu
          activeOrganizationId={activeOrganizationId}
          enabled={open}
          key={open ? "open" : "closed"}
          onSelect={onSelect}
          selected={selected}
          startedInCloud={startedInCloud}
        />
      </MenuPopup>
    </Menu>
  );
};

/**
 * The model chip: Auto routing or an explicit model and effort in the cloud,
 * or the model of the coding agent on the member's computer, with a model it
 * no longer offers marked so.
 */
export const ChatModelSelector = ({
  disabled = false,
  models,
}: ChatModelSelectorProps) => {
  const anonymized = useChatAnonymized(models.threadRef);
  const selectedTarget = chatRunOnTarget(models.runTarget);
  const approval = selectedTarget?.kind === "local" && (
    <LocalFolderApproval
      activeOrganizationId={models.activeOrganizationId}
      target={selectedTarget}
    />
  );
  // A menu opened in one thread or send mode cannot carry into another.
  return (
    <>
      <ModelChip
        key={JSON.stringify([
          getChatThreadKey(models.threadRef),
          disabled || models.state.type === "loading",
          anonymized,
        ])}
        anonymized={anonymized}
        disabled={disabled}
        models={models}
      />
      {approval}
    </>
  );
};

const ModelChip = ({
  models,
  disabled,
  anonymized,
}: Required<ChatModelSelectorProps> & { anonymized: boolean }) => {
  const t = useTranslations();
  const format = useFormatter();
  const anchor = useRef<HTMLButtonElement>(null);
  const draft = useChatConsult(models.threadRef);
  const consult = anonymized ? null : draft;
  const [panel, setPanel] = useState<"models" | "consult" | null>(null);
  const open = panel === "models";
  const combining = panel === "consult";
  const [detailsRequested, setDetailsRequested] = useState(false);
  const selectedTarget = chatRunOnTarget(models.runTarget);
  const localTrigger = useLocalModelTrigger(
    models.activeOrganizationId,
    selectedTarget?.kind === "local" ? selectedTarget : null,
  );
  // stella's models are read only for a thread that runs on them.
  const cloudTrigger = useCloudModelTrigger(
    models,
    localTrigger === null &&
      (open || detailsRequested || models.selectedModel !== null),
  );
  const trigger =
    consult === null
      ? (localTrigger ?? cloudTrigger)
      : ({
          type: "ready",
          label: t(
            isAllLocalConsult(consult.workers)
              ? "chat.consult.activeLocalCount"
              : "chat.consult.activeCount",
            { count: format.number(consult.workers.length) },
          ),
          icon: <SplitIcon aria-hidden="true" className="size-3.5" />,
          chosen: true,
        } as const);
  if (trigger.type === "pending") {
    return <ChatComposerChipsPending />;
  }

  const modelChipDisabled = disabled || models.state.type === "loading";
  let modelChipTooltip: string = trigger.label;
  if (models.state.type === "loading") {
    modelChipTooltip = t("common.loading");
  } else if (disabled) {
    modelChipTooltip = t("chat.composer.waitForChat");
  }

  return (
    <>
      <Menu
        onOpenChange={(next) => {
          if (next && !modelChipDisabled) {
            const requested = consult === null ? "models" : "consult";
            setPanel(combining ? null : requested);
          } else {
            setPanel((current) => (current === "models" ? null : current));
          }
        }}
        open={open && !modelChipDisabled}
      >
        {/* A quiet caption in the status row, as the matter picker
            beside it; a model the member chose keeps the accent fill. */}
        <MenuTrigger
          appearance="caption"
          aria-label={trigger.label}
          className={cn(
            STATUS_CHIP_TRIGGER_CLASS,
            trigger.chosen &&
              "bg-accent text-accent-foreground hover:text-accent-foreground",
          )}
          data-composer-chip="model"
          ref={anchor}
          {...unavailableChip(modelChipDisabled)}
          onFocus={containedEventHandler(() => setDetailsRequested(true))}
          onMouseEnter={() => setDetailsRequested(true)}
          tooltip={modelChipTooltip}
        >
          {trigger.icon}
          {/* A fixed cap, narrower in a narrow status row (a side pane),
              rather than a chip that shrinks with the row: a menu trigger
              whose width follows the row re-renders its open menu's
              positioning as the row settles. */}
          <TruncatedText
            className="max-w-36 @max-xl/composer-status:max-w-20"
            render={<BidiText as="span" />}
          >
            {trigger.label}
          </TruncatedText>
        </MenuTrigger>
        <MenuPopup
          align="start"
          finalFocus={!combining}
          className="w-[min(32rem,calc(100vw-2rem))] max-w-(--available-width)"
          side="top"
          sideOffset={6}
        >
          <ChatModelOptionsMenu
            consultItem={
              <MenuItem
                disabled={anonymized}
                onClick={() => setPanel("consult")}
              >
                <SplitIcon aria-hidden="true" />
                <span className="flex flex-col">
                  {t("chat.consult.combineModels")}
                  {anonymized && (
                    <span className="text-muted-foreground text-2xs text-wrap">
                      {t("chat.consult.disabledAnonymized")}
                    </span>
                  )}
                </span>
              </MenuItem>
            }
            enabled={open}
            key={open ? "open" : "closed"}
            models={models}
            open={open}
          />
        </MenuPopup>
      </Menu>
      <ChatConsultPicker
        activeOrganizationId={models.activeOrganizationId}
        anchor={anchor}
        open={combining}
        onClose={() => setPanel(null)}
        threadRef={models.threadRef}
      />
    </>
  );
};

/**
 * The model a chat on the member's computer runs with, named as its coding
 * agent names it, with the reasoning effort when one is chosen, and marked
 * when the agent no longer offers it, which the API would refuse. `null` for
 * a chat in the cloud.
 */
const useLocalModelTrigger = (
  activeOrganizationId: string,
  target: ChatLocalRunTarget | null,
): TriggerView | null => {
  const t = useTranslations();
  const runnersView = queryView(
    useQuery({
      ...localRunnersOptions(activeOrganizationId),
      enabled: target !== null,
    }),
  );
  if (target === null) {
    return null;
  }
  // The agent names its model once the member's computers are read; the
  // stored id until then would be a label the chip takes back.
  if (runnersView.type === "pending") {
    return { type: "pending" };
  }
  const readiness =
    runnersView.type === "items" ? runnersView.items : undefined;
  const modelLabel = localRunModelLabel(readiness, target) ?? target.model;
  const model =
    target.reasoningEffort === null
      ? modelLabel
      : t("chat.modelSelector.selectionLabel", {
          model: modelLabel,
          effort: t(EFFORT_LABEL_KEY[target.reasoningEffort]),
        });
  const gone =
    readiness !== undefined &&
    localRunTargetState(readiness, target).type === "model_unavailable";
  return {
    type: "ready",
    label: gone
      ? t("chat.localRun.selectionStateLabel", {
          selection: model,
          state: t("chat.localRun.stateModelUnavailable"),
        })
      : model,
    icon: null,
    chosen: false,
  };
};

/** Auto, or the stella model and effort the thread uses. */
const useCloudModelTrigger = (
  {
    activeOrganizationId,
    selectedModel,
    selectedReasoningEffort,
  }: ComposerModelsMenuProps,
  enabled: boolean,
): TriggerView => {
  const t = useTranslations();
  const modelsQuery = useQuery({
    ...modelOptionsOptions(activeOrganizationId),
    enabled,
  });
  const modelsView = queryView(modelsQuery);
  const selectedOption =
    modelsView.type === "items"
      ? modelsView.items.options.find(
          (option) => option.value === selectedModel,
        )
      : undefined;
  const chosen = selectedModel !== null;
  if (selectedOption) {
    return {
      type: "ready",
      label: modelSelectionLabel({
        defaultEffortLabel: t(
          "chat.modelSelector.effortValues.providerDefault",
        ),
        displayName: selectedOption.displayName,
        formatSelectionLabel: ({ effort, model }) =>
          t("chat.modelSelector.selectionLabel", { effort, model }),
        providerDefaultEffort: selectedOption.defaultReasoningEffort,
        reasoningEffort: selectedReasoningEffort,
        translateEffort: (effort) => t(EFFORT_LABEL_KEY[effort]),
      }),
      icon: <ModelTriggerIcon provider={selectedOption.iconProvider} />,
      chosen,
    };
  }
  if (selectedModel === null) {
    return {
      type: "ready",
      label: t("chat.modelSelector.autoLabel"),
      icon: null,
      chosen,
    };
  }
  switch (modelsView.type) {
    // An explicit model is named once stella's models are read; until then
    // the chip holds its box rather than saying "Loading".
    case "pending":
      return { type: "pending" };
    case "error":
      return {
        type: "ready",
        label: t("common.somethingWentWrong"),
        icon: null,
        chosen,
      };
    case "empty":
    case "items":
      return { type: "ready", label: selectedModel, icon: null, chosen };
    default:
      modelsView satisfies never;
      return panic("Unhandled model selector query state");
  }
};

const ModelTriggerIcon = ({ provider }: { provider: ProviderValue }) => (
  <AIProviderIcon aria-hidden="true" className="size-3.5" provider={provider} />
);
