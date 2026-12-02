import { encodeRegistryComponent } from "../shared/encode-registry-component.js";
import { isRecord } from "../shared/guards.js";
import { buildAuthHeader, COMPANIES_HOUSE_BASE } from "./request.js";
import { normalizeCompanyNumber } from "./validation.js";

export type CompaniesHousePage<T> = {
  items: T[];
  total: number;
};

type Resource = {
  path: string;
  totalField: "total_results" | "total_count";
};

const OFFICERS = { path: "officers", totalField: "total_results" } as const;
const PSC = {
  path: "persons-with-significant-control",
  totalField: "total_results",
} as const;
const PSC_STATEMENTS = {
  path: "persons-with-significant-control-statements",
  totalField: "total_results",
} as const;
const CHARGES = { path: "charges", totalField: "total_count" } as const;

export const COMPANIES_HOUSE_SECTION_PAGE_SIZE = 50;

const stringValue = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

const nonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const parsePage = <T>(
  resource: Resource,
  payload: unknown,
  offset: number,
  parseItem: (item: Record<string, unknown>) => T | null,
): CompaniesHousePage<T> | null => {
  if (!isRecord(payload)) {
    return null;
  }
  const total = payload[resource.totalField];
  if (
    !nonNegativeInteger(total) ||
    (payload["start_index"] !== undefined && payload["start_index"] !== offset)
  ) {
    return null;
  }
  const rows: unknown = payload["items"];
  if (total === 0 && offset === 0 && rows === undefined) {
    return { items: [], total };
  }
  if (
    !Array.isArray(rows) ||
    rows.length > COMPANIES_HOUSE_SECTION_PAGE_SIZE ||
    offset + rows.length > total ||
    (rows.length === 0 && offset !== total)
  ) {
    return null;
  }
  const items: T[] = [];
  for (const row of rows) {
    const item = isRecord(row) ? parseItem(row) : null;
    if (item === null) {
      return null;
    }
    items.push(item);
  }
  return { items, total };
};

type SectionPage<Path extends string, Item> = {
  path: Path;
  parse: (payload: unknown, offset: number) => CompaniesHousePage<Item> | null;
};

type Officer = {
  name: string;
  role: string;
  appointedOn: string | null;
  appointedBefore: string | null;
  resignedOn: string | null;
};

type ReportedControlStatus = "active" | "ceased" | "unknown";

type ReportedControl = {
  kind: string;
  name: string | null;
  status: ReportedControlStatus;
  naturesOfControl: string[];
  notifiedOn: string | null;
  ceasedOn: string | null;
};

type PscStatement = {
  statement: string;
  linkedPscName: string | null;
  notifiedOn: string | null;
  ceasedOn: string | null;
  withdrawalReason: string | null;
};

type Charge = {
  chargeNumber: number;
  chargeCode: string | null;
  status: string;
  createdOn: string | null;
  deliveredOn: string | null;
  satisfiedOn: string | null;
};

export const companiesHouseOfficersPage: SectionPage<
  typeof OFFICERS.path,
  Officer
> = {
  path: OFFICERS.path,
  parse: (payload: unknown, offset: number) =>
    parsePage(OFFICERS, payload, offset, (row) => {
      const name = stringValue(row["name"]);
      const role = stringValue(row["officer_role"]);
      return name && role
        ? {
            name,
            role,
            appointedOn: stringValue(row["appointed_on"]),
            appointedBefore: stringValue(row["appointed_before"]),
            resignedOn: stringValue(row["resigned_on"]),
          }
        : null;
    }),
};

export const companiesHousePscPage: SectionPage<
  typeof PSC.path,
  ReportedControl
> = {
  path: PSC.path,
  parse: (payload: unknown, offset: number) =>
    parsePage(PSC, payload, offset, (row) => {
      const kind = stringValue(row["kind"]);
      const protectedIdentity =
        kind === "super-secure-person-with-significant-control" ||
        kind === "super-secure-beneficial-owner";
      const name = protectedIdentity ? null : stringValue(row["name"]);
      const control = row["natures_of_control"];
      const ceased = row["ceased"];
      if (
        !kind ||
        (!name && !protectedIdentity) ||
        (ceased !== undefined && typeof ceased !== "boolean") ||
        (control !== undefined &&
          (!Array.isArray(control) ||
            !control.every((code): code is string => typeof code === "string")))
      ) {
        return null;
      }
      const ceasedOn = stringValue(row["ceased_on"]);
      const currentStatus: "active" | "unknown" =
        protectedIdentity && ceased === undefined ? "unknown" : "active";
      const status: ReportedControlStatus =
        ceased === true || ceasedOn !== null ? "ceased" : currentStatus;
      return {
        kind,
        name,
        status,
        naturesOfControl: control ?? [],
        notifiedOn: stringValue(row["notified_on"]),
        ceasedOn,
      };
    }),
};

export const companiesHousePscStatementsPage: SectionPage<
  typeof PSC_STATEMENTS.path,
  PscStatement
> = {
  path: PSC_STATEMENTS.path,
  parse: (payload: unknown, offset: number) =>
    parsePage(PSC_STATEMENTS, payload, offset, (row) => {
      const statement = stringValue(row["statement"]);
      return statement
        ? {
            statement,
            linkedPscName: stringValue(row["linked_psc_name"]),
            notifiedOn: stringValue(row["notified_on"]),
            ceasedOn: stringValue(row["ceased_on"]),
            withdrawalReason: stringValue(
              row["restrictions_notice_withdrawal_reason"],
            ),
          }
        : null;
    }),
};

export const companiesHouseChargesPage: SectionPage<
  typeof CHARGES.path,
  Charge
> = {
  path: CHARGES.path,
  parse: (payload: unknown, offset: number) =>
    parsePage(CHARGES, payload, offset, (row) => {
      const status = stringValue(row["status"]);
      const chargeNumber = row["charge_number"];
      if (!status || !nonNegativeInteger(chargeNumber)) {
        return null;
      }
      return {
        chargeNumber,
        chargeCode: stringValue(row["charge_code"]),
        status,
        createdOn: stringValue(row["created_on"]),
        deliveredOn: stringValue(row["delivered_on"]),
        satisfiedOn: stringValue(row["satisfied_on"]),
      };
    }),
};

type SectionPath =
  | typeof OFFICERS.path
  | typeof PSC.path
  | typeof PSC_STATEMENTS.path
  | typeof CHARGES.path;

export const buildCompaniesHouseSectionRequest = ({
  companyNumber,
  path,
  offset,
  apiKey,
}: {
  companyNumber: string;
  path: SectionPath;
  offset: number;
  apiKey: string;
}): {
  url: string;
  headers: { Authorization: string; Accept: "application/json" };
} => {
  const number = encodeRegistryComponent(normalizeCompanyNumber(companyNumber));
  const params = new URLSearchParams({
    items_per_page: String(COMPANIES_HOUSE_SECTION_PAGE_SIZE),
    start_index: String(offset),
  });
  return {
    url: `${COMPANIES_HOUSE_BASE}/company/${number}/${path}?${params}`,
    headers: {
      Authorization: buildAuthHeader(apiKey),
      Accept: "application/json",
    },
  };
};
