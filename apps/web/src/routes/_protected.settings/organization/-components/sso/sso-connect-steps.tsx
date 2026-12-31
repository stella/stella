import { useId, useReducer, useState } from "react";
import type { ReactNode } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  DEFAULT_OIDC_SCOPES,
  GRAPH_USER_READ,
  identifySsoBrand,
  type OrganizationSsoDomainSummary,
  type ParseSamlMetadataBody,
  SAML_METADATA_MAX_BYTES,
  SSO_BRAND,
  type TestOidcSsoProviderResponse,
} from "@stll/api-contract/sso";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { Field, FieldLabel } from "@stll/ui/field";
import { openFilePicker } from "@stll/ui/file-picker";
import { Form } from "@stll/ui/form";
import { Heading } from "@stll/ui/heading";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { SecretInput } from "@/components/secret-input";
import {
  importSamlSsoMetadata,
  probeOidcSsoProvider,
  registerOidcSsoProvider,
  registerSamlSsoProvider,
} from "@/features/sso/sso-api";
import { namedProvider } from "@/features/sso/sso-providers";
import type { SsoSetupKind } from "@/features/sso/sso-setup-kinds";
import type { TranslationKey } from "@/i18n/types";
import { APIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { resourceMutation } from "@/lib/workspace-realtime";

import { SsoDomains } from "./sso-domains";
import {
  CONNECT_INTRO,
  GuideIntro,
  SamlConnectionCheck,
} from "./sso-guide-content";
import {
  coveredSsoDomains,
  INITIAL_SAML_METADATA_DRAFT,
  isCompleteSamlIdpDetails,
  oidcDiscoveryTarget,
  sameOidcDiscoveryTarget,
  samlImportApplies,
  samlMetadataDraftReducer,
} from "./sso-setup.logic";
import type {
  OidcDiscoveryTarget,
  SamlIdpDetails,
  SamlMetadataDraft,
  SamlServiceProviderUrls,
} from "./sso-setup.logic";
import { SsoListTruncated, WizardStep } from "./sso-shared";

/** Where a guide reads the identity provider's metadata from. */
type MetadataSource = { type: "url"; label: string | null } | { type: "file" };

/**
 * Entra and Okta publish a metadata URL under the names their consoles
 * show; Google offers only a file; the generic guide names the URL itself.
 */
const METADATA_SOURCE = {
  entra: { type: "url", label: "App Federation Metadata Url" },
  google: { type: "file" },
  okta: { type: "url", label: "Metadata URL" },
  saml: { type: "url", label: null },
} as const satisfies Record<Exclude<SsoSetupKind, "oidc">, MetadataSource>;

/** The unticked domains after one checkbox changed. */
const withExclusion = (
  excluded: ReadonlySet<string>,
  domain: string,
  checked: boolean,
): ReadonlySet<string> => {
  const next = new Set(excluded);
  if (checked) {
    next.delete(domain);
  } else {
    next.add(domain);
  }
  return next;
};

type SsoDomainsNeededProps = {
  domains: readonly OrganizationSsoDomainSummary[];
  domainsTruncated: boolean;
  onChanged: () => Promise<void>;
};

/**
 * No verified domain yet: why one is needed, and adding and verifying it in
 * place, so the guide never ends at a save that cannot happen.
 */
export const SsoDomainsNeeded = ({
  domains,
  domainsTruncated,
  onChanged,
}: SsoDomainsNeededProps) => {
  const t = useTranslations();
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Heading level={2} variant="label">
          {t("settings.organization.sso.overview.domainTitle")}
        </Heading>
        <p className="text-muted-foreground text-sm">
          {t("settings.organization.sso.overview.domainDescription")}
        </p>
      </div>
      <SsoDomains
        domains={domains}
        domainsTruncated={domainsTruncated}
        onChanged={onChanged}
      />
    </section>
  );
};

