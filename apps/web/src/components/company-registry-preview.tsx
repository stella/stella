import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  isBusinessRegistryCredentialSlug,
  isBusinessRegistryExplicitOnly,
} from "@stll/api-contract";
import type {
  AresCompany,
  AresTradeLicence,
} from "@stll/business-registries/ares";
import { getAresCourtName } from "@stll/business-registries/ares/court-names";
import { getAresLegalFormName } from "@stll/business-registries/ares/legal-forms";
import {
  getAresSourceName,
  parseAresSource,
} from "@stll/business-registries/ares/sources";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import { Button } from "@stll/ui/button";
import { ExternalLinkIcon } from "@stll/ui/icons";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
} from "@stll/ui/table";

import { registryDetailLabel } from "@/components/company-registry-labels";
import { parseRegistryCalendarDate } from "@/components/company-registry-preview.logic";
import {
  CompanyRegistryPreviewFrame,
  CompanyRegistryPreviewPending,
} from "@/components/company-registry-preview.pending";
import { CompanySpecification } from "@/components/company-specification";
import { RegistryCredentialSetup } from "@/components/registry-credential-setup";
import { isWithheldRegistryHolder } from "@/components/search-company-result.logic";
import type { RegistryHit } from "@/components/templates/registry-autofill";
import type { LookupRegistryOption } from "@/components/templates/registry-options";
import { businessRegistryQueryOptions } from "@/components/templates/registry-queries";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { CALENDAR_DATE_FORMAT } from "@/lib/relative-time";

type CompanyRegistryPreviewProps = {
  companyId: string;
  registry: LookupRegistryOption["slug"];
  initialSettingsVisibility?: "closed" | "open";
};

