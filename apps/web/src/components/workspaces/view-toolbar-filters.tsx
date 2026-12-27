import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import {
  ENTITY_PRIORITIES as PRIORITY_VALUES,
  TASK_STATUSES as STATUS_VALUES,
  VIEW_FILTERS_MAX,
} from "@stll/api-contract";
import type { ConditionNode, GroupNode } from "@stll/conditions";
import { Button } from "@stll/ui/button";
import {
  Command,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@stll/ui/command";
import {
  CircleDotIcon,
  FlagIcon,
  MoreHorizontalIcon,
  ShapesIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { NumberInput } from "@stll/ui/number-input";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";
import {
  ViewFilterButton,
  ViewFilterChip,
  ViewToolbarChipButton,
} from "@stll/ui/view-toolbar";
import { ViewToolbarChip } from "@stll/ui/view-toolbar-shell";
import { PropertyIcon } from "@stll/workspace-ui/property-icon";

import type {
  ConditionOperator,
  FieldOption,
} from "@/components/conditions/condition-builder-logic";
import {
  buildLeaf,
  fieldForNode,
  isMultiValue,
  leafFromField,
  leafOperator,
  leafValueList,
  leafValueString,
  operatorLabelKey,
  operatorsFor,
  valueEditorFor,
} from "@/components/conditions/condition-builder-logic";
import { DatePickerPopover } from "@/components/date-picker-popover";
import type { FacetContext } from "@/components/workspaces/conditions/condition-select-values";
import {
  MultiSelectValue,
  SingleSelectValue,
} from "@/components/workspaces/conditions/condition-select-values";
import { SelectColorIcon } from "@/components/workspaces/properties/shared";
import { WORK_TYPES } from "@/components/workspaces/tasks/task-detail-constants";
import {
  filterFieldsByLabel,
  pickableFilterFields,
} from "@/components/workspaces/view-toolbar-filters.logic";
import {
  ADVANCED_FILTER_ICON_CLASS,
  FILTER_CHIP_FIELD_CLASS,
  FILTER_CHIP_SUMMARY_CLASS,
} from "@/components/workspaces/view-toolbar-filters.pending";
import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";
import type { EntityKind, WorkspaceProperty } from "@/lib/types";

import { AdvancedFilterEditor } from "./advanced-filter-editor";

/** A filter value's text as the number its field shows; empty or unreadable
 *  text shows an empty field. */
const leafNumberValue = (value: string): number | null =>
  parseDecimalToken(value.trim()).unwrapOr(null);

type FilterChipsProps = {
  filters: ConditionNode[];
  properties: WorkspaceProperty[];
  facetContext?: FacetContext | undefined;
  isImplicitFilter?: (filter: ConditionNode) => boolean;
  /** Whether the view shows tasks, which the built-in fields describe. */
  showsTasks?: boolean;
  onUpdate: (filters: ConditionNode[]) => void;
};

/** The filters in use, then the button that adds one. */
export const FilterChips = (props: FilterChipsProps) => {
  const t = useTranslations();
  const { addFilter, chips } = useFilterControls({
    ...props,
    addButton: (disabled) => (
      <ViewFilterButton
        disabled={disabled}
        label={t("workspaces.views.filter")}
      />
    ),
    removable: false,
  });
  return (
    <>
      {chips}
      {addFilter}
    </>
  );
};

type FilterControlsOptions = FilterChipsProps & {
  /** The button that opens the list of fields. */
  addButton: (disabled: boolean) => React.ReactElement;
  /** Whether a chip carries its own button to remove the filter. */
  removable: boolean;
};

/**
 * The two parts a host places itself: the button that adds a filter, and a
 * chip for each filter in use.
 */
export const useFilterControls = ({
  addButton,
  removable,
  filters,
  properties,
  facetContext,
  isImplicitFilter,
  showsTasks = true,
  onUpdate,
}: FilterControlsOptions) => {
  const t = useTranslations();
  const allFields = useFilterFields(properties);
  const taskLabel = (label: string) =>
    `${label} (${t("workspaces.overview.activity.filters.tasks")})`;
  // A chip already in the view keeps its field, offered or not.
  const fields = pickableFilterFields({
    fields: allFields,
    showsTasks: true,
    taskLabel,
  });
  const offeredFields = pickableFilterFields({
    fields: allFields,
    showsTasks,
    taskLabel,
  });
  // Which filter chip's editor popover is open (simple or advanced; only one
  // can be open at a time). Set on creation, since a new chip carries no value
  // yet and is a dead end unopened.
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  const replaceAt = (index: number, node: ConditionNode) => {
    onUpdate(filters.map((existing, i) => (i === index ? node : existing)));
  };
  const removeAt = (index: number) => {
    setOpenIndex((current) => {
      if (current === null || current < index) {
        return current;
      }
      if (current === index) {
        return null;
      }
      return current - 1;
    });
    onUpdate(filters.filter((_, i) => i !== index));
  };
  const append = (node: ConditionNode) => {
    onUpdate([...filters, node]);
  };

  // The implicit kind can still be edited from the add-filter picker.
  const implicitIndex = isImplicitFilter
    ? filters.findIndex(isImplicitFilter)
    : -1;
  const hasExplicitKindFilter = filters.some(
    (node, index) =>
      index !== implicitIndex &&
      node.type === "predicate" &&
      node.operand.type === "kind",
  );
  const pickerFields = hasExplicitKindFilter
    ? offeredFields.filter((field) => field.operand.type !== "kind")
    : offeredFields;
  // The backend caps a layout's top-level filters; disable the add trigger at
  // the cap so a view cannot be edited into a layout the server rejects.
  const atFilterCap = filters.length >= VIEW_FILTERS_MAX;

  // The seeded group lands at the current end, so open the chip at that index.
  const addAdvanced = () => {
    setOpenIndex(filters.length);
    append(
      seededAdvancedGroup(
        implicitIndex === -1
          ? pickerFields
          : pickerFields.filter(({ operand }) => operand.type !== "kind"),
      ),
    );
  };

  const addField = (field: FieldOption) => {
    if (implicitIndex !== -1 && field.operand.type === "kind") {
      setOpenIndex(implicitIndex);
      return;
    }
    setOpenIndex(filters.length);
    append(leafFromField(field));
  };

  const addFilter = (
    <AddFilterPicker
      fields={
        atFilterCap
          ? pickerFields.filter(({ operand }) => operand.type === "kind")
          : pickerFields
      }
      onAddAdvanced={atFilterCap ? undefined : addAdvanced}
      onAddField={addField}
      trigger={addButton(atFilterCap && implicitIndex === -1)}
    />
  );

  const chips = (
    <>
      {filters.map((node, index) => {
        if (index === implicitIndex && openIndex !== index) {
          return null;
        }
        if (node.type === "group") {
          return (
            <AdvancedFilterChip
              facetContext={facetContext}
              fields={fields}
              // oxlint-disable-next-line react/no-array-index-key -- ConditionNode has no stable id (nodes are plain value objects recreated on every edit); popover-open state is lifted to the parent's `openIndex` (see removeAt) instead of living on this row, so index-keyed reuse never mismatches rendered content.
              key={index}
              node={node}
              onChange={(next) => replaceAt(index, next)}
              onOpenChange={(nextOpen) => setOpenIndex(nextOpen ? index : null)}
              onRemove={() => removeAt(index)}
              open={openIndex === index}
              removable={removable}
            />
          );
        }
        return (
          <FilterChip
            facetContext={facetContext}
            fields={fields}
            // oxlint-disable-next-line react/no-array-index-key -- ConditionNode has no stable id (nodes are plain value objects recreated on every edit); popover-open state is lifted to the parent's `openIndex` (see removeAt) instead of living on this row, so index-keyed reuse never mismatches rendered content.
            key={index}
            node={node}
            onChange={(next) => replaceAt(index, next)}
            onOpenChange={(nextOpen) => setOpenIndex(nextOpen ? index : null)}
            onRemove={() => removeAt(index)}
            open={openIndex === index}
            removable={removable}
          />
        );
      })}
    </>
  );

  return { addFilter, chips };
};

// ── Simple chip ───────────────────────────────────────────

type FilterChipProps = {
  node: ConditionNode;
  fields: FieldOption[];
  facetContext?: FacetContext | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (next: ConditionNode) => void;
  onRemove: () => void;
  removable: boolean;
};

const FilterChip = ({
  node,
  fields,
  facetContext,
  open,
  onOpenChange,
  onChange,
  onRemove,
  removable,
}: FilterChipProps) => {
  const t = useTranslations();
  const field = fieldForNode(node, fields);
  const operator = leafOperator(node);

  if (!field || !operator) {
    return null;
  }

  const valueColor = chipValueColor(field, node, operator);

  return (
    <Popover onOpenChange={onOpenChange} open={open}>
      <FilterChipTrigger onRemove={onRemove} removable={removable}>
        <FieldTypeIcon field={field} />
        <span className={FILTER_CHIP_FIELD_CLASS}>{field.label}</span>
        {valueColor !== undefined && (
          <SelectColorIcon className="size-3.5" color={valueColor} />
        )}
        <span className={FILTER_CHIP_SUMMARY_CLASS}>
          {chipSummary({
            field,
            node,
            operator,
            operatorLabel: t(operatorLabelKey(field.valueType, operator)),
          })}
        </span>
      </FilterChipTrigger>
      <PopoverPopup align="start" className="w-72" padding="none">
        <FilterEditBody
          facetContext={facetContext}
          field={field}
          node={node}
          onChange={onChange}
          onRemove={() => {
            onRemove();
            onOpenChange(false);
          }}
          operator={operator}
        />
      </PopoverPopup>
    </Popover>
  );
};

/** A chip that opens its filter and, where the host asks for it, removes it. */
const FilterChipTrigger = ({
  children,
  onRemove,
  removable,
}: {
  children: React.ReactNode;
  onRemove: () => void;
  removable: boolean;
}) => {
  const t = useTranslations();
  const labelId = useId();
  const removeId = useId();
  return removable ? (
    <ViewToolbarChip>
      <PopoverTrigger id={labelId} render={<ViewToolbarChipButton />}>
        {children}
      </PopoverTrigger>
      <Button
        id={removeId}
        aria-labelledby={`${removeId} ${labelId}`}
        aria-label={t("common.remove")}
        onClick={onRemove}
        size="icon-xs"
        variant="ghost"
      >
        <XIcon />
      </Button>
    </ViewToolbarChip>
  ) : (
    <PopoverTrigger render={<ViewFilterChip />}>{children}</PopoverTrigger>
  );
};

type FilterEditBodyProps = {
  field: FieldOption;
  node: ConditionNode;
  operator: ConditionOperator;
  facetContext?: FacetContext | undefined;
  onChange: (next: ConditionNode) => void;
  onRemove: () => void;
};

const FilterEditBody = ({
  field,
  node,
  operator,
  facetContext,
  onChange,
  onRemove,
}: FilterEditBodyProps) => {
  const t = useTranslations();
  const operators = operatorsFor(field.valueType);
  const editorKind = valueEditorFor(field.valueType, operator);

  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-1.5 border-b px-2.5 py-2">
        <FieldTypeIcon field={field} />
        <TruncatedText className="flex-1 text-sm font-medium">
          {field.label}
        </TruncatedText>
        <Menu>
          <MenuTrigger
            aria-label={t("common.actions")}
            render={<Button size="icon-xs" variant="ghost" />}
          >
            <MoreHorizontalIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => onChange(leafFromField(field))}>
              {t("common.duplicate")}
            </MenuItem>
            <MenuSeparator />
            <MenuItem onClick={onRemove} variant="destructive">
              {t("common.delete")}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>

      <div className="flex flex-col gap-2 p-2.5">
        <Select
          onValueChange={(next) => {
            if (next === null) {
              return;
            }
            onChange(
              buildLeaf({
                operand: field.operand,
                operator: next,
                value: isMultiValue(next)
                  ? leafValueList(node)
                  : leafValueString(node),
              }),
            );
          }}
          value={operator}
        >
          <SelectTrigger
            aria-label={t("templates.conditionOperator")}
            className="h-7 min-h-0 w-full"
            size="sm"
          >
            <SelectValue>
              {() => t(operatorLabelKey(field.valueType, operator))}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {operators.map((op) => (
              <SelectItem key={op} value={op}>
                {t(operatorLabelKey(field.valueType, op))}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>

        <ValueEditor
          editorKind={editorKind}
          facetContext={facetContext}
          field={field}
          node={node}
          onChange={onChange}
          operator={operator}
        />
      </div>
    </div>
  );
};

type ValueEditorProps = {
  editorKind: ReturnType<typeof valueEditorFor>;
  field: FieldOption;
  node: ConditionNode;
  operator: ConditionOperator;
  facetContext?: FacetContext | undefined;
  onChange: (next: ConditionNode) => void;
};

const ValueEditor = ({
  editorKind,
  field,
  node,
  operator,
  facetContext,
  onChange,
}: ValueEditorProps) => {
  const t = useTranslations();

  if (editorKind === "none") {
    return null;
  }

  const emit = (value: string | string[]) => {
    onChange(buildLeaf({ operand: field.operand, operator, value }));
  };

  if (editorKind === "select") {
    if (isMultiValue(operator)) {
      return (
        <MultiSelectValue
          className="w-full"
          facetContext={facetContext}
          field={field}
          onChange={emit}
          value={leafValueList(node)}
        />
      );
    }
    return (
      <SingleSelectValue
        className="w-full"
        facetContext={facetContext}
        field={field}
        onChange={emit}
        value={leafValueString(node)}
      />
    );
  }

  if (editorKind === "int") {
    return (
      <NumberInput
        className="w-full"
        // A year or a registry number reads without grouping, and the
        // filter compares the digits as typed.
        format={{ maximumFractionDigits: 20, useGrouping: false }}
        inputProps={{ "aria-label": field.label, autoFocus: true }}
        onValueChange={(next) => emit(next === null ? "" : String(next))}
        size="sm"
        value={leafNumberValue(leafValueString(node))}
      />
    );
  }

  if (editorKind === "date") {
    return (
      <div className="border-input bg-background rounded-md border px-1">
        <DatePickerPopover
          day="personal"
          onChange={(next) => emit(next ?? "")}
          value={leafValueString(node) || null}
        />
      </div>
    );
  }

  return (
    <Input
      aria-label={field.label}
      autoFocus
      className="h-7! w-full text-xs"
      onChange={(e) => emit(e.currentTarget.value)}
      placeholder={t("workspaces.properties.enterAValue")}
      size="sm"
      value={leafValueString(node)}
    />
  );
};

// ── Advanced (AND/OR group) chip ──────────────────────────

type AdvancedFilterChipProps = {
  node: GroupNode;
  fields: FieldOption[];
  facetContext?: FacetContext | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (next: GroupNode) => void;
  onRemove: () => void;
  removable: boolean;
};

const AdvancedFilterChip = ({
  node,
  fields,
  facetContext,
  open,
  onOpenChange,
  onChange,
  onRemove,
  removable,
}: AdvancedFilterChipProps) => {
  const t = useTranslations();

  return (
    <Popover onOpenChange={onOpenChange} open={open}>
      <FilterChipTrigger onRemove={onRemove} removable={removable}>
        <SlidersHorizontalIcon className={ADVANCED_FILTER_ICON_CLASS} />
        <span className={FILTER_CHIP_FIELD_CLASS}>{t("common.advanced")}</span>
        <span className={FILTER_CHIP_SUMMARY_CLASS}>
          {t("workspaces.views.advancedFilterCount", {
            count: node.children.length,
          })}
        </span>
      </FilterChipTrigger>
      <PopoverPopup
        align="start"
        className="w-[44rem] max-w-[92vw]"
        padding="none"
      >
        <AdvancedFilterEditor
          facetContext={facetContext}
          fields={fields}
          node={node}
          onChange={onChange}
          onRemove={onRemove}
        />
      </PopoverPopup>
    </Popover>
  );
};

// ── Add picker ────────────────────────────────────────────

type AddFilterPickerProps = {
  fields: FieldOption[];
  trigger: React.ReactElement;
  onAddField: (field: FieldOption) => void;
  onAddAdvanced?: (() => void) | undefined;
};

const AddFilterPicker = ({
  fields,
  trigger,
  onAddField,
  onAddAdvanced,
}: AddFilterPickerProps) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const visible = filterFieldsByLabel(fields, query);

  const close = () => {
    setOpen(false);
    setQuery("");
  };

  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger render={trigger} />
      <PopoverPopup align="start" className="w-64" padding="none">
        <Command mode="none" onValueChange={setQuery} value={query}>
          <div className="border-b px-2.5 py-2">
            <CommandInput
              autoFocus
              placeholder={t("workspaces.views.filterByPlaceholder")}
              size="sm"
            />
          </div>
          <CommandList className="p-1">
            {visible.length === 0 && (
              <p className="text-muted-foreground px-2 py-1.5 text-sm">
                {t("common.noResults")}
              </p>
            )}
            {visible.map((field) => (
              <CommandItem
                key={fieldKey(field)}
                onClick={() => {
                  onAddField(field);
                  close();
                }}
                value={field.label}
              >
                <FieldTypeIcon field={field} />
                {field.label}
              </CommandItem>
            ))}
            {onAddAdvanced && (
              <>
                <CommandSeparator className="my-1" />
                <CommandItem
                  onClick={() => {
                    onAddAdvanced();
                    close();
                  }}
                  value="__advanced__"
                >
                  <SlidersHorizontalIcon className="text-muted-foreground" />
                  {t("workspaces.views.addAdvancedFilter")}
                </CommandItem>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverPopup>
    </Popover>
  );
};

const FieldTypeIcon = ({ field }: { field: FieldOption }) => {
  if (field.valueType === "kind") {
    return <ShapesIcon className="text-muted-foreground" />;
  }
  if (field.valueType === "status") {
    return <CircleDotIcon className="text-muted-foreground" />;
  }
  if (field.valueType === "priority") {
    return <FlagIcon className="text-muted-foreground" />;
  }
  return <PropertyIcon className="text-muted-foreground" type={field.type} />;
};

// ── Chip summary ──────────────────────────────────────────

type ChipSummaryArgs = {
  field: FieldOption;
  node: ConditionNode;
  operator: ConditionOperator;
  operatorLabel: string;
};

const optionLabel = (field: FieldOption, value: string): string =>
  field.options?.find((option) => option.value === value)?.label ?? value;

/**
 * The option colour for a single-value select chip, so the chip shows the
 * same swatch the column cell and group header do. Multi-value and
 * non-select operators have no single swatch to show.
 */
const chipValueColor = (
  field: FieldOption,
  node: ConditionNode,
  operator: ConditionOperator,
): string | undefined => {
  if (
    isMultiValue(operator) ||
    valueEditorFor(field.valueType, operator) !== "select"
  ) {
    return undefined;
  }
  const value = leafValueString(node);
  return field.options?.find((option) => option.value === value)?.color;
};

const chipSummary = ({
  field,
  node,
  operator,
  operatorLabel,
}: ChipSummaryArgs): string => {
  const editorKind = valueEditorFor(field.valueType, operator);

  if (editorKind === "none") {
    return operatorLabel;
  }

  if (isMultiValue(operator)) {
    const values = leafValueList(node).map((value) =>
      optionLabel(field, value),
    );
    if (values.length === 0) {
      return operatorLabel;
    }
    return `${operatorLabel} ${values.join(", ")}`;
  }

  const raw = leafValueString(node);
  if (!raw) {
    return operatorLabel;
  }
  const display = editorKind === "select" ? optionLabel(field, raw) : raw;
  return `${operatorLabel} ${display}`;
};

// ── Field catalogue ───────────────────────────────────────

// An advanced group seeds with one real condition row: an empty group is
// pruned on save (`pruneStaleNode`), so it would never persist or render a
// chip. Seeding the first available field mirrors Notion's "add a group, get a
// first row" and gives the user something to edit immediately.
const seededAdvancedGroup = (fields: FieldOption[]): GroupNode => {
  const first = fields.at(0);
  return {
    type: "group",
    combinator: "and",
    children: first ? [leafFromField(first)] : [],
  };
};

const fieldKey = (field: FieldOption): string => {
  if (field.operand.type === "property") {
    return `property:${field.operand.propertyId}`;
  }
  if (field.operand.type === "builtin") {
    return `builtin:${field.operand.field}`;
  }
  return field.operand.type;
};

const KIND_LABEL_KEYS = {
  document: "common.document",
  task: "workspaces.overview.activity.filters.tasks",
  folder: null,
  message: null,
  link: null,
} as const satisfies Record<EntityKind, TranslationKey | null>;

const STATUS_VALUE_LABEL_KEYS = {
  open: "tasks.statusValues.open",
  in_progress: "tasks.statusValues.in_progress",
  in_review: "tasks.statusValues.in_review",
  done: "tasks.statusValues.done",
  cancelled: "tasks.statusValues.cancelled",
} as const satisfies Record<(typeof STATUS_VALUES)[number], TranslationKey>;

const PRIORITY_VALUE_LABEL_KEYS = {
  none: "tasks.priorityValues.none",
  urgent: "tasks.priorityValues.urgent",
  high: "tasks.priorityValues.high",
  medium: "tasks.priorityValues.medium",
  low: "tasks.priorityValues.low",
} as const satisfies Record<(typeof PRIORITY_VALUES)[number], TranslationKey>;

/** Builds the operands a view filter may target: kind, builtins, properties. */
const useFilterFields = (properties: WorkspaceProperty[]): FieldOption[] => {
  const t = useTranslations();

  const fields: FieldOption[] = [
    {
      operand: { type: "kind" },
      label: t("common.kind"),
      valueType: "kind",
      type: "text",
      options: keysOf(KIND_LABEL_KEYS).flatMap((value) => {
        const key = KIND_LABEL_KEYS[value];
        return key === null ? [] : [{ value, label: t(key) }];
      }),
    },
    {
      operand: { type: "builtin", field: "agendaKind" },
      label: t("common.type"),
      valueType: "single-select",
      type: "single-select",
      options: WORK_TYPES.map((value) => ({
        value,
        label: t(`tasks.workTypeValues.${value}`),
      })),
    },
    {
      operand: { type: "builtin", field: "status" },
      label: t("common.status"),
      valueType: "status",
      type: "single-select",
      options: STATUS_VALUES.map((value) => ({
        value,
        label: t(STATUS_VALUE_LABEL_KEYS[value]),
      })),
    },
    {
      operand: { type: "builtin", field: "priority" },
      label: t("tasks.priority"),
      valueType: "priority",
      type: "single-select",
      options: PRIORITY_VALUES.map((value) => ({
        value,
        label: t(PRIORITY_VALUE_LABEL_KEYS[value]),
      })),
    },
  ];

  for (const property of properties) {
    const content = property.content;
    if (content.type === "file" || content.type === "record") {
      continue;
    }
    if (content.type === "single-select" || content.type === "multi-select") {
      fields.push({
        operand: { type: "property", propertyId: property.id },
        label: property.name,
        valueType: content.type,
        type: content.type,
        options: content.options.map((option) => ({
          value: option.value,
          label: option.value,
          color: option.color,
        })),
      });
      continue;
    }
    fields.push({
      operand: { type: "property", propertyId: property.id },
      label: property.name,
      valueType: content.type,
      type: content.type,
    });
  }

  return fields;
};