type DomainChoiceProps = {
  domains: readonly OrganizationSsoDomainSummary[];
  domainsTruncated: boolean;
  verifiedDomains: readonly string[];
  excluded: ReadonlySet<string>;
  onToggle: (domain: string, checked: boolean) => void;
  onChanged: () => Promise<void>;
};

/**
 * The verified domains a new connection covers; with none verified yet, the
 * verification itself.
 */
const DomainChoice = ({
  domains,
  domainsTruncated,
  excluded,
  onChanged,
  onToggle,
  verifiedDomains,
}: DomainChoiceProps) => {
  const t = useTranslations();
  const idPrefix = useId();
  if (verifiedDomains.length === 0) {
    return (
      <SsoDomainsNeeded
        domains={domains}
        domainsTruncated={domainsTruncated}
        onChanged={onChanged}
      />
    );
  }
  const only = verifiedDomains.length === 1 ? verifiedDomains.at(0) : undefined;
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-foreground text-sm font-medium">
        {t("settings.organization.sso.connect.domainsLabel")}
      </legend>
      <p className="text-muted-foreground text-sm">
        {t("settings.organization.sso.connect.domainsDescription")}
      </p>
      {only === undefined ? (
        <div className="flex flex-col">
          {verifiedDomains.map((domain, index) => {
            const id = `${idPrefix}-${index}`;
            return (
              <Label htmlFor={id} key={domain} variant="choice">
                <Checkbox
                  checked={!excluded.has(domain)}
                  id={id}
                  onCheckedChange={(checked) => onToggle(domain, checked)}
                />
                <bdi dir="ltr">{domain}</bdi>
              </Label>
            );
          })}
        </div>
      ) : (
        <p className="text-foreground text-sm">
          <bdi dir="ltr">{only}</bdi>
        </p>
      )}
      {domainsTruncated && <SsoListTruncated shown={verifiedDomains.length} />}
    </fieldset>
  );
};

/** What a metadata import read, for the administrator to check. */
const ParsedMetadata = ({ details }: { details: SamlIdpDetails }) => {
  const t = useTranslations();
  return (
    <section className="bg-muted-subtle flex flex-col gap-3 rounded-lg p-4">
      <Heading level={2} variant="label">
        {t("settings.organization.sso.connect.parsed")}
      </Heading>
      <DetailsGrid orientation="vertical" variant="list">
        <DetailsItem label={t("settings.organization.sso.connect.entityId")}>
          <code className="font-mono text-xs wrap-anywhere" dir="ltr">
            {details.issuer}
          </code>
        </DetailsItem>
        <DetailsItem label={t("settings.organization.sso.connect.signInUrl")}>
          <code className="font-mono text-xs wrap-anywhere" dir="ltr">
            {details.entryPoint}
          </code>
        </DetailsItem>
        <DetailsItem label={t("settings.organization.sso.connect.certificate")}>
          {t("settings.organization.sso.connect.certificateLoaded")}
        </DetailsItem>
      </DetailsGrid>
    </section>
  );
};

/** Typing the identity provider's values in, instead of importing them. */
const ManualIdpTrigger = () => {
  const t = useTranslations();
  return (
    <CollapsibleTrigger render={<Button size="inline" variant="link" />}>
      {t("settings.organization.sso.connect.manual")}
    </CollapsibleTrigger>
  );
};

