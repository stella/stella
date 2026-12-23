import { useId, useState } from "react";
import type { RefObject } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";
import { useShallow } from "zustand/react/shallow";

import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Form } from "@stll/ui/form";
import { FolderPlusIcon, ListTreeIcon, UngroupIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  getMatterSwatch,
  MATTER_SWATCHES,
  resolveMatterColor,
} from "@stll/ui/matter-colors";
import { MatterIcon } from "@stll/ui/matter-icon";
import {
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "@stll/ui/menu";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useInspectorGroupTransfer } from "@/components/inspector/inspector-group-transfer";
import { getInspectorTabGroupId } from "@/components/inspector/inspector-groups.logic";
import { isUncheckedMatterTab } from "@/components/inspector/inspector-tabs-slice";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { InspectorTab } from "@/components/inspector/inspector-tabs-store";
import { groupNameInput } from "@/components/inspector/inspector-text-input.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  workspacesNavigationOptions,
  workspacesRouteOptions,
} from "@/lib/workspaces/queries";

export type InspectorGroupPresentation = {
  id: string;
  name: string;
  color: string;
} & ({ type: "matter"; workspaceId: string } | { type: "custom" });

/** Open tabs by group, in the order the rail and the phone switcher show them. */
export type InspectorGroups = ReturnType<typeof useInspectorGroups>;

const withTabLabel = (tab: InspectorTab, label: string): InspectorTab =>
  tab.type === "pdf" ? { ...tab, label, fileName: label } : { ...tab, label };

export const useInspectorGroups = () => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const dataQuery = useQuery(
    workspacesNavigationOptions({
      organizationId: activeOrganizationId,
      userId,
    }),
  );
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "useInspectorGroups:query");
  const data = dataView.type === "items" ? dataView.items : undefined;
  const state = useInspectorTabsStore(
    useShallow((s) => ({
      tabs: s.tabs,
      groups: s.groups,
      groupAssignments: s.groupAssignments,
      uncheckedMatterIds: s.uncheckedMatterIds,
    })),
  );
  const loadingLabel = t("common.loading");
  const byId = new Map<string, InspectorGroupPresentation>();
  if (data !== undefined) {
    for (const matter of data.workspaces) {
      const group = {
        id: `matter:${matter.id}`,
        type: "matter",
        workspaceId: matter.id,
        name: matter.name,
        color: matter.color ?? getMatterSwatch(matter.id),
      } as const;
      byId.set(group.id, group);
    }
  }
  for (const group of state.groups) {
    if (group.type !== "custom") {
      continue;
    }
    const presentation = {
      id: group.id,
      type: group.type,
      name: group.name,
      color: group.color,
    };
    byId.set(group.id, presentation);
  }
  const groupedTabs = new Map<string, typeof state.tabs>();
  const ungroupedTabs: typeof state.tabs = [];
  for (const savedTab of state.tabs) {
    const tab = isUncheckedMatterTab(state, savedTab)
      ? withTabLabel(savedTab, loadingLabel)
      : savedTab;
    const groupId = getInspectorTabGroupId(state, tab);
    if (groupId === null) {
      ungroupedTabs.push(tab);
      continue;
    }
    const members = groupedTabs.get(groupId);
    if (members) {
      members.push(tab);
    } else {
      groupedTabs.set(groupId, [tab]);
    }
    if (groupId.startsWith("matter:") && !byId.has(groupId)) {
      const workspaceId = groupId.slice("matter:".length);
      byId.set(groupId, {
        id: groupId,
        type: "matter",
        workspaceId,
        name: t("common.matter"),
        color: getMatterSwatch(workspaceId),
      });
    }
  }
  const visibleGroups: {
    group: InspectorGroupPresentation;
    tabs: typeof state.tabs;
  }[] = [];
  for (const [id, tabs] of groupedTabs) {
    const group = byId.get(id);
    if (group === undefined) {
      panic("Inspector tab references a missing group");
    }
    visibleGroups.push({ group, tabs });
  }
  for (const group of byId.values()) {
    if (group.type === "custom" && !groupedTabs.has(group.id)) {
      visibleGroups.push({ group, tabs: [] });
    }
  }
  return { visibleGroups, ungroupedTabs };
};

export const InspectorGroupIcon = ({
  group,
}: {
  group: InspectorGroupPresentation;
}) =>
  group.type === "matter" ? (
    <MatterIcon
      className="size-4 shrink-0"
      matter={{ id: group.workspaceId, color: group.color, name: group.name }}
    />
  ) : (
    <span style={{ color: resolveMatterColor(group.id, group.color) }}>
      <EntityKindIcon className="size-4 shrink-0" kind="folder" />
    </span>
  );

type GroupEditorTarget =
  | { type: "create"; tabId?: string }
  | { type: "edit"; id: string; name: string; color: string };

