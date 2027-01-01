import { useId, useState } from "react";
import type { ReactNode } from "react";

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
import { Heading } from "@stll/ui/heading";
import { LeavesAppMark } from "@stll/ui/leaves-app-mark";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
} from "@stll/ui/table";
import { cn } from "@stll/ui/utils";

import {
  companyRecordHit,
  companyRecordQueryOptions,
} from "@/components/company-record-query";
import {
  registerFieldTerms,
  REGISTRY_ID_FIELDS,
  registryDetailLabel,
  registryTermKey,
} from "@/components/company-registry-labels";
import {
  emptyAresRegisters,
  parseRegistryCalendarDate,
  registryAddressOf,
  registryFacts,
} from "@/components/company-registry-preview.logic";
import type { RegistryAddress } from "@/components/company-registry-preview.logic";
import {
  CompanyRecordName,
  CompanyRegistryPreviewFrame,
  CompanyRegistryPreviewPending,
} from "@/components/company-registry-preview.pending";
import type { CompanyRecordPlacement } from "@/components/company-registry-preview.pending";
import { CompanySpecification } from "@/components/company-specification";
import { RegistryCredentialSetup } from "@/components/registry-credential-setup";
import type { RegistryHit } from "@/components/templates/registry-autofill";
import type { LookupRegistryOption } from "@/components/templates/registry-options";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { CALENDAR_DATE_FORMAT } from "@/lib/relative-time";

type CompanyRegistryPreviewProps = {
  companyId: string;
  registry: LookupRegistryOption["slug"];
  placement?: CompanyRecordPlacement | undefined;
};

/** Full company record shared by global search and registry citations. */
export const CompanyRegistryPreview = ({
  companyId,
  registry,
  placement = "panel",
}: CompanyRegistryPreviewProps) => {
  const t = useTranslations();
  const organizationId = useAuthenticatedUser().activeOrganizationId;
  const explicit = isBusinessRegistryExplicitOnly(registry);
  const { data, error, isFetching, isPending, refetch } = useQuery({
    ...companyRecordQueryOptions({ companyId, organizationId, registry }),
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
    return <CompanyRegistryPreviewPending placement={placement} />;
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

  const hit = companyRecordHit(data, companyId);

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
    <CompanyRegistryPreviewFrame
      className={cn(
        "overflow-y-auto overscroll-contain",
        placement === "page" && "px-4 py-6 sm:p-10",
      )}
    >
      <CompanyIdentity hit={hit} placement={placement} />
      <CompanySpecification
        page={placement === "page"}
        companyId={hit.id}
        registry={registry}
      />
      <CompanyFacts page={placement === "page"} hit={hit} registry={registry} />
    </CompanyRegistryPreviewFrame>
  );
};

/** Who the company is, and its own page in the register. */
const CompanyIdentity = ({
  hit,
  placement,
}: {
  hit: RegistryHit;
  placement: CompanyRecordPlacement;
}) => (
  <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
    <div className="min-w-0">
      <CompanyRecordName placement={placement}>{hit.name}</CompanyRecordName>
    </div>
    {placement === "panel" && <RegisterLink hit={hit} />}
  </div>
);
const RegisterLink = ({ hit }: { hit: RegistryHit }) => {
  const t = useTranslations();
  const sourceUrl = sanitizeHref(hit.registryUrl);
  return (
    <>
      {" "}
      {sourceUrl ? (
        <Button
          className="shrink-0"
          render={
            <a
              aria-label={t("search.registryDetails.openInRegister")}
              href={sanitizeHref(sourceUrl)}
              rel="noopener noreferrer"
              target="_blank"
            />
          }
          size="sm"
          variant="ghost"
        >
          <LeavesAppMark />
          {t("search.registryDetails.openInRegister")}
        </Button>
      ) : null}
    </>
  );
};
/** The number the list leads with, by the app's term or its register's own. */
const RegistryIdLabel = ({
  registry,
}: {
  registry: LookupRegistryOption["slug"];
}) => {
  const t = useTranslations();
  if (registry === "ares") {
    return t("contacts.create.icoPlaceholder");
  }
  if (registry === "eru") {
    return t("search.registryDetails.licenceNumber");
  }
  return (
    <RegistryDetailLabel
      detailKey={REGISTRY_ID_FIELDS[registry]}
      registry={registry}
    />
  );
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
  effectiveDate: true,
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
    case "gleif":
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
    case "us-fdic":
      return details.institution;
    case "vies":
      return details.validation;
    default: {
      details satisfies never;
      return panic("Unhandled business registry details");
    }
  }
};