/** The identity provider's values typed in. */
const ManualIdpFields = ({
  details,
  onEdit,
}: {
  details: SamlIdpDetails;
  onEdit: (patch: Partial<SamlIdpDetails>) => void;
}) => {
  const t = useTranslations();
  return (
    <CollapsiblePanel>
      <div className="flex flex-col gap-4 pt-2">
        <Field className="w-full">
          <FieldLabel>
            {t("settings.organization.sso.connect.idpEntityIdLabel")}
          </FieldLabel>
          <Input
            dir="ltr"
            onChange={(event) => onEdit({ issuer: event.target.value })}
            value={details.issuer}
          />
        </Field>
        <Field className="w-full">
          <FieldLabel>
            {t("settings.organization.sso.connect.idpSignInUrlLabel")}
          </FieldLabel>
          <Input
            dir="ltr"
            onChange={(event) => onEdit({ entryPoint: event.target.value })}
            type="url"
            value={details.entryPoint}
          />
        </Field>
        <Field className="w-full">
          <FieldLabel>
            {t("settings.organization.sso.connect.idpCertLabel")}
          </FieldLabel>
          <Textarea
            dir="ltr"
            onChange={(event) => onEdit({ cert: event.target.value })}
            placeholder="-----BEGIN CERTIFICATE-----"
            rows={4}
            value={details.cert}
          />
        </Field>
      </div>
    </CollapsiblePanel>
  );
};

/**
 * The other ways to give the metadata, as one row of links directly under
 * the field that takes it: they stay grouped there whatever loads below.
 */
const MetadataAlternatives = ({ children }: { children: ReactNode }) => (
  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
    {children}
  </div>
);

type SamlConnectStepProps = {
  kind: Exclude<SsoSetupKind, "oidc">;
  /** The draft id the identity provider was configured with. */
  providerId: string;
  /** The service-provider values built from that id. */
  serviceProviderUrls: SamlServiceProviderUrls;
  /** The organization's domains, for verifying one in place. */
  domains: readonly OrganizationSsoDomainSummary[];
  domainsTruncated: boolean;
  verifiedDomains: readonly string[];
  onChanged: () => Promise<void>;
  onSaved: (providerId: string) => Promise<void>;
};

/** Why no domain can be covered: none verified, or every one unticked. */
const domainBlocker = (
  verifiedDomains: readonly string[],
  covered: readonly string[],
): TranslationKey | null => {
  if (verifiedDomains.length === 0) {
    return "settings.organization.sso.connect.domainNotVerified";
  }
  return covered.length === 0
    ? "settings.organization.sso.connect.domainMissing"
    : null;
};

/** Why a SAML connection cannot be saved yet, if it cannot. */
const samlSaveBlocker = ({
  domains,
  draft,
  name,
  verifiedDomains,
}: {
  draft: SamlMetadataDraft;
  domains: readonly string[];
  verifiedDomains: readonly string[];
  name: string;
}): TranslationKey | null => {
  if (draft.importing !== null) {
    return "common.loading";
  }
  if (draft.replaceFailed) {
    return "settings.organization.sso.connect.metadataReplaceChoice";
  }
  if (!isCompleteSamlIdpDetails(draft.details)) {
    return "settings.organization.sso.connect.metadataMissing";
  }
  const domain = domainBlocker(verifiedDomains, domains);
  if (domain !== null) {
    return domain;
  }
  return name === "" ? "errors.apiCodes.validationRequired" : null;
};

/** Why an OIDC connection cannot be saved yet, if it cannot. */
const oidcSaveBlocker = ({
  domains,
  fields,
  verifiedDomains,
}: {
  /** The required fields' values. */
  fields: readonly string[];
  domains: readonly string[];
  verifiedDomains: readonly string[];
}): TranslationKey | null => {
  if (fields.some((value) => value === "")) {
    return "errors.apiCodes.validationRequired";
  }
  return domainBlocker(verifiedDomains, domains);
};

/**
 * The SAML guide's connect step: the identity provider's metadata from its
 * URL or an XML file (or typed in), the domains it covers, then saving the
 * provider under the draft id the guide handed out.
 */