/** Full company record shared by global search and registry citations. */
export const CompanyRegistryPreview = ({
  companyId,
  registry,
  initialSettingsVisibility = "closed",
}: CompanyRegistryPreviewProps) => {
  const t = useTranslations();
  const organizationId = useAuthenticatedUser().activeOrganizationId;
  const explicit = isBusinessRegistryExplicitOnly(registry);
  const { data, error, isFetching, isPending, refetch } = useQuery({
    ...businessRegistryQueryOptions({
      organizationId,
      registry,
      query: companyId,
      ...(registry === "orsr"
        ? { purpose: "commercial-register-extract" }
        : {}),
    }),
    enabled: !explicit,
  });
  if (explicit && isPending && !isFetching) {
    return (
      <div className="p-6">
        <Button
          onClick={() => detached(refetch(), "company-registry-preview.open")}
          size="sm"
          variant="outline"
        >
          {t("common.open")} {registry.toUpperCase()}
        </Button>
      </div>
    );
  }
  if (isPending) {
    return <CompanyRegistryPreviewPending />;
  }

  if (data?.type === "name-search-not-found") {
    if (data.candidates.length === 0) {
      return (
        <p className="text-muted-foreground p-6 text-sm">
          {t("common.noResults")}
        </p>
      );
    }
    return (
      <div className="space-y-3 p-6">
        <p className="text-muted-foreground text-sm">
          {t("search.registryNameSearchNotFound")}
        </p>
        <ul className="space-y-2">
          {data.candidates.map((candidate) => (
            <li className="text-sm" key={candidate.id}>
              <bdi className="font-medium tabular-nums">{candidate.id}</bdi>
              <span className="text-muted-foreground">
                {" · "}
                {candidate.reason === "name-mismatch"
                  ? t("search.registryCandidateNameMismatch", {
                      officialName: candidate.officialName ?? candidate.id,
                    })
                  : t("search.registryCandidateNoOfficialRecord")}
              </span>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  if (data?.type === "name-search-unavailable") {
    return (
      <p className="text-muted-foreground p-6 text-sm">
        {t("common.noResults")}
      </p>
    );
  }

  const hit: RegistryHit | null =
    data?.type === "lookup"
      ? data.hit
      : (data?.hits.find((candidate) => candidate.id === companyId) ?? null);

  if (error) {
    if (
      APIError.is(error) &&
      error.code === "registry_configuration_required" &&
      isBusinessRegistryCredentialSlug(registry)
    ) {
      return (
        <RegistryCredentialSetup
          key={`${organizationId}:${registry}`}
          registry={registry}
          source={null}
        />
      );
    }
    return (
      <div className="flex min-h-48 flex-col items-center justify-center gap-3 p-6">
        <p className="text-muted-foreground text-center text-sm" role="alert">
          {userErrorFromThrown(error, t("common.somethingWentWrong"))}
        </p>
        <Button
          onClick={() => detached(refetch(), "company-registry-preview.retry")}
          size="sm"
          variant="outline"
        >
          {t("common.retry")}
        </Button>
      </div>
    );
  }

  if (hit === null) {
    return (
      <p className="text-muted-foreground p-6 text-sm">
        {t("common.noResults")}
      </p>
    );
  }

  return (
    <CompanyRegistryPreviewFrame className="overflow-y-auto overscroll-contain">
      <CompanyIdentity hit={hit} registry={registry} />
      <CompanySpecification
        companyId={hit.id}
        initialSettingsVisibility={initialSettingsVisibility}
        registry={registry}
      />
      {hit.details ? <RegistryDetails details={hit.details} /> : null}
    </CompanyRegistryPreviewFrame>
  );
};

const CompanyIdentity = ({
  hit,
  registry,
}: {
  hit: RegistryHit;
  registry: LookupRegistryOption["slug"];
}) => {
  const t = useTranslations();
  const sourceUrl = sanitizeHref(hit.registryUrl);
  const withheldHolder = isWithheldRegistryHolder(hit);
  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-lg font-semibold text-balance" dir="auto">
            {withheldHolder
              ? t("search.registryDetails.holderWithheld")
              : hit.name}
          </h2>
          <p className="text-muted-foreground text-sm tabular-nums">
            {t(identifierLabelKey(registry))}: <bdi>{hit.id}</bdi>
          </p>
        </div>
        {sourceUrl ? (
          <Button
            className="min-h-11 shrink-0"
            render={
              <a
                aria-label={t("common.source")}
                href={sanitizeHref(sourceUrl)}
                rel="noopener noreferrer"
                target="_blank"
              />
            }
            size="sm"
            variant="link"
          >
            <ExternalLinkIcon className="size-3.5" />
            {t("common.source")}
          </Button>
        ) : null}
      </div>
      {hit.address?.textAddress ? (
        <p className="text-sm leading-6 select-text" dir="auto">
          {hit.address.textAddress}
        </p>
      ) : null}
    </section>
  );
};

const identifierLabelKey = (registry: LookupRegistryOption["slug"]) => {
  if (registry === "ares") {
    return "contacts.create.icoPlaceholder" as const;
  }
  return registry === "eru"
    ? ("search.registryDetails.licenceNumber" as const)
    : ("contacts.fields.registrationNumber" as const);
};

type RegistryDetailsValue = NonNullable<RegistryHit["details"]>;

const REGISTRY_DATE_FIELDS = {
  asOf: true,
  authorisedOn: true,
  ceasedAt: true,
  ceasedOn: true,
  closedAt: true,
  createdAt: true,
  dataUpdatedAt: true,
  dateDissolved: true,
  dateEstablished: true,
  dateOfCessation: true,
  dateOfCreation: true,
  dateRegistered: true,
  deletedAt: true,
  dissolvedAt: true,
  effectiveFrom: true,
  endedAt: true,
  establishedAt: true,
  endsOn: true,
  filingDate: true,
  from: true,
  lastChangeDate: true,
  lastEntryAt: true,
  lastFilingDate: true,
  lastMadeUpTo: true,
  nextDue: true,
  nextMadeUpTo: true,
  openedAt: true,
  registeredAt: true,
  reportDate: true,
  requestDate: true,
  setupDate: true,
  since: true,
  startedOn: true,
  startsOn: true,
  terminatedAt: true,
  to: true,
  validFrom: true,
  validTo: true,
} as const;

const getRegistryRecord = (details: RegistryDetailsValue) => {
  switch (details.registry) {
    case "ares":
    case "companies-house":
    case "edgar":
    case "gcis":
    case "orsr":
    case "prh":
    case "recherche-entreprises":
      return details.company;
    case "brreg":
    case "krs":
    case "rpo":
      return details.entity;
    case "denue":
      return details.establishment;
    case "eru":
      return details.licence;
    case "vies":
      return details.validation;
    default: {
      details satisfies never;
      return panic("Unhandled business registry details");
    }
  }
};

const RegistryDetails = ({ details }: { details: RegistryDetailsValue }) => {
  const t = useTranslations();
  const entries = registryDetailEntries(getRegistryRecord(details)).filter(
    ([key, value]) =>
      value !== null &&
      value !== "" &&
      key !== "name" &&
      key !== "registryUrl" &&
      key !== "vrEnrichmentStatus" &&
      !["activityCode", "czNace", "industryCodes", "sic", "sicCodes"].includes(
        key,
      ) &&
      !(
        details.registry === "ares" &&
        (key === "statutoryBodies" || key === "actingClause" || key === "rzp")
      ) &&
      // The identity header shows the licence number, holder and source.
      !(
        details.registry === "eru" &&
        (key === "licenceNumber" || key === "holder" || key === "source_url")
      ),
  );
  const enrichmentUnavailable =
    details.registry === "ares" &&
    details.company.vrEnrichmentStatus === "unavailable";

  return (
    <section className="space-y-4">
      <h3 className="text-sm font-medium">{t("common.details")}</h3>
      {enrichmentUnavailable ? (
        <p className="text-muted-foreground text-sm" role="status">
          {t("search.registryDetails.enrichmentUnavailable")}
        </p>
      ) : null}
      {details.registry === "eru" ? (
        <p className="text-muted-foreground text-sm">
          {t("search.registryDetails.informationalExtract")}
        </p>
      ) : null}
      {details.registry === "eru" &&
      details.licence.holder.status === "published" &&
      details.licence.holder.ico ? (
        <p className="text-sm tabular-nums">
          <RegistryDetailLabel registry="eru" detailKey="ico" />:{" "}
          <bdi>{details.licence.holder.ico}</bdi>
        </p>
      ) : null}
      <Table className="table-fixed">
        <TableBody>
          {entries.map(([key, value]) => (
            <TableRow className="hover:bg-transparent" key={key}>
              <TableHead
                scope="row"
                className="h-auto w-2/5 px-0 py-3 pe-4 align-baseline text-xs leading-5 font-normal wrap-break-word whitespace-normal"
              >
                <RegistryDetailLabel
                  registry={details.registry}
                  detailKey={key}
                />
              </TableHead>
              <TableCell className="px-0 py-3 align-baseline text-sm leading-5 wrap-break-word whitespace-normal select-text">
                {details.registry === "orsr" &&
                key === "courtFile" &&
                details.company.courtFile ? (
                  <div className="space-y-1">
                    <bdi className="block">
                      {details.company.courtFile.section}{" "}
                      {details.company.courtFile.insertNumber}/
                      {details.company.courtFile.court}
                    </bdi>
                    {details.company.courtFile.courtName ? (
                      <bdi className="text-muted-foreground block">
                        {details.company.courtFile.courtName}
                      </bdi>
                    ) : null}
                  </div>
                ) : (
                  <RegistryDetailValue
                    registry={details.registry}
                    detailKey={key}
                    value={value}
                  />
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {details.registry === "ares" ? (
        <>
          <AresGovernance company={details.company} />
          <AresTradeRegister rzp={details.company.rzp} />
        </>
      ) : null}
    </section>
  );
};

const AresGovernance = ({ company }: { company: AresCompany }) => (
  <div className="space-y-6">
    {company.actingClause ? (
      <section className="space-y-2">
        <h3 className="text-sm font-medium">
          <RegistryDetailLabel registry="ares" detailKey="actingClause" />
        </h3>
        <p
          className="text-sm leading-6 whitespace-pre-line select-text"
          dir="auto"
        >
          {company.actingClause}
        </p>
      </section>
    ) : null}
    {company.statutoryBodies.length > 0 ? (
      <section className="space-y-4">
        <h3 className="text-sm font-medium">
          <RegistryDetailLabel registry="ares" detailKey="statutoryBodies" />
        </h3>
        {company.statutoryBodies.map((body) => (
          <div className="space-y-2" key={body.organName}>
            <h4
              className="text-muted-foreground text-xs font-medium"
              dir="auto"
            >
              {body.organName}
            </h4>
            <ul className="divide-y">
              {body.members.map((member) => (
                <li
                  className="space-y-1 py-3 first:pt-0"
                  key={JSON.stringify(member)}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
                    <span className="font-medium" dir="auto">
                      {member.name}
                    </span>
                    {member.role ? (
                      <span className="text-muted-foreground" dir="auto">
                        {member.role}
                      </span>
                    ) : null}
                  </div>
                  {member.address ? (
                    <p className="text-sm leading-6" dir="auto">
                      {member.address}
                    </p>
                  ) : null}
                  {member.since ? (
                    <p className="text-muted-foreground text-xs leading-5">
                      <RegistryDetailLabel registry="ares" detailKey="since" />:{" "}
                      <RegistryDetailValue
                        registry="ares"
                        detailKey="since"
                        value={member.since}
                      />
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>
    ) : null}
  </div>
);

// Register vocabulary, like DETAIL_LABELS: stays Czech in every UI language.
const ARES_LICENCE_STATUS_LABELS = {
  active: "Aktivní",
  ended: "Zaniklá",
  interrupted: "Přerušená",
  pending: "Dosud nevzniklá",
  suspended: "Pozastavená",
  unknown: "Neznámý stav",
} satisfies Record<AresTradeLicence["status"], string>;

const AresTradeRegister = ({ rzp }: { rzp: AresCompany["rzp"] }) => {
  const t = useTranslations();
  if (rzp.status === "not_requested") {
    return null;
  }

  const licences = new Map(
    rzp.status === "complete"
      ? rzp.licences.map((licence) => [JSON.stringify(licence), licence])
      : [],
  );
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">
        <RegistryDetailLabel registry="ares" detailKey="rzp" />
      </h3>
      {licences.size > 0 ? (
        <Accordion hiddenUntilFound={false}>
          {[...licences].map(([key, { subject, status, ...fields }]) => (
            <AccordionItem value={key} key={key}>
              <AccordionTrigger
                size="sm"
                trailing={ARES_LICENCE_STATUS_LABELS[status]}
              >
                <bdi>{subject ?? t("search.registryDetails.tradeLicence")}</bdi>
              </AccordionTrigger>
              <AccordionPanel size="sm">
                <RegistryDetailValue
                  registry="ares"
                  detailKey="licences"
                  value={fields}
                />
              </AccordionPanel>
            </AccordionItem>
          ))}
        </Accordion>
      ) : (
        <p className="text-muted-foreground text-sm" role="status">
          {rzp.status === "unavailable"
            ? t("search.registryDetails.tradeRegisterUnavailable")
            : t("search.registryDetails.tradeLicencesAbsent")}
        </p>
      )}
    </section>
  );
};

const RegistryDetailValue = ({
  value,
  detailKey,
  registry,
}: {
  value: unknown;
  detailKey: string;
  registry: LookupRegistryOption["slug"];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  if (typeof value === "string") {
    if (registry === "ares" && detailKey === "court") {
      return <bdi>{getAresCourtName(value)}</bdi>;
    }
    if (registry === "ares" && detailKey === "legalForm") {
      return <bdi>{getAresLegalFormName(value) ?? value}</bdi>;
    }
    if (registry === "ares" && detailKey === "source") {
      const source = parseAresSource(value);
      return <bdi>{source ? getAresSourceName(source) : value}</bdi>;
    }
    const date = Object.hasOwn(REGISTRY_DATE_FIELDS, detailKey)
      ? parseRegistryCalendarDate(value)
      : null;
    if (date) {
      return (
        <time dateTime={value}>
          {format.dateTime(date, CALENDAR_DATE_FORMAT)}
        </time>
      );
    }
    return <bdi>{value}</bdi>;
  }
  if (typeof value === "number") {
    return format.number(value, {
      useGrouping: false,
      maximumSignificantDigits: 21,
    });
  }
  if (typeof value === "boolean") {
    return value
      ? t("caseLaw.research.answers.yes")
      : t("caseLaw.research.answers.no");
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return <>—</>;
    }
    return (
      <ul className="flex flex-wrap gap-x-3 gap-y-2">
        {value.map((item: unknown) => (
          <li className="min-w-0 has-[table]:w-full" key={JSON.stringify(item)}>
            <RegistryDetailValue
              registry={registry}
              detailKey={detailKey}
              value={item}
            />
          </li>
        ))}
      </ul>
    );
  }
  if (typeof value !== "object" || value === null) {
    return <>—</>;
  }
  return (
    <Table className="table-fixed">
      <TableBody>
        {registryDetailEntries(value).map(([key, child]) =>
          child === null ||
          child === "" ||
          (Array.isArray(child) && child.length === 0) ? null : (
            <TableRow className="border-0 hover:bg-transparent" key={key}>
              <TableHead
                scope="row"
                className="h-auto w-2/5 px-0 py-1 pe-2 align-baseline text-xs leading-5 font-normal wrap-break-word whitespace-normal"
              >
                <RegistryDetailLabel registry={registry} detailKey={key} />
              </TableHead>
              <TableCell className="px-0 py-1 align-baseline leading-5 wrap-break-word whitespace-normal">
                <RegistryDetailValue
                  registry={registry}
                  detailKey={key}
                  value={child}
                />
              </TableCell>
            </TableRow>
          ),
        )}
      </TableBody>
    </Table>
  );
};

const RegistryDetailLabel = ({
  detailKey,
  registry,
}: {
  detailKey: string;
  registry: RegistryDetailsValue["registry"];
}) => <bdi>{registryDetailLabel({ registry, key: detailKey })}</bdi>;

const registryDetailEntries = (value: object): [string, unknown][] =>
  Object.entries(value);
