import { useTranslations } from "use-intl";

import {
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CalendarIcon,
  MinusIcon,
} from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { DueDateDisplay } from "@/components/workspaces/tasks/due-date-display";
import {
  isListItemType,
  ITEM_TYPE_TRANSLATION_KEYS,
  type TaskPriority,
} from "@/components/workspaces/tasks/task-detail-constants";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import type { WorkspaceEntity } from "@/lib/types";

const PRIORITY_CONFIG: Record<
  Exclude<TaskPriority, "none">,
  { icon: typeof ArrowUpIcon; className: string }
> = {
  urgent: {
    icon: AlertCircleIcon,
    className: "text-destructive",
  },
  high: { icon: ArrowUpIcon, className: "text-warning" },
  medium: { icon: MinusIcon, className: "text-warning" },
  low: {
    icon: ArrowDownIcon,
    className: "text-foreground-muted dark:text-foreground",
  },
};

type TaskBadgesProps = {
  entity: Pick<
    WorkspaceEntity,
    "kind" | "priority" | "dueDate" | "status" | "listItemType"
  >;
  className?: string;
};

export const TaskBadges = ({ entity, className }: TaskBadgesProps) => {
  const t = useTranslations();
  const legalListsEnabled = useCallerFeatureEnabled(CALLER_FEATURE.legalLists);

  if (entity.kind !== "task") {
    return null;
  }

  const priorityCfg =
    entity.priority && entity.priority !== "none"
      ? PRIORITY_CONFIG[entity.priority]
      : null;
  const listItemType = isListItemType(entity.listItemType)
    ? entity.listItemType
    : "task";
  const showItemType = legalListsEnabled && listItemType !== "task";

  if (!priorityCfg && !entity.dueDate && !showItemType) {
    return null;
  }

  return (
    <div
      className={cn(
        "text-muted-foreground flex items-center gap-1.5 text-xs",
        className,
      )}
    >
      {showItemType && (
        <span className="bg-muted rounded-sm px-1.5 py-0.5">
          {t(ITEM_TYPE_TRANSLATION_KEYS[listItemType])}
        </span>
      )}
      {priorityCfg && (
        <priorityCfg.icon className={cn("size-3", priorityCfg.className)} />
      )}
      {entity.dueDate && (
        <span className="flex items-center gap-0.5">
          <CalendarIcon aria-hidden="true" className="size-3 shrink-0" />
          <DueDateDisplay date={entity.dueDate} taskStatus={entity.status} />
        </span>
      )}
    </div>
  );
};
