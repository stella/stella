import { panic, Result } from "better-result";
import { SaxesParser } from "saxes";

import { createEventLoopSlicer } from "@stll/concurrency/event-loop";
import { ZipArchive } from "@stll/docx-core/zip";
import { sha256Hex } from "@stll/sha256/bun";
import { normalizeUnicode } from "@stll/text-normalize";

const EXPORT_ORIGIN = "https://report.financnasprava.sk";
const PUBLICATION_DATE = "DatumAktualizacieZoznamu";
const ITEM = "ITEM";
const MAX_XML_BYTES = 240_000_000;
const XML_SLICE_BYTES = 32 * 1024;
const MAX_FIELD_LENGTH = 1024;

export const SK_TAX_EXPORTS = {
  vat: {
    url: `${EXPORT_ORIGIN}/ds_dphs.zip`,
    name: "VAT registration list",
    path: "ds_dphs.xml",
    root: "ZoznamSubjektovRegistrovanychkDPH",
    container: "DS_DPHS",
    fields: ["ICO", "IC_DPH", "DRUH_REG_DPH", "DATUM_REG", "PLAT_DPH_OD"],
    identityFields: ["ICO", "IC_DPH"],
  },
  vatCancellation: {
    url: `${EXPORT_ORIGIN}/ds_dphz.zip`,
    name: "VAT registration cancellation grounds list",
    path: "ds_dphz.xml",
    root: "ZoznamPlatitelovDPHsDovodomNaZrusenieRegistracie",
    container: "DS_DPHZ",
    fields: ["ICO", "IC_DPH", "DAT_ZVEREJNENIA", "ROK_PORUSENIA"],
    identityFields: ["ICO", "IC_DPH"],
  },
  reliability: {
    url: `${EXPORT_ORIGIN}/ds_iz_ran.zip`,
    name: "Tax reliability index",
    path: "ds_iz_ran.xml",
    root: "ZoznamSubjektovsIDS",
    container: "DS_IZ_RAN",
    fields: ["ICO", "IDS"],
    identityFields: ["ICO", "DIC"],
  },
  arrears: {
    url: `${EXPORT_ORIGIN}/ds_dsdd.zip`,
    name: "Tax arrears list",
    path: "ds_dsdd.xml",
    root: "ZoznamDanovychDlznikov",
    container: "DS_DSDD",
    fields: ["NAZOV_SUBJEKTU", "ULICA_CISLO", "PSC", "CIASTKA"],
    identityFields: ["NAZOV_SUBJEKTU"],
  },
} as const;

export type SkTaxExport = keyof typeof SK_TAX_EXPORTS;

export type SkTaxFact =
  | {
      type: "vat";
      registrationType: string;
      registeredOn: string | null;
      payerSince: string | null;
    }
  | {
      type: "vat-cancellation";
      publishedOn: string | null;
      groundsYear: string | null;
    }
  | { type: "reliability"; grade: string }
  | { type: "arrears"; amountEur: string };

export type SkTaxSnapshot = {
  asOf: string;
  /** Null means the matching row was invalid or the publisher repeated its key. */
  rows: ReadonlyMap<string, SkTaxFact | null>;
  vatRegistrationKeys: ReadonlyMap<string, string>;
};

type SkTaxSnapshotFailure = "aborted" | "invalid-snapshot";
type ReadSkTaxSnapshot = Result<SkTaxSnapshot, SkTaxSnapshotFailure>;

const invalidSnapshot = () => "invalid-snapshot" as const;

const normalizedIdentityField = (field: string | null): string =>
  normalizeUnicode(field ?? "", "NFC")
    .trim()
    .replaceAll(/\s+/gu, " ")
    .toLowerCase();

export const skTaxArrearsKey = ({
  name,
  street,
  postalCode,
}: {
  name: string | null;
  street: string | null;
  postalCode: string | null;
}): string | null => {
  const subject = normalizedIdentityField(name);
  const seat = normalizedIdentityField(street);
  const zip = (postalCode ?? "").replaceAll(/\s/gu, "");
  // The arrears list carries no IČO. Require all seat fields and retain only
  // an exact composite match key, which excludes names and addresses from output.
  if (!subject || !seat || !/^\d{5}$/u.test(zip)) {
    return null;
  }
  return sha256Hex(JSON.stringify([subject, seat, zip]));
};