export const InspectorGroupEditor = ({
  target,
  onClose,
  returnFocus,
}: {
  target: GroupEditorTarget;
  onClose: () => void;
  returnFocus?: RefObject<HTMLElement | null> | undefined;
}) => {
  const t = useTranslations();
  const inputId = useId();
  const format = useFormatter();
  const [name, setName] = useState(target.type === "edit" ? target.name : "");
  const [color, setColor] = useState(
    target.type === "edit" ? target.color : MATTER_SWATCHES[0],
  );
  // Drag-created groups can inherit a longer tab label. Keep color-only edits possible.
  const trimmedName =
    target.type === "edit" && name === target.name
      ? name.trim()
      : groupNameInput.read(name);
  const save = () => {
    if (!trimmedName) {
      return;
    }
    const state = useInspectorTabsStore.getState();
    if (target.type === "edit") {
      state.updateGroup({ id: target.id, name: trimmedName, color });
    } else {
      const id = state.createGroup({ name: trimmedName, color });
      if (target.tabId) {
        state.setTabGroup(target.tabId, id);
      }
    }
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogPopup finalFocus={returnFocus}>
        {/* `contents`: the form adds no box of its own, so the dialog's
          header, panel and footer keep the popup's own layout. */}
        <Form
          layout="sections"
          dirty={
            name !== (target.type === "edit" ? target.name : "") ||
            color !==
              (target.type === "edit" ? target.color : MATTER_SWATCHES[0])
          }
          onDiscard={() => {
            setName(target.type === "edit" ? target.name : "");
            setColor(
              target.type === "edit" ? target.color : MATTER_SWATCHES[0],
            );
          }}
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {target.type === "edit"
                ? t("inspector.groups.rename")
                : t("inspector.groups.newGroup")}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor={inputId}>{t("inspector.groups.name")}</Label>
              <Input
                autoFocus
                id={inputId}
                maxLength={groupNameInput.maxLength}
                onChange={(event) => setName(event.target.value)}
                required
                value={name}
              />
            </div>
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">
                {t("inspector.groups.color")}
              </legend>
              <div className="flex flex-wrap gap-1">
                {MATTER_SWATCHES.map((swatch, index) => (
                  <Button
                    aria-label={t("inspector.groups.colorOption", {
                      number: format.number(index + 1),
                    })}
                    aria-pressed={color === swatch}
                    key={swatch}
                    className="min-h-11 min-w-11"
                    onClick={() => setColor(swatch)}
                    size="icon"
                    type="button"
                    variant={color === swatch ? "secondary" : "ghost"}
                  >
                    <span
                      className="size-4 rounded-full"
                      style={{ backgroundColor: `var(${swatch})` }}
                    />
                  </Button>
                ))}
              </div>
            </fieldset>
          </DialogPanel>
          <DialogFooter>
            <Button onClick={onClose} type="button" variant="ghost">
              {t("common.cancel")}
            </Button>
            <Button
              disabled={!trimmedName}
              disabledReason={t("inspector.enterGroupName")}
              type="submit"
            >
              {t("common.save")}
            </Button>
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
};

export const useInspectorGroupMenu = (
  tabId?: string,
  returnFocus?: RefObject<HTMLElement | null>,
) => {
  const t = useTranslations();
  const [editor, setEditor] = useState<GroupEditorTarget | null>(null);
  const transfer = useInspectorGroupTransfer(returnFocus);
  return {
    items: (
      <>
        {tabId && (
          <MenuSub>
            <MenuSubTrigger>
              <ListTreeIcon />
              {t("inspector.groups.moveToGroup")}
            </MenuSubTrigger>
            <MenuSubPopup>
              <InspectorGroupDestinations
                onMove={(groupId) => transfer.requestMove(tabId, groupId)}
              />
              <MenuSeparator />
              <MenuItem onClick={() => transfer.requestMove(tabId, null)}>
                <UngroupIcon />
                {t("inspector.groups.ungroup")}
              </MenuItem>
            </MenuSubPopup>
          </MenuSub>
        )}
        <MenuItem
          onClick={() =>
            setEditor(tabId ? { type: "create", tabId } : { type: "create" })
          }
        >
          <FolderPlusIcon />
          {t("inspector.groups.newGroup")}
        </MenuItem>
      </>
    ),
    dialogs: (
      <>
        {editor && (
          <InspectorGroupEditor
            onClose={() => setEditor(null)}
            returnFocus={returnFocus}
            target={editor}
          />
        )}
        {transfer.dialog}
      </>
    ),
  };
};

const InspectorGroupDestinations = ({
  onMove,
}: {
  onMove: (groupId: string) => void;
}) => {
  const { activeOrganizationId } = useAuthenticatedUser();
  const dataQuery = useQuery(workspacesRouteOptions(activeOrganizationId));
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "InspectorGroupDestinations:query");
  const data = dataView.type === "items" ? dataView.items : undefined;
  const customGroups = useInspectorTabsStore((state) => state.groups);
  const destinations: InspectorGroupPresentation[] = [];
  if (data !== undefined) {
    for (const matter of data.workspaces) {
      destinations.push({
        id: `matter:${matter.id}`,
        type: "matter",
        workspaceId: matter.id,
        name: matter.name,
        color: matter.color ?? getMatterSwatch(matter.id),
      });
    }
  }
  for (const group of customGroups) {
    if (group.type === "custom") {
      destinations.push(group);
    }
  }
  return (
    <>
      <QueryViewFeedback view={dataView} />
      {destinations.map((group) => (
        <MenuItem key={group.id} onClick={() => onMove(group.id)}>
          <InspectorGroupIcon group={group} />
          <TruncatedText className="max-w-64" render={<bdi />}>
            {group.name}
          </TruncatedText>
        </MenuItem>
      ))}
    </>
  );
};
