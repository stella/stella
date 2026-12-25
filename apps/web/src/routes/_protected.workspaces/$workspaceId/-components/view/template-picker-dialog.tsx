import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import {
  CalendarIcon,
  FileCheckIcon,
  FolderTreeIcon,
  GanttChartIcon,
  KanbanIcon,
  LayoutDashboardIcon,
  MailIcon,
  TableIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useStartWorkflow } from "@/components/workspaces/hooks/use-start-workflow";
import { usePermissions } from "@/hooks/use-permissions";
import { useSingleFlight } from "@/hooks/use-single-flight";
import type { ViewLayoutType } from "@/lib/api-contract";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { isCapabilityActionVisible } from "@/lib/organization/feature-access/action-capabilities.logic";
import type { ActionDescriptor } from "@/lib/organization/feature-access/action-capabilities.logic";
import {
  CapabilityAction,
  useActionCapabilities,
} from "@/lib/organization/feature-access/capability-actions";
import { queryView } from "@/lib/query-view.logic";
import { createUuid } from "@/lib/uuid";
import { useCreateView } from "@/lib/workspaces/mutations/views";
import type { WorkspaceViewTemplate } from "@/lib/workspaces/queries/view-templates";
import { viewTemplatesOptions } from "@/lib/workspaces/queries/view-templates";
import { EMPTY_AVT_LAYOUT } from "@/lib/workspaces/view-layout";
import { ViewLayoutPreview } from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-layout-preview";
import { useDeleteViewTemplate } from "@/routes/_protected.workspaces/$workspaceId/-mutations/view-templates";

const layoutIcons = {
  overview: LayoutDashboardIcon,
  table: TableIcon,
  filesystem: FolderTreeIcon,
  kanban: KanbanIcon,
  calendar: CalendarIcon,
  timeline: GanttChartIcon,
  avt: FileCheckIcon,
  correspondence: MailIcon,
} as const satisfies Record<ViewLayoutType, React.ElementType>;

type TemplatePickerDialogProps = {
  workspaceId: string;
  disallowedLayoutTypes: ReadonlySet<ViewLayoutType>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (viewId: string) => void;
};