// Only internal matching keys are carried over from the VAT identifier.
export const skTaxVatKey = (value: string): string | null =>
  /^SK\d{10}$/u.test(value) ? `vat:${sha256Hex(value)}` : null;

const sourceDate = (raw: string, separator: "" | ".") => {
  const pattern =
    separator === ""
      ? /^(\d{2})(\d{2})(\d{4})$/u
      : /^(\d{2})\.(\d{2})\.(\d{4})$/u;
  const match = pattern.exec(raw);
  if (!match) {
    return null;
  }
  const [, day = "", month = "", year = ""] = match;
  const iso = `${year}-${month}-${day}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(iso)
    ? null
    : iso;
};

const projectFact = (
  source: SkTaxExport,
  read: (field: string) => string,
): SkTaxFact | null => {
  switch (source) {
    case "vat": {
      const registrationType = read("DRUH_REG_DPH");
      const registered = read("DATUM_REG");
      const payer = read("PLAT_DPH_OD");
      const registeredOn = sourceDate(registered, ".");
      const payerSince = sourceDate(payer, ".");
      return registrationType &&
        (!registered || registeredOn) &&
        (!payer || payerSince)
        ? { type: "vat", registrationType, registeredOn, payerSince }
        : null;
    }
    case "vatCancellation": {
      const published = read("DAT_ZVEREJNENIA");
      const year = read("ROK_PORUSENIA");
      const publishedOn = sourceDate(published, ".");
      const groundsYear = year || null;
      return (!published || publishedOn) && (!year || /^\d{4}$/u.test(year))
        ? { type: "vat-cancellation", publishedOn, groundsYear }
        : null;
    }
    case "reliability": {
      const grade = read("IDS");
      return grade ? { type: "reliability", grade } : null;
    }
    case "arrears": {
      const amountEur = read("CIASTKA");
      return /^\d{1,15}\.\d{2}$/u.test(amountEur)
        ? { type: "arrears", amountEur }
        : null;
    }
    default: {
      source satisfies never;
      return panic("Unhandled Slovak tax export");
    }
  }
};

const readSnapshotXml = async (
  source: SkTaxExport,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<ReadSkTaxSnapshot> => {
  const spec = SK_TAX_EXPORTS[source];
  const fields = new Set<string>(spec.fields);
  const identityFields = new Set<string>(spec.identityFields);
  const parser = new SaxesParser();
  const rows = new Map<string, SkTaxFact | null>();
  const vatRegistrationKeys = new Map<string, string>();
  const row = new Map<string, string>();
  const metadata = new Map<string, string>();
  let depth = 0;
  // SAX callbacks mutate these flags between writes.
  const state = { invalid: false, containerSeen: false };
  let inContainer = false;
  let rowIdentitySeen = false;
  let capture: string | null = null;
  let value = "";

  const fail = () => {
    state.invalid = true;
  };

  parser.on("doctype", fail);
  parser.on("error", fail);
  parser.on("opentag", ({ name }) => {
    depth += 1;
    if (depth === 1) {
      state.invalid ||= name !== spec.root;
    } else if (depth === 2) {
      if (name === spec.container) {
        state.invalid ||= state.containerSeen;
        state.containerSeen = true;
        inContainer = true;
      } else if (
        name === PUBLICATION_DATE ||
        (source === "reliability" &&
          (name === "Licencia" || name === "PopisLicencie"))
      ) {
        state.invalid ||= metadata.has(name);
        capture = name;
      } else {
        fail();
      }
    } else if (depth === 3) {
      state.invalid ||= !inContainer || name !== ITEM;
    } else if (depth === 4 && inContainer) {
      rowIdentitySeen ||= identityFields.has(name);
      if (fields.has(name)) {
        state.invalid ||= row.has(name);
        capture = name;
      }
    } else {
      fail();
    }
  });
  const consumeText = (text: string) => {
    if (capture !== null) {
      if (value.length + text.length > MAX_FIELD_LENGTH) {
        fail();
      } else {
        value += text;
      }
    } else if (depth < 4 && text.trim()) {
      fail();
    }
  };
  parser.on("text", consumeText);
  parser.on("cdata", consumeText);
  parser.on("closetag", () => {
    if (depth === 4 || (depth === 2 && capture !== null)) {
      if (capture !== null) {
        (depth === 4 ? row : metadata).set(capture, value.trim());
      }
      capture = null;
      value = "";
    } else if (depth === 3) {
      state.invalid ||= !rowIdentitySeen;
      const read = (field: string) => row.get(field) ?? "";
      const ico = read("ICO");
      let key = /^\d{8}$/u.test(ico) ? ico : null;
      if (source === "arrears") {
        key = skTaxArrearsKey({
          name: read("NAZOV_SUBJEKTU"),
          street: read("ULICA_CISLO"),
          postalCode: read("PSC"),
        });
      }
      const fact = projectFact(source, read);
      const vatKey = skTaxVatKey(read("IC_DPH"));
      // The cancellation list can omit the IČO even when a VAT ID is present.
      if (source === "vatCancellation") {
        if (vatKey !== null) {
          rows.set(vatKey, rows.has(vatKey) ? null : fact);
        } else if (key === null) {
          fail();
        }
      }
      if (key !== null) {
        rows.set(key, rows.has(key) ? null : fact);
        if (source === "vat" && vatKey !== null) {
          vatRegistrationKeys.set(key, vatKey);
        }
      }
      row.clear();
      rowIdentitySeen = false;
    } else if (depth === 2) {
      inContainer = false;
    }
    depth -= 1;
  });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const yieldToEventLoop = createEventLoopSlicer();
  for (let offset = 0; offset < bytes.length; offset += XML_SLICE_BYTES) {
    if (signal.aborted) {
      return Result.err("aborted");
    }
    if (state.invalid) {
      return Result.err(invalidSnapshot());
    }
    const written = Result.try({
      try: () =>
        parser.write(
          decoder.decode(bytes.subarray(offset, offset + XML_SLICE_BYTES), {
            stream: true,
          }),
        ),
      // Decoder or SAX errors can carry source-controlled XML fragments.
      catch: invalidSnapshot,
    });
    if (written.isErr()) {
      return Result.err(written.error);
    }
    await yieldToEventLoop();
  }
  if (signal.aborted) {
    return Result.err("aborted");
  }
  const finished = Result.try({
    try: () => parser.write(decoder.decode()).close(),
    catch: invalidSnapshot,
  });
  if (finished.isErr()) {
    return Result.err(finished.error);
  }
  const asOf = sourceDate(metadata.get(PUBLICATION_DATE) ?? "", "");
  if (
    state.invalid ||
    !state.containerSeen ||
    asOf === null ||
    (source === "reliability" && metadata.get("Licencia") !== "CC0")
  ) {
    return Result.err(invalidSnapshot());
  }
  return Result.ok({ asOf, rows, vatRegistrationKeys });
};

export const parseSkTaxSnapshot = async (
  source: SkTaxExport,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<ReadSkTaxSnapshot> => {
  const aborted = () => signal.aborted;
  if (aborted()) {
    return Result.err("aborted");
  }
  const member = await Result.tryPromise({
    try: async () => {
      const archive = await ZipArchive.read(bytes, {
        limits: {
          maxEntries: 2,
          maxEntryBytes: MAX_XML_BYTES,
          maxTotalBytes: MAX_XML_BYTES,
        },
      });
      const entry = archive.entry(SK_TAX_EXPORTS[source].path);
      return entry && !aborted() ? await entry.bytes() : undefined;
    },
    // ZIP errors can carry source-controlled names.
    catch: invalidSnapshot,
  });
  if (aborted()) {
    return Result.err("aborted");
  }
  if (member.isErr()) {
    return Result.err(member.error);
  }
  if (member.value === undefined) {
    return Result.err(invalidSnapshot());
  }
  return await readSnapshotXml(source, member.value, signal);
};
