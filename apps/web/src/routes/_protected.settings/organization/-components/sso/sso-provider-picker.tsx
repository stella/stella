import { useState } from "react";

import { Link, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Field, FieldDescription, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { ArrowLeftIcon, ChevronRightIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  List,
  ListGroup,
  ListItem,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";
import { SearchField } from "@stll/ui/search-field";

import { SsoBrandMark } from "@/components/auth/sso-provider-mark";
import { CollectionMissNote } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { CopyControl } from "@/components/copy-control";
import {
  SSO_GENERIC_PROVIDERS,
  SSO_NAMED_PROVIDERS,
  SSO_PROTOCOL_NAMES,
} from "@/features/sso/sso-providers";
import { SSO_SETUP_PICKER } from "@/features/sso/sso-setup-kinds";
import type { SsoSetupKind } from "@/features/sso/sso-setup-kinds";
import { detached } from "@/lib/detached";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";

import { parseSetupContinuation, providerPickerView } from "./sso-setup.logic";
import { SsoOrganizationLine } from "./sso-shared";

/** The shareable address of this picker, for another administrator. */
const pickerLink = (): string => {
  const url = new URL(window.location.href);
  url.search = new URLSearchParams({ setup: SSO_SETUP_PICKER }).toString();
  url.hash = "";
  return url.toString();
};

const RowChevron = () => (
  <DirectionalIcon
    className="text-muted-foreground size-4 shrink-0"
    icon={ChevronRightIcon}
  />
);

/**
 * Continuing a setup another administrator sent: their link opens its guide
 * with the connection id the identity provider was given; an id alone rides
 * on the provider chosen below, so the picker never makes a new id for a
 * setup that already has one.
 */
const ContinueSetup = ({
  connection,
  input,
  onInput,
}: {
  input: string;
  onInput: (value: string) => void;
  /** The id a pasted value carries, for the provider rows below. */
  connection: string | undefined;
}) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const parsed = parseSetupContinuation(input);
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        if (parsed.type === "link") {
          detached(
            navigate({
              to: "/settings/organization/sso",
              search: { setup: parsed.kind, connection: parsed.connection },
            }),
            "sso-setup.continue-link",
          );
        }
      }}
    >
      <Field className="w-full">
        <FieldLabel>
          {t("settings.organization.sso.picker.continueLabel")}
        </FieldLabel>
        <div className="flex w-full flex-wrap gap-2">
          <Input
            className="min-w-48 flex-1"
            dir="ltr"
            onChange={(event) => onInput(event.target.value)}
            value={input}
          />
          <Button
            disabled={parsed.type !== "link"}
            disabledReason={
              parsed.type === "id"
                ? t("settings.organization.sso.picker.continueWithId", {
                    connection: parsed.connection,
                  })
                : t("settings.organization.sso.picker.continueInvalid")
            }
            type="submit"
            variant="outline"
          >
            {t("settings.organization.sso.picker.continueAction")}
          </Button>
        </div>
        {connection !== undefined && (
          <FieldDescription>
            {t("settings.organization.sso.picker.continueWithId", {
              connection,
            })}
          </FieldDescription>
        )}
        {parsed.type === "invalid" && (
          <FieldDescription>
            {t("settings.organization.sso.picker.continueInvalid")}
          </FieldDescription>
        )}
      </Field>
    </Form>
  );
};

/** Step 2 of the setup: which identity provider the organization uses. */
export const SsoProviderPicker = ({
  organizationName,
}: {
  /** The organization the provider is connected for; none while it loads. */
  organizationName: string | undefined;
}) => {
  const t = useTranslations();
  const [query, setQuery] = useState("");
  const [continueInput, setContinueInput] = useState("");
  const continuation = parseSetupContinuation(continueInput);
  // An id pasted alone rides on whichever provider is chosen next.
  const connection =
    continuation.type === "id" ? continuation.connection : undefined;
  const guideSearch = (kind: SsoSetupKind) =>
    connection === undefined ? { setup: kind } : { setup: kind, connection };
  const named = filterBySearchQuery({
    items: SSO_NAMED_PROVIDERS,
    fields: (provider) => [provider.name, t(provider.hint)],
    query,
  });
  const genericView = providerPickerView({
    namedMatches: named.length,
    genericMatches: filterBySearchQuery({
      items: SSO_GENERIC_PROVIDERS,
      fields: (provider) => [t(provider.title), t(provider.hint)],
      query,
    }),
    generic: SSO_GENERIC_PROVIDERS,
  });

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button
          render={<Link to="/settings/organization/sso" />}
          size="sm"
          variant="ghost"
        >
          <DirectionalIcon icon={ArrowLeftIcon} />
          {t("settings.organization.sso.picker.back")}
        </Button>
        <span className="text-muted-foreground text-sm">
          {t("common.stepCounter", {
            current: "2",
            total: "4",
          })}
        </span>
      </div>
      <SsoOrganizationLine organizationName={organizationName} />
      <ContinueSetup
        connection={connection}
        input={continueInput}
        onInput={setContinueInput}
      />
      <SettingsPageHeader
        description={t("settings.organization.sso.picker.description")}
        page="/settings/organization/sso"
        step={t("settings.organization.sso.picker.title")}
      />
      <div className="flex flex-col gap-3">
        <SearchField
          aria-label={t("settings.organization.sso.picker.searchLabel")}
          clearLabel={t("common.clearSearch")}
          onValueChange={setQuery}
          placeholder={t("settings.organization.sso.picker.searchLabel")}
          value={query}
        />
        {named.length > 0 && (
          <ListGroup>
            <List>
              {named.map((provider) => (
                <ListItem
                  key={provider.kind}
                  render={
                    <Link
                      search={guideSearch(provider.kind)}
                      to="/settings/organization/sso"
                    />
                  }
                >
                  <ListItemMedia variant="icon">
                    <SsoBrandMark brand={provider.brand} />
                  </ListItemMedia>
                  <ListItemContent>
                    <ListItemTitle>{provider.name}</ListItemTitle>
                    <ListItemDescription>
                      {t(provider.hint)}
                    </ListItemDescription>
                  </ListItemContent>
                  <span className="text-muted-foreground shrink-0 text-xs">
                    {SSO_PROTOCOL_NAMES.saml}
                  </span>
                  <RowChevron />
                </ListItem>
              ))}
            </List>
          </ListGroup>
        )}
        {genericView.noMatch && (
          // Every generic provider stays listed below as the way on.
          <CollectionMissNote
            line={(missed) =>
              t("settings.organization.sso.picker.noMatch", { query: missed })
            }
            query={toSearchQuery(query)}
          />
        )}
      </div>
      <ListGroup>
        <List>
          {genericView.generic.map((provider) => (
            <ListItem
              key={provider.kind}
              render={
                <Link
                  search={guideSearch(provider.kind)}
                  to="/settings/organization/sso"
                />
              }
            >
              <ListItemContent>
                <ListItemTitle>{t(provider.title)}</ListItemTitle>
                <ListItemDescription>{t(provider.hint)}</ListItemDescription>
              </ListItemContent>
              <RowChevron />
            </ListItem>
          ))}
        </List>
      </ListGroup>
      <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-sm">
        <span>{t("settings.organization.sso.picker.shareQuestion")}</span>
        <CopyControl
          label={t("settings.organization.sso.picker.shareLink")}
          size="xs"
          text={pickerLink()}
          variant="ghost"
        />
      </div>
    </div>
  );
};