export const TemplatePickerDialog = ({
  workspaceId,
  disallowedLayoutTypes,
  open,
  onOpenChange,
  onCreated,
}: TemplatePickerDialogProps) => {
  const t = useTranslations();
  const organizationId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const userId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.id,
  });
  const canDeleteTemplate = usePermissions({ view: ["delete"] });
  const verificationCapabilities = useActionCapabilities({
    capability: "verification",
  });
  const [previewLayout, setPreviewLayout] = useState<ViewLayoutType | null>(
    null,
  );
  const templatesQuery = useQuery({
    ...viewTemplatesOptions({
      key: { organizationId, userId },
      context: { workspaceId },
    }),
    enabled: open,
  });
  const { isPending } = templatesQuery;
  const templatesView = queryView(templatesQuery);
  const templates =
    templatesView.type === "items" ? templatesView.items : undefined;
  const visibleTemplates = templates?.filter(
    (template) => !disallowedLayoutTypes.has(template.layoutType),
  );
  // AVT has no saved template to start from, so the preview offers its own.
  const offersAvt =
    !disallowedLayoutTypes.has("avt") &&
    isCapabilityActionVisible(
      { capability: "verification" },
      verificationCapabilities,
    );
  const hasSavedTemplates = (visibleTemplates?.length ?? 0) > 0;
  const hasTemplates = hasSavedTemplates || offersAvt;

  const createView = useCreateView(workspaceId);
  const deleteTemplate = useDeleteViewTemplate();
  const startWorkflow = useStartWorkflow(workspaceId);

  // One view per click: both create paths share the in-flight guard.
  const createOnce = useSingleFlight();
  const createFromTemplate = (
    template: WorkspaceViewTemplate,
    settled: () => void,
  ) => {
    const hasAITemplateProperty = template.templateProperties.some(
      (p) => p.createIfMissing && p.tool.type === "ai-model",
    );
    createView.mutate(
      {
        id: createUuid(),
        name: template.name,
        layout: template.layout,
        templateProperties: template.templateProperties,
      },
      {
        onSettled: settled,
        onSuccess: (view) => {
          onCreated(view.id);
          onOpenChange(false);
          if (hasAITemplateProperty) {
            detached(startWorkflow(), "template-picker-dialog.start-workflow");
          }
        },
        onError: (error) => {
          notifyUserError(error, t("errors.failedToCreateView"));
        },
      },
    );
  };

  const createAvt = (settled: () => void) => {
    createView.mutate(
      {
        id: createUuid(),
        name: t("workspaces.views.layouts.avt"),
        layout: EMPTY_AVT_LAYOUT,
      },
      {
        onSettled: settled,
        onSuccess: (view) => {
          onCreated(view.id);
          onOpenChange(false);
        },
        onError: (error) => {
          notifyUserError(error, t("errors.failedToCreateView"));
        },
      },
    );
  };

  const handleUse = (template: WorkspaceViewTemplate) => {
    detached(
      createOnce.runSettled((settled) => createFromTemplate(template, settled)),
      "template-picker-dialog.use",
    );
  };
  const handleCreateAvt = () => {
    detached(createOnce.runSettled(createAvt), "template-picker-dialog.avt");
  };

  const handleDelete = (templateId: string) => {
    deleteTemplate.mutate(
      { workspaceId, templateId },
      {
        onSuccess: () => {
          stellaToast.add({
            title: t("workspaces.views.templates.deleted"),
            type: "success",
          });
        },
        onError: (error) => {
          notifyUserError(error, t("errors.failedToDeleteTemplate"));
        },
      },
    );
  };

  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setPreviewLayout(null);
        }
        onOpenChange(nextOpen);
      }}
      open={open}
    >
      <DialogPopup
        className={cn("sm:max-w-md", hasTemplates && "sm:max-w-2xl")}
      >
        <DialogHeader>
          <DialogTitle>{t("workspaces.views.templates.title")}</DialogTitle>
          <DialogDescription>
            {t("workspaces.views.templates.description")}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {templatesView.type !== "pending" && (
            <QueryViewFeedback view={templatesView} />
          )}
          <div className="flex items-stretch">
            <div className="min-w-0 flex-1">
              {offersAvt && (
                <BuiltInTemplateRow
                  capability="verification"
                  icon={layoutIcons.avt}
                  isPending={createView.isPending}
                  name={t("workspaces.views.layouts.avt")}
                  onPreview={() => setPreviewLayout("avt")}
                  onUse={handleCreateAvt}
                />
              )}
              {templatesView.type !== "error" &&
                (!offersAvt || isPending || hasSavedTemplates) && (
                  <TemplateList
                    canDeleteTemplate={canDeleteTemplate}
                    isMutating={
                      createView.isPending || deleteTemplate.isPending
                    }
                    isPending={isPending}
                    onDelete={handleDelete}
                    onPreview={setPreviewLayout}
                    onUse={handleUse}
                    templates={visibleTemplates}
                  />
                )}
            </div>
            {hasTemplates && (
              <div className="ms-3 hidden border-s ps-1 sm:block">
                <ViewLayoutPreview
                  kind={previewLayout}
                  workspaceId={workspaceId}
                />
              </div>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)} variant="ghost">
            {t("common.close")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

type TemplateListProps = {
  templates: WorkspaceViewTemplate[] | undefined;
  isPending: boolean;
  isMutating: boolean;
  canDeleteTemplate: boolean;
  onUse: (template: WorkspaceViewTemplate) => void;
  onDelete: (templateId: string) => void;
  onPreview: (layoutType: ViewLayoutType) => void;
};

const TemplateList = ({
  templates,
  isPending,
  isMutating,
  canDeleteTemplate,
  onUse,
  onDelete,
  onPreview,
}: TemplateListProps) => {
  const t = useTranslations();

  if (isPending) {
    return (
      <p className="text-muted-foreground py-6 text-center text-sm">
        {t("common.loading")}
      </p>
    );
  }

  if (!templates || templates.length === 0) {
    return (
      <p className="text-muted-foreground py-6 text-center text-sm">
        {t("workspaces.views.templates.empty")}
      </p>
    );
  }

  return (
    <ScrollArea className="max-h-72">
      <ul className="flex flex-col gap-1">
        {templates.map((template) => (
          <TemplateRow
            canDelete={canDeleteTemplate}
            isPending={isMutating}
            key={template.id}
            onDelete={() => onDelete(template.id)}
            onPreview={() => onPreview(template.layoutType)}
            onUse={() => onUse(template)}
            template={template}
          />
        ))}
      </ul>
    </ScrollArea>
  );
};

type TemplateRowProps = {
  template: WorkspaceViewTemplate;
  canDelete: boolean;
  isPending: boolean;
  onUse: () => void;
  onDelete: () => void;
  onPreview: () => void;
};

const TemplateRow = ({
  template,
  canDelete,
  isPending,
  onUse,
  onDelete,
  onPreview,
}: TemplateRowProps) => {
  const t = useTranslations();
  const action: ActionDescriptor = template.templateProperties.some(
    (property) => property.createIfMissing && property.tool.type === "ai-model",
  )
    ? { capability: "ai", actionKind: "workflow.start" }
    : { capability: null };
  const Icon = layoutIcons[template.layoutType];

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- onFocus mirrors onMouseEnter (keyboard parity); the <li> stays a semantic list item wrapping the actionable Button
    <li
      className="hover:bg-muted/50 flex items-center gap-2 rounded-sm p-2"
      onFocus={onPreview}
      onMouseEnter={onPreview}
    >
      <Icon className="text-muted-foreground size-4 shrink-0" />
      <CapabilityAction action={action} surface="control">
        {(capabilityProps) => (
          <Button
            className="flex min-w-0 flex-1"
            disabled={isPending}
            disabledReason={t("common.preparing")}
            onClick={onUse}
            variant="plain"
            {...capabilityProps}
          >
            <TruncatedText className="text-sm">{template.name}</TruncatedText>
          </Button>
        )}
      </CapabilityAction>
      {canDelete && (
        <DeleteTemplateConfirm
          name={template.name}
          onConfirm={onDelete}
          pending={isPending}
        />
      )}
      <CapabilityAction action={action} surface="control">
        {(capabilityProps) => (
          <Button
            disabled={isPending}
            disabledReason={t("common.preparing")}
            onClick={onUse}
            size="xs"
            variant="secondary"
            {...capabilityProps}
          >
            {t("workspaces.views.templates.use")}
          </Button>
        )}
      </CapabilityAction>
    </li>
  );
};