/** Fields a record holds that the page states elsewhere or never shows. */
const isShownElsewhere = (details: RegistryDetailsValue, key: string) => {
  if (details.registry === "ares") {
    return ["actingClause", "rzp", "statutoryBodies"].includes(key);
  }
  return (
    details.registry === "eru" &&
    ["holder", "licenceNumber", "source_url"].includes(key)
  );
};

const HIDDEN_DETAIL_KEYS: ReadonlySet<string> = new Set([
  "activityCode",
  "czNace",
  "industryCodes",
  "name",
  "registryUrl",
  "sic",
  "sicCodes",
  "vrEnrichmentStatus",
]);

/** What the register says about the company: one list, each fact once. */
const CompanyFacts = ({
  page,
  hit,
  registry,
}: {
  page: boolean;
  hit: RegistryHit;
  registry: LookupRegistryOption["slug"];
}) => {
  const t = useTranslations();
  const { details } = hit;
  const { address, emptyKeys, facts } = registryFacts({
    entries: details
      ? registryDetailEntries(getRegistryRecord(details)).filter(
          ([key]) =>
            !HIDDEN_DETAIL_KEYS.has(key) && !isShownElsewhere(details, key),
        )
      : [],
    id: hit.id,
    idField: REGISTRY_ID_FIELDS[registry],
    textAddress: hit.address?.textAddress ?? null,
  });
  return (
    <section className="space-y-4">
      {page && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
          <Heading level={2} variant="section">
            {t("search.registryDetails.companyDetails")}
          </Heading>
          <RegisterLink hit={hit} />
        </div>
      )}
      <Table aria-label={t("common.details")} className="table-fixed">
        <TableBody>
          <FactRow label={<RegistryIdLabel registry={registry} />}>
            <bdi className="tabular-nums">{hit.id}</bdi>
          </FactRow>
          {details?.registry === "eru" && details.licence.holder.ico ? (
            <FactRow
              label={<RegistryDetailLabel registry="eru" detailKey="ico" />}
            >
              <bdi className="tabular-nums">{details.licence.holder.ico}</bdi>
            </FactRow>
          ) : null}
          {address === null ? null : (
            <FactRow label={t("common.anonymizationLabels.address")}>
              <bdi>{address}</bdi>
            </FactRow>
          )}
          {details
            ? facts.map(([key, value]) => (
                <FactRow
                  key={key}
                  label={
                    <RegistryDetailLabel
                      registry={details.registry}
                      detailKey={key}
                    />
                  }
                >
                  <FactValue detailKey={key} details={details} value={value} />
                </FactRow>
              ))
            : null}
        </TableBody>
      </Table>
      {details ? (
        <RegistryNotes details={details} emptyKeys={emptyKeys} />
      ) : null}
      {details?.registry === "ares" ? (
        <>
          <AresGovernance company={details.company} />
          <AresTradeRegister rzp={details.company.rzp} />
        </>
      ) : null}
    </section>
  );
};

const FactRow = ({
  children,
  label,
}: {
  children: ReactNode;
  label: ReactNode;
}) => (
  <TableRow className="hover:bg-transparent">
    <TableHead
      scope="row"
      className="h-auto w-32 px-0 py-2.5 pe-4 align-baseline text-sm leading-5 font-normal wrap-break-word whitespace-normal sm:w-48"
    >
      {label}
    </TableHead>
    <TableCell className="px-0 py-2.5 align-baseline text-sm leading-5 wrap-break-word whitespace-normal select-text">
      {children}
    </TableCell>
  </TableRow>
);

const FactValue = ({
  detailKey,
  details,
  value,
}: {
  detailKey: string;
  details: RegistryDetailsValue;
  value: unknown;
}) => {
  const t = useTranslations();
  const terms = registerFieldTerms(details.registry, detailKey);
  if (terms) {
    const { mapping, language } = terms;
    if (mapping.kind === "legalForm" && typeof value === "string") {
      const name = Object.hasOwn(mapping.names, value)
        ? mapping.names[value]
        : undefined;
      return <bdi lang={language}>{name ?? value}</bdi>;
    }
    const code =
      typeof value === "object" && value !== null && "type" in value
        ? value.type
        : value;
    if (mapping.kind === "status" && typeof code === "string") {
      const key = Object.hasOwn(mapping.keys, code)
        ? mapping.keys[code]
        : undefined;
      return <bdi>{key ? t(key) : code}</bdi>;
    }
  }
  if (
    details.registry === "orsr" &&
    detailKey === "courtFile" &&
    details.company.courtFile
  ) {
    const { court, courtName, insertNumber, section } =
      details.company.courtFile;
    return (
      <div className="space-y-1">
        <bdi className="block">
          {section} {insertNumber}/{court}
        </bdi>
        {courtName ? (
          <bdi className="text-muted-foreground block">{courtName}</bdi>
        ) : null}
      </div>
    );
  }
  return (
    <RegistryDetailValue
      registry={details.registry}
      detailKey={detailKey}
      value={value}
    />
  );
};

