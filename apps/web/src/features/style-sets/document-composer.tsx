import { useId, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  type DesignOptions,
  MAX_DESIGN_NAME_LENGTH,
} from "@stll/api-contract/document-design";
import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { Field, FieldLabel } from "@stll/ui/field";
import { Input } from "@stll/ui/input";
import { ScrollArea } from "@stll/ui/scroll-area";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { DesignDescription } from "./design-description";
import {
  DesignCheck,
  DesignChoice,
  DocumentDesignControls,
} from "./document-design-controls";
import { DocumentDesignPreview } from "./document-design-preview";
import {
  useDocumentDesigns,
  useDocumentDesignWrites,
} from "./document-design-queries";
import { documentStarter } from "./document-starter.logic";
import type { DocumentPickerProps } from "./style-set-picker-dialog";
import { styleSetsOptions } from "./style-set-queries";

const blank = (configured: boolean): DesignOptions => ({
  styleSetId: null,
  stationery: configured ? { type: "organization" } : { type: "none" },
  body: "blank",
  cover: false,
  contents: false,
  annex: false,
});

type Catalog = ReturnType<typeof useDocumentDesigns>;

export const DocumentComposer = (props: DocumentPickerProps) => {
  const { activeOrganizationId, id } = useAuthenticatedUser();
  return (
    <OrganizationComposer
      key={JSON.stringify([activeOrganizationId, id])}
      {...props}
      organizationId={activeOrganizationId}
    />
  );
};

type OrganizationProps = DocumentPickerProps & { organizationId: string };

const OrganizationComposer = ({
  organizationId,
  ...props
}: OrganizationProps) => {
  const t = useTranslations();
  const catalog = useDocumentDesigns();
  const styles = useQuery(
    resourceQueryOptions(styleSetsOptions(organizationId), {
      resources: [RESOURCE_TYPE.STYLE_SET],
      scope: { type: "organization", organizationId },
    }),
  );
  const [withoutDesign, setWithoutDesign] = useState(false);
  const failed = catalog.failed || styles.isError;
  if (!withoutDesign && (failed || catalog.pending || styles.isPending)) {
    return (
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          <DialogDescription role={failed ? "alert" : "status"}>
            {failed ? t("styleSets.loadFailed") : t("common.loading")}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            others={[
              failed && (
                <Button
                  key="retry"
                  variant="outline"
                  onClick={() =>
                    detached(
                      Promise.all([catalog.retry(), styles.refetch()]),
                      "document-design.retry",
                    )
                  }
                >
                  {t("common.retry")}
                </Button>
              ),
            ]}
            main={
              failed && (
                <Button onClick={() => setWithoutDesign(true)}>
                  {t("styleSets.compose.withoutDesign")}
                </Button>
              )
            }
          />
        </DialogFooter>
      </DialogPopup>
    );
  }
  return (
    <CompositionForm
      {...props}
      organizationId={organizationId}
      styles={styles.isSuccess ? styles.data.items : []}
      catalog={catalog}
      withoutDesign={withoutDesign}
    />
  );
};

type FormProps = OrganizationProps & {
  styles: readonly { id: string; name: string }[];
  catalog: Catalog;
  withoutDesign: boolean;
};

