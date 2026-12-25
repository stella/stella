import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { PlusIcon, RotateCcwIcon } from "@stll/ui/icons";
import { Switch } from "@stll/ui/switch";
import { TruncatedText } from "@stll/ui/truncated-text";

import { FlowTriggerBadge } from "@/components/flows/flow-badges";
import { guideAnchor } from "@/features/guides/guide-anchor";
import { GUIDE_ANCHORS } from "@/features/guides/guide-anchors";
import { usePermissions } from "@/hooks/use-permissions";
import {
  buildFlowExample,
  FLOW_EXAMPLE_KEYS,
  type FlowExampleKey,
} from "@/routes/knowledge/-components/flow-examples";
import {
  FLOW_LIST_CLASS,
  FLOW_ROW_CLASS,
  FlowListToolbar,
  FlowRowBody,
} from "@/routes/knowledge/-components/flow-list.pending";
import type { FlowListItem } from "@/routes/knowledge/-components/flow-types";

type FlowListProps = {
  flows: FlowListItem[];
  togglingId: string | null;
  onNewFlow: () => void;
  onSelect: (flow: FlowListItem) => void;
  onStartExample: (example: FlowExampleKey) => void;
  onToggleEnabled: (flow: FlowListItem, enabled: boolean) => void;
  onRefresh: () => void;
};

export const FlowList = ({
  flows,
  togglingId,
  onNewFlow,
  onSelect,
  onStartExample,
  onToggleEnabled,
  onRefresh,
}: FlowListProps) => {
  const t = useTranslations();
  const canCreate = usePermissions({ flow: ["create"] });
  const canUpdate = usePermissions({ flow: ["update"] });

  return (
    <div className={FLOW_LIST_CLASS}>
      <FlowListToolbar>
        <Button
          aria-label={t("common.refresh")}
          onClick={onRefresh}
          size="icon-sm"
          title={t("common.refresh")}
          variant="ghost"
        >
          <RotateCcwIcon />
        </Button>
        {canCreate && (
          <Button
            aria-label={t("flows.createFlow")}
            onClick={onNewFlow}
            size="sm"
            title={t("flows.createFlow")}
            {...guideAnchor(GUIDE_ANCHORS.workflowsCreate)}
          >
            <PlusIcon />
            <span className="hidden sm:inline">{t("flows.createFlow")}</span>
          </Button>
        )}
      </FlowListToolbar>

      <div className="flex-1 overflow-y-auto">
        {flows.length === 0 && (
          <FlowEmptyState
            canCreate={canCreate}
            onNewFlow={onNewFlow}
            onStartExample={onStartExample}
          />
        )}

        <ul className="divide-y">
          {flows.map((flow) => (
            <FlowRow
              canToggle={canUpdate}
              flow={flow}
              key={flow.id}
              onSelect={() => onSelect(flow)}
              onToggleEnabled={(enabled) => onToggleEnabled(flow, enabled)}
              toggling={togglingId === flow.id}
            />
          ))}
        </ul>
      </div>
    </div>
  );
};

const FlowEmptyState = ({
  canCreate,
  onNewFlow,
  onStartExample,
}: {
  canCreate: boolean;
  onNewFlow: () => void;
  onStartExample: (example: FlowExampleKey) => void;
}) => {
  const t = useTranslations();

  return (
    <div className="mx-auto max-w-2xl px-4 py-10">
      <div className="text-center">
        <Heading level={2} variant="section">
          {t("flows.emptyState.title")}
        </Heading>
        <p className="text-muted-foreground mt-2 text-sm text-balance">
          {t("flows.emptyState.description")}
        </p>
      </div>

      {canCreate && (
        <>
          <div className="mt-8">
            <Heading level={3} tone="muted" variant="label">
              {t("flows.emptyState.examplesTitle")}
            </Heading>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              {FLOW_EXAMPLE_KEYS.map((key) => (
                <FlowExampleCard
                  key={key}
                  exampleKey={key}
                  onSelect={() => onStartExample(key)}
                />
              ))}
            </div>
          </div>

          <div className="mt-6 flex justify-center">
            <Button onClick={onNewFlow} type="button" variant="outline">
              {t("flows.emptyState.blankAction")}
            </Button>
          </div>
        </>
      )}
    </div>
  );
};

const FlowExampleCard = ({
  exampleKey,
  onSelect,
}: {
  exampleKey: FlowExampleKey;
  onSelect: () => void;
}) => {
  // Scoped to `flows.examples` to match the relative keys the example builders
  // request (e.g. `ndaIntake.name`); the root translator would look those up as
  // top-level keys and miss, rendering raw key output on the empty-state cards.
  const tExamples = useTranslations("flows.examples");
  const example = buildFlowExample(exampleKey, tExamples);

  return (
    <Button onClick={onSelect} variant="plain">
      <span className="border-border hover:border-foreground/30 hover:bg-muted/40 flex h-full flex-col items-start gap-1 rounded-lg border p-4 text-start">
        <span className="text-foreground text-sm font-medium">
          {example.name}
        </span>
        <span className="text-muted-foreground text-sm">
          {example.description}
        </span>
      </span>
    </Button>
  );
};

const FlowRow = ({
  flow,
  canToggle,
  toggling,
  onSelect,
  onToggleEnabled,
}: {
  flow: FlowListItem;
  canToggle: boolean;
  toggling: boolean;
  onSelect: () => void;
  onToggleEnabled: (enabled: boolean) => void;
}) => {
  const t = useTranslations();

  return (
    <li className={FLOW_ROW_CLASS}>
      <Button className="min-w-0 flex-1" onClick={onSelect} variant="plain">
        <FlowRowBody
          meta={
            <>
              <FlowTriggerBadge triggerType={flow.triggerType} />
              <span>{t("common.stepCount", { count: flow.stepCount })}</span>
            </>
          }
          title={
            <TruncatedText
              className="text-sm font-medium"
              dir="auto"
              render={<span />}
            >
              {flow.name}
            </TruncatedText>
          }
        />
        <span className="sr-only">{t("common.edit")}</span>
      </Button>
      <Switch
        aria-label={
          flow.enabled ? t("flows.disableFlow") : t("flows.enableFlow")
        }
        checked={flow.enabled}
        disabled={!canToggle || toggling}
        disabledReason={
          canToggle ? t("common.saving") : t("errors.apiCodes.forbidden")
        }
        onCheckedChange={onToggleEnabled}
      />
    </li>
  );
};