/** What the register could not say or does not hold, in quiet lines. */
const RegistryNotes = ({
  details,
  emptyKeys,
}: {
  details: RegistryDetailsValue;
  emptyKeys: readonly string[];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const labelOf = useRegistryDetailLabel();
  const ares = details.registry === "ares" ? details.company : null;
  const empty = [
    ...emptyKeys,
    ...(ares === null ? [] : emptyAresRegisters(ares)),
  ].map((key) => labelOf({ registry: details.registry, key }));
  return (
    <div className="text-muted-foreground space-y-1 text-sm empty:hidden">
      {ares?.vrEnrichmentStatus === "unavailable" ? (
        <p role="status">{t("search.registryDetails.enrichmentUnavailable")}</p>
      ) : null}
      {ares?.rzp.status === "unavailable" ? (
        <p role="status">
          {t("search.registryDetails.tradeRegisterUnavailable")}
        </p>
      ) : null}
      {details.registry === "eru" ? (
        <p>{t("search.registryDetails.informationalExtract")}</p>
      ) : null}
      {empty.length > 0 ? (
        <p>
          {t("search.registryDetails.nothingListed", {
            registers: format.list(empty),
          })}
        </p>
      ) : null}
    </div>
  );
};

/** An address on one line; the parts the register splits it into open under
 *  it when asked for. */
const RegistryAddressValue = ({
  address,
  registry,
}: {
  address: RegistryAddress;
  registry: LookupRegistryOption["slug"];
}) => {
  const t = useTranslations();
  const partsId = useId();
  const [showsParts, setShowsParts] = useState(false);
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        {/* The line wraps on the page's side, whichever way its own words run. */}
        <span className="min-w-0">
          <bdi>{address.line}</bdi>
        </span>
        {Object.keys(address.parts).length > 0 ? (
          <Button
            aria-controls={partsId}
            aria-expanded={showsParts}
            onClick={() => setShowsParts(!showsParts)}
            size="inline"
            variant="muted"
          >
            {t(
              showsParts
                ? "search.registryDetails.hideAddressParts"
                : "search.registryDetails.showAddressParts",
            )}
          </Button>
        ) : null}
      </div>
      <div hidden={!showsParts} id={partsId}>
        <RegistryDetailTable registry={registry} value={address.parts} />
      </div>
    </div>
  );
};

const AresGovernance = ({ company }: { company: AresCompany }) => (
  <div className="space-y-6">
    {company.actingClause ? (
      <section className="space-y-2">
        <Heading level={3} variant="label">
          <RegistryDetailLabel registry="ares" detailKey="actingClause" />
        </Heading>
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
        <Heading level={3} variant="label">
          <RegistryDetailLabel registry="ares" detailKey="statutoryBodies" />
        </Heading>
        {company.statutoryBodies.map((body) => (
          <div className="space-y-2" key={body.organName}>
            <Heading level={4} tone="muted" variant="note" dir="auto">
              {body.organName}
            </Heading>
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
  if (rzp.status !== "complete" || rzp.licences.length === 0) {
    return null;
  }

  const licences = new Map(
    rzp.licences.map((licence) => [JSON.stringify(licence), licence]),
  );
  return (
    <section className="space-y-2">
      <Heading level={3} variant="label">
        <RegistryDetailLabel registry="ares" detailKey="rzp" />
      </Heading>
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
  const address = registryAddressOf(value);
  return address === null ? (
    <RegistryDetailTable registry={registry} value={value} />
  ) : (
    <RegistryAddressValue address={address} registry={registry} />
  );
};

/** A field made of fields: its own labels and values, those that hold
 *  something. */
const RegistryDetailTable = ({
  registry,
  value,
}: {
  registry: LookupRegistryOption["slug"];
  value: object;
}) => (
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

/** A field's label: the app's term where it has one, else the register's own
 *  title. */
const useRegistryDetailLabel = () => {
  const t = useTranslations();
  return (field: {
    key: string;
    registry: RegistryDetailsValue["registry"];
  }) => {
    const termKey = registryTermKey(field);
    return termKey === null ? registryDetailLabel(field) : t(termKey);
  };
};

const RegistryDetailLabel = ({
  detailKey,
  registry,
}: {
  detailKey: string;
  registry: RegistryDetailsValue["registry"];
}) => (
  <bdi lang={registerFieldTerms(registry, detailKey)?.language}>
    {useRegistryDetailLabel()({ registry, key: detailKey })}
  </bdi>
);

const registryDetailEntries = (value: object): [string, unknown][] =>
  Object.entries(value);