export const SamlConnectStep = ({
  domains: organizationDomains,
  domainsTruncated,
  kind,
  onChanged,
  onSaved,
  providerId,
  serviceProviderUrls,
  verifiedDomains,
}: SamlConnectStepProps) => {
  const t = useTranslations();
  const formId = useId();
  const queryClient = useQueryClient();
  const source: MetadataSource = METADATA_SOURCE[kind];
  const [metadataUrl, setMetadataUrl] = useState("");
  const [draft, dispatch] = useReducer(
    samlMetadataDraftReducer,
    INITIAL_SAML_METADATA_DRAFT,
  );
  const { details } = draft;
  const importing = draft.importing !== null;
  const [displayName, setDisplayName] = useState("");
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const domains = coveredSsoDomains(verifiedDomains, excluded);
  const name = namedProvider(kind)?.name ?? displayName.trim();

  const importMetadataMutationFn = resourceMutation({
    mutation: "importSamlSsoMetadata",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      input,
    }: {
      input: ParseSamlMetadataBody;
      token: symbol;
    }) => await importSamlSsoMetadata(input),
  });
  // The callbacks read this render's draft: a pending mutation runs the
  // latest options, so a result an edit or a newer import superseded is
  // dropped without a toast.
  const importMetadataMutation = useMutation({
    mutationFn: importMetadataMutationFn,
    onSuccess: (parsed, { token }) => {
      const applies = samlImportApplies(draft, token);
      dispatch({
        type: "importSucceeded",
        token,
        details: {
          issuer: parsed.issuer,
          entryPoint: parsed.entryPoint,
          cert: parsed.cert,
        },
      });
      if (applies) {
        stellaToast.add({
          title: t("settings.organization.sso.connect.metadataImported"),
          type: "success",
        });
      }
    },
    onError: (error, { token }) => {
      const applies = samlImportApplies(draft, token);
      dispatch({ type: "importFailed", token });
      if (applies) {
        notifyUserError(error, t("errors.actionFailed"));
      }
    },
  });

  const startImport = (input: ParseSamlMetadataBody) => {
    const token = Symbol("saml-metadata-import");
    dispatch({ type: "importStarted", token });
    importMetadataMutation.mutate({ input, token });
  };

  const saveMutationFn = resourceMutation({
    mutation: "registerSamlSsoProvider",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async () =>
      await registerSamlSsoProvider({
        providerId,
        displayName: name,
        issuer: details.issuer.trim(),
        entryPoint: details.entryPoint.trim(),
        cert: details.cert.trim(),
        domains,
      }),
  });
  const saveMutation = useMutation({
    mutationFn: saveMutationFn,
    onSuccess: async () => {
      stellaToast.add({
        title: t("settings.organization.sso.connect.providerAdded"),
        type: "success",
      });
      await onSaved(providerId);
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  const pickMetadataFile = () => {
    openFilePicker({
      accept: ".xml,application/xml,text/xml",
      onPick: (files) => {
        const file = files.at(0);
        if (file === undefined) {
          return;
        }
        if (file.size > SAML_METADATA_MAX_BYTES) {
          const message = t(
            "settings.organization.sso.connect.metadataFileTooLarge",
          );
          notifyUserError(new APIError({ status: 400, message }), message);
          return;
        }
        // Reading the file is part of the import: Save waits for it too.
        const token = Symbol("saml-metadata-import");
        dispatch({ type: "importStarted", token });
        file
          .text()
          .then((xml) =>
            importMetadataMutation.mutate({
              input: { source: "xml", xml },
              token,
            }),
          )
          .catch((error: unknown) => {
            dispatch({ type: "importFailed", token });
            notifyUserError(error, t("errors.actionFailed"));
          });
      },
    });
  };

  const blockerKey = samlSaveBlocker({ draft, domains, name, verifiedDomains });
  const blocker = blockerKey === null ? null : t(blockerKey);

  const editDetails = (patch: Partial<SamlIdpDetails>) => {
    dispatch({ type: "edited", patch });
  };

  const uploadXml = (
    <Button
      disabled={importing}
      disabledReason={t("common.loading")}
      onClick={pickMetadataFile}
      size="inline"
      type="button"
      variant="link"
    >
      {t("settings.organization.sso.connect.uploadXmlInstead")}
    </Button>
  );

  // Saving closes this step, so nothing can be entered until it settles.
  const submission = useBlockingSubmission({
    onSubmit: async () =>
      await Result.tryPromise(async () => await saveMutation.mutateAsync()),
    validate: () => blocker === null,
  });

  return (
    <WizardStep
      blocker={submission.pending ? null : blocker}
      primary={
        <Button
          disabled={submission.pending || blocker !== null}
          disabledReason={blocker ?? t("common.saving")}
          form={formId}
          loading={submission.pending}
          type="submit"
        >
          {t("settings.organization.sso.wizard.saveAndContinue")}
        </Button>
      }
    >
      <GuideIntro messageKey={CONNECT_INTRO[kind]} />
      <SamlConnectionCheck
        kind={kind}
        providerId={providerId}
        urls={serviceProviderUrls}
      />
      <BlockingFields pending={submission.pending}>
        {/* The domains below verify through their own forms, so this form
          holds the provider's values only; Save submits it from the step's
          action row. */}
        <Form id={formId} onSubmit={submission.submit}>
          {kind === "saml" && (
            <Field className="w-full">
              <FieldLabel>{t("common.displayName")}</FieldLabel>
              <Input
                onChange={(event) => setDisplayName(event.target.value)}
                required
                value={displayName}
              />
            </Field>
          )}

          <Collapsible>
            <div className="flex flex-col gap-3">
              {source.type === "url" ? (
                <Field className="w-full">
                  <FieldLabel>
                    {source.label ??
                      t("settings.organization.sso.connect.metadataUrlLabel")}
                  </FieldLabel>
                  <div className="flex w-full flex-wrap gap-2">
                    {/* No URL constraint here: the import checks the address, and
                      a manual save must not depend on this field. */}
                    <Input
                      className="min-w-48 flex-1"
                      dir="ltr"
                      inputMode="url"
                      onChange={(event) => setMetadataUrl(event.target.value)}
                      value={metadataUrl}
                    />
                    <Button
                      disabled={importing || metadataUrl.trim() === ""}
                      disabledReason={
                        importing
                          ? t("common.loading")
                          : t("errors.apiCodes.validationRequired")
                      }
                      loading={importing}
                      onClick={() =>
                        startImport({
                          source: "url",
                          metadataUrl: metadataUrl.trim(),
                        })
                      }
                      type="button"
                      variant="outline"
                    >
                      {t("settings.organization.sso.connect.load")}
                    </Button>
                  </div>
                </Field>
              ) : (
                <div>
                  <Button
                    disabled={importing}
                    disabledReason={t("common.loading")}
                    loading={importing}
                    onClick={pickMetadataFile}
                    type="button"
                    variant="outline"
                  >
                    {t("settings.organization.sso.connect.uploadXml")}
                  </Button>
                </div>
              )}
              <MetadataAlternatives>
                {source.type === "url" && uploadXml}
                <ManualIdpTrigger />
              </MetadataAlternatives>
              <ManualIdpFields details={details} onEdit={editDetails} />
            </div>
          </Collapsible>

          {draft.imported && <ParsedMetadata details={details} />}

          {draft.replaceFailed && (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-foreground text-sm">
                {t("settings.organization.sso.connect.metadataReplaceChoice")}
              </p>
              <Button
                onClick={() => dispatch({ type: "keptPrevious" })}
                size="sm"
                type="button"
                variant="outline"
              >
                {t("settings.organization.sso.connect.keepPrevious")}
              </Button>
            </div>
          )}
        </Form>

        <DomainChoice
          domains={organizationDomains}
          domainsTruncated={domainsTruncated}
          excluded={excluded}
          onChanged={onChanged}
          onToggle={(domain, checked) =>
            setExcluded((current) => withExclusion(current, domain, checked))
          }
          verifiedDomains={verifiedDomains}
        />
      </BlockingFields>
    </WizardStep>
  );
};

type OidcConnectStepProps = {
  /** The organization's domains, for verifying one in place. */
  domains: readonly OrganizationSsoDomainSummary[];
  domainsTruncated: boolean;
  verifiedDomains: readonly string[];
  onChanged: () => Promise<void>;
  /** Called with the id the API gave the new provider. */
  onSaved: (providerId: string) => Promise<void>;
};

/**
 * The OIDC guide's connect step: the issuer (with a discovery test), the
 * client id and secret, and the domains, saved as a new provider.
 */
export const OidcConnectStep = ({
  domains: organizationDomains,
  domainsTruncated,
  onChanged,
  onSaved,
  verifiedDomains,
}: OidcConnectStepProps) => {
  const t = useTranslations();
  const formId = useId();
  const queryClient = useQueryClient();
  const [displayName, setDisplayName] = useState("");
  const [issuer, setIssuer] = useState("");
  const [photoIssuer, setPhotoIssuer] = useState<string | null>(null);
  const photoId = useId();
  const [discoveryEndpoint, setDiscoveryEndpoint] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [discoveryProbe, setDiscoveryProbe] = useState<{
    target: OidcDiscoveryTarget;
    result: TestOidcSsoProviderResponse;
  } | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const domains = coveredSsoDomains(verifiedDomains, excluded);
  const target = oidcDiscoveryTarget(issuer, discoveryEndpoint);
  const isMicrosoft = identifySsoBrand(target.issuer) === SSO_BRAND.microsoft;
  const importPhotos = isMicrosoft && photoIssuer === target.issuer;
  const discovery =
    target.discoveryEndpoint === ""
      ? {}
      : { discoveryEndpoint: target.discoveryEndpoint };
  /** The last test's result, only while it covers what the form holds. */
  const probed =
    discoveryProbe !== null &&
    sameOidcDiscoveryTarget(discoveryProbe.target, target)
      ? discoveryProbe.result
      : null;

  const testDiscoveryMutationFn = resourceMutation({
    mutation: "probeOidcSsoProvider",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (tested: OidcDiscoveryTarget) =>
      await probeOidcSsoProvider({
        issuer: tested.issuer,
        ...(tested.discoveryEndpoint === ""
          ? {}
          : { discoveryEndpoint: tested.discoveryEndpoint }),
      }),
  });
  // A pending mutation runs this render's callbacks, so a test of an
  // issuer or endpoint the form no longer holds reports nothing.
  const testDiscoveryMutation = useMutation({
    mutationFn: testDiscoveryMutationFn,
    onSuccess: (result, tested) => {
      if (!sameOidcDiscoveryTarget(tested, target)) {
        return;
      }
      setDiscoveryProbe({ target: tested, result });
      stellaToast.add({
        title: t("settings.organization.sso.connect.discoverySuccess"),
        type: "success",
      });
    },
    onError: (error, tested) => {
      if (!sameOidcDiscoveryTarget(tested, target)) {
        return;
      }
      setDiscoveryProbe(null);
      notifyUserError(
        error,
        t("settings.organization.sso.connect.discoveryFailed"),
      );
    },
  });

  const saveMutationFn = resourceMutation({
    mutation: "registerOidcSsoProvider",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async () =>
      await registerOidcSsoProvider({
        displayName: displayName.trim(),
        issuer: target.issuer,
        clientId: clientId.trim(),
        clientSecret,
        ...discovery,
        ...(importPhotos
          ? { scopes: [...DEFAULT_OIDC_SCOPES, GRAPH_USER_READ] }
          : {}),
        domains,
      }),
  });
  const saveMutation = useMutation({
    mutationFn: saveMutationFn,
    onSuccess: async (created) => {
      stellaToast.add({
        title: t("settings.organization.sso.connect.providerAdded"),
        type: "success",
      });
      await onSaved(created.providerId);
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  const blockerKey = oidcSaveBlocker({
    fields: [displayName.trim(), target.issuer, clientId.trim(), clientSecret],
    domains,
    verifiedDomains,
  });
  const blocker = blockerKey === null ? null : t(blockerKey);

  // Saving closes this step, so nothing can be entered until it settles.
  const submission = useBlockingSubmission({
    onSubmit: async () =>
      await Result.tryPromise(async () => await saveMutation.mutateAsync()),
    validate: () => blocker === null,
  });

  return (
    <WizardStep
      blocker={submission.pending ? null : blocker}
      primary={
        <Button
          disabled={submission.pending || blocker !== null}
          disabledReason={blocker ?? t("common.saving")}
          form={formId}
          loading={submission.pending}
          type="submit"
        >
          {t("settings.organization.sso.wizard.saveAndContinue")}
        </Button>
      }
    >
      <GuideIntro messageKey={CONNECT_INTRO.oidc} />
      <BlockingFields pending={submission.pending}>
        <Form id={formId} onSubmit={submission.submit}>
          <Field className="w-full">
            <FieldLabel>{t("common.displayName")}</FieldLabel>
            <Input
              onChange={(event) => setDisplayName(event.target.value)}
              required
              value={displayName}
            />
          </Field>
          <Field className="w-full">
            <FieldLabel>
              {t("settings.organization.sso.connect.issuerLabel")}
            </FieldLabel>
            <div className="flex w-full flex-wrap gap-2">
              <Input
                className="min-w-48 flex-1"
                dir="ltr"
                onChange={(event) => setIssuer(event.target.value)}
                required
                type="url"
                value={issuer}
              />
              <Button
                disabled={
                  testDiscoveryMutation.isPending || issuer.trim() === ""
                }
                disabledReason={
                  testDiscoveryMutation.isPending
                    ? t("common.loading")
                    : t("errors.apiCodes.validationRequired")
                }
                loading={testDiscoveryMutation.isPending}
                onClick={() => testDiscoveryMutation.mutate(target)}
                type="button"
                variant="outline"
              >
                {t("settings.organization.sso.connect.testDiscovery")}
              </Button>
            </div>
          </Field>
          {probed !== null && (
            <p className="text-success text-sm">
              {t("settings.organization.sso.connect.discoveryVerifiedDetail", {
                issuer: probed.issuer,
              })}
            </p>
          )}
          <Field className="w-full">
            <FieldLabel>
              {t("settings.organization.sso.connect.discoveryEndpointLabel")}
            </FieldLabel>
            <Input
              dir="ltr"
              onChange={(event) => setDiscoveryEndpoint(event.target.value)}
              placeholder="https://…/.well-known/openid-configuration"
              type="url"
              value={discoveryEndpoint}
            />
          </Field>
          <div className="grid w-full grid-cols-1 gap-4 sm:grid-cols-2">
            <Field className="w-full">
              <FieldLabel>
                {t("settings.organization.sso.connect.clientIdLabel")}
              </FieldLabel>
              <Input
                dir="ltr"
                onChange={(event) => setClientId(event.target.value)}
                required
                value={clientId}
              />
            </Field>
            <Field className="w-full">
              <FieldLabel>
                {t("settings.organization.sso.connect.clientSecretLabel")}
              </FieldLabel>
              <SecretInput
                autoComplete="new-password"
                onChange={(event) => setClientSecret(event.target.value)}
                required
                value={clientSecret}
              />
            </Field>
          </div>
          {isMicrosoft && (
            <div className="flex items-center gap-2">
              <Checkbox
                id={photoId}
                checked={importPhotos}
                onCheckedChange={(checked) =>
                  setPhotoIssuer(checked ? target.issuer : null)
                }
              />
              <Label htmlFor={photoId}>
                {t("settings.organization.sso.connect.importPhotos")}
              </Label>
            </div>
          )}
        </Form>
        <DomainChoice
          domains={organizationDomains}
          domainsTruncated={domainsTruncated}
          excluded={excluded}
          onChanged={onChanged}
          onToggle={(domain, checked) =>
            setExcluded((current) => withExclusion(current, domain, checked))
          }
          verifiedDomains={verifiedDomains}
        />
      </BlockingFields>
    </WizardStep>
  );
};
