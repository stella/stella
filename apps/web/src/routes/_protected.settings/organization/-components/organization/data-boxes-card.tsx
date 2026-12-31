import { useId, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  DATA_BOX_ID_LENGTH,
  STORED_DATA_BOX_ID_PATTERN,
} from "@stll/api-contract/data-box";
import type { OrganizationDataBoxesResponse } from "@stll/api-contract/data-box";
import { Button } from "@stll/ui/button";
import { PlusIcon, Trash2Icon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { SettingsRow } from "@stll/ui/settings";

import { BlockingForm } from "@/components/blocking-form";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { isUnconfirmedWriteError, unwrapApiResponse } from "@/lib/errors/api";
import {
  countryFeatureOffered,
  DATA_BOX_COUNTRIES,
} from "@/lib/organization/country-feature.logic";
import type { CountryFeatureRecords } from "@/lib/organization/country-feature.logic";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { allCorrespondenceQueryRoot } from "@/lib/resource-query-roots.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import { SettingsFeedbackRow } from "@/routes/_protected.settings/-components/settings-feedback-row";
import { SettingsFold } from "@/routes/_protected.settings/-components/settings-fold";
import {
  AddDataBoxRow,
  OrganizationDataBoxesCardPending,
} from "@/routes/_protected.settings/organization/-components/organization/data-boxes-card.pending";
import { organizationDataBoxesOptions } from "@/routes/_protected.settings/organization/-queries/organization-data-boxes";

type DataBoxesView = QueryView<OrganizationDataBoxesResponse, Error>;

const dataBoxRecords = (view: DataBoxesView): CountryFeatureRecords => {
  if (view.type === "items" && view.items.boxIds.length > 0) {
    return "some";
  }
  if (queryViewError(view) !== undefined) {
    return "unread";
  }
  return view.type === "pending" ? "pending" : "none";
};

/** The data boxes' section, for an organization that practises where they
 *  exist or already has one. It follows the saved countries. */
export const OrganizationDataBoxesSection = () => {
  const t = useTranslations();
  const format = useFormatter();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const settingsView = queryView(
    useQuery(
      organizationSettingsOptions({
        organizationId: activeOrganizationId,
        userId,
      }),
    ),
  );
  const view = queryView(
    useQuery(
      organizationDataBoxesOptions({ organizationId: activeOrganizationId }),
    ),
  );
  const offered = countryFeatureOffered({
    countries: DATA_BOX_COUNTRIES,
    practice:
      settingsView.type === "items"
        ? settingsView.items.practiceJurisdictions
        : undefined,
    records: dataBoxRecords(view),
  });
  return offered ? (
    <>
      <SettingsFeedbackRow view={view} />
      <SettingsFold
        label={t("settings.organization.dataBoxes.title")}
        status={
          view.type === "items" && view.items.boxIds.length > 0
            ? format.number(view.items.boxIds.length)
            : undefined
        }
      >
        <ul className="divide-y">
          <OrganizationDataBoxesCard view={view} />
        </ul>
        <p className="text-muted-foreground text-xs text-pretty">
          {t("settings.organization.dataBoxes.description")}
        </p>
      </SettingsFold>
    </>
  ) : null;
};

/**
 * The organization's own data boxes. A filed data-box message sent from one
 * is outgoing, one sent to one incoming; each change re-derives the direction
 * of messages already filed, so correspondence queries are refreshed too.
 */
const OrganizationDataBoxesCard = ({ view }: { view: DataBoxesView }) => {
  const t = useTranslations();
  const errorId = useId();
  const queryClient = useQueryClient();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const [draft, setDraft] = useState("");
  const [invalid, setInvalid] = useState(false);

  const refreshCorrespondence = () =>
    detached(
      queryClient.invalidateQueries({ queryKey: allCorrespondenceQueryRoot() }),
      "data-boxes.refresh-correspondence",
    );
  // A write whose reply was lost may have re-derived directions too.
  const refreshCorrespondenceIfUnconfirmed = (error: unknown) => {
    if (isUnconfirmedWriteError(error)) {
      refreshCorrespondence();
    }
  };
  const addBox = resourceMutation({
    mutation: "addOrganizationDataBox",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (boxId: string) =>
      invokeCapability(
        "organization-settings.correspondence.data-boxes.create",
        async (request) =>
          unwrapApiResponse(
            await api["organization-settings"].correspondence[
              "data-boxes"
            ].post({ boxId }, request),
          ),
      ),
  });
  const add = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "OrganizationDataBoxesCard.add",
    },
    mutationFn: addBox,
    saveOrder: SETTINGS_SAVE_ORDER.dataBoxes,
    errorToast: { title: t("errors.actionFailed") },
    onSuccess: () => {
      setDraft("");
      refreshCorrespondence();
    },
    onError: refreshCorrespondenceIfUnconfirmed,
  });
  const removeBox = resourceMutation({
    mutation: "removeOrganizationDataBox",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (boxId: string) =>
      invokeCapability(
        "organization-settings.correspondence.data-boxes.delete",
        async (request) =>
          unwrapApiResponse(
            await api["organization-settings"].correspondence["data-boxes"]({
              boxId,
            }).delete(undefined, request),
          ),
      ),
  });
  const remove = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "OrganizationDataBoxesCard.remove",
    },
    mutationFn: removeBox,
    saveOrder: SETTINGS_SAVE_ORDER.dataBoxes,
    errorToast: { title: t("errors.actionFailed") },
    onSuccess: refreshCorrespondence,
    onError: refreshCorrespondenceIfUnconfirmed,
  });

  if (view.type === "pending") {
    return <OrganizationDataBoxesCardPending />;
  }
  if (view.type !== "items") {
    return null;
  }
  const { boxIds } = view.items;
  const pending = add.isPending || remove.isPending;
  const draftBoxId = draft.trim().toLowerCase();
  const validateBoxId = () => {
    const valid = STORED_DATA_BOX_ID_PATTERN.test(draftBoxId);
    setInvalid(!valid);
    return valid;
  };
  const submitBoxId = async () => {
    await add.mutateAsync(draftBoxId);
  };

  return (
    <>
      {boxIds.map((boxId) => (
        <SettingsRow
          key={boxId}
          title={
            <bdi className="font-mono" dir="ltr">
              {boxId}
            </bdi>
          }
        >
          {canEdit && (
            <Button
              // The bin's edge under the words of the actions above it.
              className="me-0.5"
              aria-label={t("settings.organization.dataBoxes.remove", {
                address: boxId,
              })}
              disabled={pending}
              disabledReason={t("common.saving")}
              onClick={() => remove.mutate(boxId)}
              size="icon-sm"
              tooltip={t("settings.organization.dataBoxes.remove", {
                address: boxId,
              })}
              variant="ghost"
            >
              <Trash2Icon className="size-4" />
            </Button>
          )}
        </SettingsRow>
      ))}
      {!canEdit && boxIds.length === 0 && (
        <SettingsRow title={t("common.none")} />
      )}
      {canEdit && (
        <AddDataBoxRow
          problem={
            invalid ? (
              <p className="text-destructive text-xs" id={errorId}>
                {t("settings.organization.dataBoxes.invalid")}
              </p>
            ) : undefined
          }
        >
          <BlockingForm
            density="compact"
            layout="inline"
            busy={pending}
            validate={validateBoxId}
            onSubmit={submitBoxId}
          >
            <Input
              aria-describedby={invalid ? errorId : undefined}
              aria-invalid={invalid}
              aria-label={t("contacts.communication.dataBoxPlaceholder")}
              className="min-w-0 flex-1 font-mono sm:w-64 sm:flex-none"
              dir="ltr"
              maxLength={DATA_BOX_ID_LENGTH}
              onChange={(event) => {
                setDraft(event.target.value);
                setInvalid(false);
              }}
              value={draft}
            />
            <Button
              disabled={pending}
              disabledReason={t("common.saving")}
              size="sm"
              type="submit"
              variant="ghost"
            >
              <PlusIcon />
              {t("common.add")}
            </Button>
          </BlockingForm>
        </AddDataBoxRow>
      )}
    </>
  );
};