const CompositionForm = ({
  title,
  onCreate,
  initialName,
  onOpenChange,
  styles,
  organizationId,
  catalog,
  withoutDesign,
}: FormProps) => {
  const t = useTranslations();
  const nameId = useId();
  const { saveDesign } = useDocumentDesignWrites();
  const designNameId = useId();
  const [name, setName] = useState(initialName);
  const [choice, setChoice] = useState(() => {
    const preset = withoutDesign
      ? undefined
      : catalog.designs.find((design) => design.isDefault);
    return {
      id: preset?.id ?? null,
      options: preset?.options ?? blank(!withoutDesign && catalog.configured),
      edited: false,
    };
  });
  const [savingDesign, setSavingDesign] = useState(false);
  const [designName, setDesignName] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const { options } = choice;
  const { styleSetId, stationery } = options;
  const starter = documentStarter(options, t);
  const missing =
    (styleSetId !== null && !styles.some((style) => style.id === styleSetId)) ||
    (stationery.type === "named" &&
      !catalog.letterheads.some((item) => item.id === stationery.id)) ||
    (stationery.type === "organization" && !catalog.configured);
  const disabled =
    missing ||
    (savingDesign ? !catalog.canManage || !designName.trim() : !name.trim());
  const closeSave = () => {
    setSavingDesign(false);
    setDesignName("");
    setIsDefault(false);
  };
  const submission = useBlockingSubmission({
    validate: () => !disabled,
    onSubmit: async () => {
      if (savingDesign) {
        if (await saveDesign(designName.trim(), options, isDefault)) {
          closeSave();
        }
        return;
      }
      const result = await Result.tryPromise(
        async () =>
          await onCreate(
            name.trim(),
            styleSetId === null
              ? { type: "stella" }
              : { type: "custom", styleSetId },
            { stationery, ...(starter === undefined ? {} : { starter }) },
          ),
      );
      if (Result.isError(result)) {
        notifyUserError(result.error.cause, t("errors.actionFailed"));
      } else if (result.value) {
        onOpenChange(false);
      }
    },
  });
  const change = (next: DesignOptions) =>
    setChoice({ id: null, options: next, edited: true });
  const reason = missing
    ? t("styleSets.compose.missing")
    : t("knowledge.playbooks.nameRequired");
  return (
    <DialogPopup className="sm:max-w-5xl">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="sr-only">
          {t("styleSets.compose.description")}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid grid-cols-1 gap-5 sm:h-[72dvh] sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <BlockingFields
          pending={submission.pending}
          dirty={name !== initialName || choice.edited || designName !== ""}
        >
          <ScrollArea axis="vertical" className="min-w-0 sm:min-h-0">
            <div className="space-y-4 sm:pe-3">
              {!savingDesign && (
                <Field>
                  <FieldLabel htmlFor={nameId}>{t("common.name")}</FieldLabel>
                  <Input
                    autoFocus
                    id={nameId}
                    maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
                    onChange={(event) => setName(event.currentTarget.value)}
                    value={name}
                  />
                </Field>
              )}
              {!withoutDesign && (
                <>
                  {!savingDesign && catalog.designs.length > 0 && (
                    <DesignChoice
                      label={t("styleSets.compose.combination")}
                      value={choice.id}
                      placeholder={t("common.custom")}
                      items={[
                        {
                          id: "blank",
                          name: t("styleSets.compose.withoutDesign"),
                        },
                        ...catalog.designs,
                      ]}
                      onChange={(id) => {
                        if (id === "blank") {
                          change(blank(false));
                          return;
                        }
                        const selected = catalog.designs.find(
                          (item) => item.id === id,
                        );
                        if (selected) {
                          setChoice({
                            id,
                            options: selected.options,
                            edited: true,
                          });
                        }
                      }}
                    />
                  )}
                  {missing ? (
                    <p role="alert" className="text-destructive text-sm">
                      {t("styleSets.compose.missing")}
                    </p>
                  ) : (
                    <DesignDescription
                      options={options}
                      styles={styles}
                      catalog={catalog}
                    />
                  )}
                  {!savingDesign && (
                    <Collapsible defaultOpen={missing}>
                      <CollapsibleTrigger
                        render={
                          <Button
                            variant="outline"
                            className="w-full justify-between"
                          />
                        }
                      >
                        {t("common.customize")}
                        <DisclosureChevron />
                      </CollapsibleTrigger>
                      <CollapsiblePanel>
                        <div className="space-y-4 pt-4">
                          <DocumentDesignControls
                            configured={catalog.configured}
                            letterheads={catalog.letterheads}
                            styles={styles}
                            options={options}
                            change={change}
                          />
                          {catalog.canManage && (
                            <Button
                              variant="outline"
                              onClick={() => setSavingDesign(true)}
                            >
                              {t("styleSets.compose.saveDesign")}
                            </Button>
                          )}
                        </div>
                      </CollapsiblePanel>
                    </Collapsible>
                  )}
                  {savingDesign && (
                    <>
                      <Field>
                        <FieldLabel htmlFor={designNameId}>
                          {t("styleSets.compose.designName")}
                        </FieldLabel>
                        <Input
                          autoFocus
                          id={designNameId}
                          maxLength={MAX_DESIGN_NAME_LENGTH}
                          onChange={(event) =>
                            setDesignName(event.currentTarget.value)
                          }
                          value={designName}
                        />
                      </Field>
                      <p className="text-muted-foreground text-sm">
                        {t("styleSets.compose.saveHint")}
                      </p>
                      <DesignCheck
                        label={t("styleSets.compose.organizationDefault")}
                        checked={isDefault}
                        onChange={setIsDefault}
                      />
                    </>
                  )}
                </>
              )}
            </div>
          </ScrollArea>
          {catalog.canRead && !missing && (
            <DocumentDesignPreview
              key={starter === undefined ? "blank" : "started"}
              organizationId={organizationId}
              options={options}
              starter={starter}
            />
          )}
        </BlockingFields>
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            savingDesign ? (
              <Button
                variant="outline"
                onClick={closeSave}
                disabled={submission.pending}
                disabledReason={t("common.saving")}
              >
                {t("common.cancel")}
              </Button>
            ) : (
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            )
          }
          main={
            <Button
              disabled={disabled || submission.pending}
              disabledReason={submission.pending ? t("common.saving") : reason}
              onClick={submission.submit}
            >
              {savingDesign ? t("common.save") : t("styleSets.create")}
            </Button>
          }
        />
      </DialogFooter>
    </DialogPopup>
  );
};