type BuiltInTemplateRowProps = {
  capability: "verification";
  icon: React.ElementType;
  name: string;
  isPending: boolean;
  onUse: () => void;
  onPreview: () => void;
};

const BuiltInTemplateRow = ({
  capability,
  icon: Icon,
  name,
  isPending,
  onUse,
  onPreview,
}: BuiltInTemplateRowProps) => {
  const t = useTranslations();

  return (
    <div className="hover:bg-muted/50 mb-1 flex items-center gap-2 rounded-sm p-2">
      <Icon className="text-muted-foreground size-4 shrink-0" />
      <CapabilityAction action={{ capability }} surface="control">
        {(capabilityProps) => (
          <Button
            className="flex min-w-0 flex-1"
            disabled={isPending}
            disabledReason={t("common.preparing")}
            onClick={onUse}
            onFocus={onPreview}
            onMouseEnter={onPreview}
            variant="plain"
            {...capabilityProps}
          >
            <TruncatedText className="text-sm">{name}</TruncatedText>
          </Button>
        )}
      </CapabilityAction>
      <CapabilityAction action={{ capability }} surface="control">
        {(capabilityProps) => (
          <Button
            disabled={isPending}
            disabledReason={t("common.preparing")}
            onClick={onUse}
            size="xs"
            variant="secondary"
            {...capabilityProps}
          >
            {t("workspaces.views.templates.use")}
          </Button>
        )}
      </CapabilityAction>
    </div>
  );
};

type DeleteTemplateConfirmProps = {
  name: string;
  pending: boolean;
  onConfirm: () => void;
};

const DeleteTemplateConfirm = ({
  name,
  pending,
  onConfirm,
}: DeleteTemplateConfirmProps) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);

  return (
    <AlertDialog onOpenChange={setOpen} open={open}>
      <AlertDialogTrigger
        nativeButton
        render={
          <Button
            aria-label={t("workspaces.views.templates.delete")}
            disabled={pending}
            disabledReason={t("common.deleting")}
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <Trash2Icon />
      </AlertDialogTrigger>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("workspaces.views.templates.delete")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("workspaces.views.templates.deleteConfirmDescription", { name })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {t("common.cancel")}
          </AlertDialogClose>
          <AlertDialogClose
            render={
              <Button
                onClick={() => {
                  onConfirm();
                }}
                variant="destructive"
              />
            }
          >
            {t("common.delete")}
          </AlertDialogClose>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};
