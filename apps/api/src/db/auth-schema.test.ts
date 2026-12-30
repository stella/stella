import { oauthProvider as betterAuthOAuthProvider } from "@better-auth/oauth-provider";
import { twoFactor as betterAuthTwoFactor } from "better-auth/plugins";
import { describe, expect, test } from "bun:test";
import { getColumns, SQL } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import type { AnyPgTable } from "drizzle-orm/pg-core";

import {
  BETTER_AUTH_CORE_SCHEMA,
  BILLING_ACCESS_MEMBER_FIELDS,
  compareBetterAuthSchema,
} from "@stll/auth-model";
import type {
  BetterAuthFieldContract,
  BetterAuthFieldReference,
  BetterAuthFieldType,
  BetterAuthIndexContract,
  BetterAuthModelContract,
} from "@stll/auth-model";

import {
  account,
  AUTH_USER_STELLA_SELECT_COLUMN_NAMES,
  AUTH_USER_STELLA_SELECT_COLUMNS,
  authSchema,
  invitation,
  jwks,
  member,
  organization,
  session,
  twoFactor,
  user,
  verification,
} from "@/api/db/auth-schema";
import {
  AUTH_DATABASE_ADAPTER_OPTIONS,
  AUTH_DATABASE_ID_OPTIONS,
  AUTH_SESSION_STORAGE_OPTIONS,
  AUTH_VERIFICATION_STORAGE_OPTIONS,
} from "@/api/lib/auth-adapter-options";
import { SESSION_LIFETIME_FIELDS } from "@/api/lib/auth/session-lifetime";
import {
  SSO_ACCOUNT_FIELDS,
  SSO_SESSION_FIELDS,
} from "@/api/lib/auth/sso-sign-in";
import { AUTH_USER_ADDITIONAL_FIELDS } from "@/api/lib/auth/user-additional-fields";
import { emailColumnFold } from "@/api/lib/email/normalized-email";

const PRODUCT_AUTH_MODEL_NAMES = [
  "twoFactor",
  "jwks",
  "apikey",
  "oauthClient",
  "oauthClientAssertion",
  "oauthClientResource",
  "oauthAccessToken",
  "oauthRefreshToken",
  "oauthResource",
  "oauthConsent",
  "scimConnectionBinding",
  "scimGroup",
  "scimGroupMember",
  "scimIdentityTombstone",
  "scimManagedConnection",
  "scimManagedConnectionEvent",
  "scimManagedCredential",
  "scimProjectionGrant",
  "scimSubject",
  "scimUser",
  "ssoProvider",
] as const;

const OAUTH_PROVIDER_MODEL_TABLES = [
  [
    "oauthClient",
    authSchema.oauthClient,
    ["public", "type", "registrationOrigin", "metadataValidatedAt"],
  ],
  ["oauthResource", authSchema.oauthResource, []],
  ["oauthClientResource", authSchema.oauthClientResource, []],
  ["oauthRefreshToken", authSchema.oauthRefreshToken, []],
  ["oauthAccessToken", authSchema.oauthAccessToken, []],
  [
    "oauthConsent",
    authSchema.oauthConsent,
    ["grantingSessionId", "independentAt"],
  ],
  ["oauthClientAssertion", authSchema.oauthClientAssertion, []],
] as const;

const CORE_AUTH_MODEL_NAMES: readonly string[] = Object.keys(
  BETTER_AUTH_CORE_SCHEMA,
);

const normalizeDateStorage = (
  storage: BetterAuthFieldContract["database"]["storage"] | undefined,
): "timestamp-with-time-zone" => {
  if (storage !== "timestamp-with-time-zone") {
    throw new Error(`Unsupported auth date storage: ${String(storage)}`);
  }
  return storage;
};

const normalizeIdGeneration = (
  databaseOptions: Readonly<Record<string, unknown>>,
): "application-string" => {
  if ("generateId" in databaseOptions) {
    throw new Error("Auth IDs must use Better Auth's string generator");
  }
  return "application-string";
};

const normalizeDatabaseStorage = (
  enabled: boolean,
  name: string,
): "database" => {
  if (!enabled) {
    throw new Error(`${name} must use database storage`);
  }
  return "database";
};

const databaseColumnType = (
  type: BetterAuthFieldType,
): BetterAuthFieldContract["database"]["columnType"] => {
  if (type === "date") {
    return "timestamptz";
  }
  if (type === "boolean") {
    return "boolean";
  }
  return "text";
};

type HostFieldOptions = {
  databaseDefault?: BetterAuthFieldContract["database"]["default"];
  databaseNotNull?: boolean;
  databaseReference?: BetterAuthFieldReference;
  default?: BetterAuthFieldContract["logical"]["default"];
  input?: BetterAuthFieldContract["logical"]["input"];
  required?: boolean;
  returned?: boolean;
};

type HostFieldDatabaseOptions = Pick<
  HostFieldOptions,
  "databaseDefault" | "databaseNotNull" | "databaseReference"
>;

const hostField = (
  name: string,
  type: BetterAuthFieldType,
  {
    databaseDefault = { kind: "none" },
    databaseNotNull = false,
    databaseReference,
    default: fieldDefault = { kind: "none" },
    input = "allowed",
    required = false,
    returned = true,
  }: HostFieldOptions = {},
): BetterAuthFieldContract => ({
  database: {
    columnName: name.replaceAll(
      /[A-Z]/gu,
      (letter) => `_${letter.toLowerCase()}`,
    ),
    columnType: databaseColumnType(type),
    default: databaseDefault,
    notNull: databaseNotNull,
    onUpdate: false,
    precision: null,
    reference: databaseReference ?? null,
    storage: type === "date" ? "timestamp-with-time-zone" : null,
    unique: false,
  },
  logical: {
    default: fieldDefault,
    indexed: false,
    input,
    onUpdate: false,
    reference: null,
    required,
    returned,
    sortable: false,
    type,
    unique: false,
  },
});

const normalizeColumnType = (
  columnType: string,
): BetterAuthFieldContract["database"]["columnType"] => {
  if (columnType === "PgBoolean") {
    return "boolean";
  }
  if (columnType === "PgTimestamp") {
    return "timestamptz";
  }
  if (columnType === "PgText") {
    return "text";
  }
  throw new Error(`Unsupported core auth column type: ${columnType}`);
};

const normalizeDefault = (
  value: unknown,
): BetterAuthFieldContract["database"]["default"] => {
  if (value === undefined) {
    return { kind: "none" };
  }
  if (
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return { kind: "literal", value };
  }
  return { kind: "runtime" };
};

type RuntimeFieldConfig = {
  defaultValue?: unknown;
  index?: boolean;
  input?: boolean;
  onUpdate?: unknown;
  references?: unknown;
  required?: boolean;
  returned?: boolean;
  sortable?: boolean;
  type: string;
  unique?: boolean;
};

const normalizeRuntimeFieldType = (type: string): BetterAuthFieldType => {
  if (type === "boolean" || type === "date" || type === "string") {
    return type;
  }
  throw new Error(`Unsupported host auth field type: ${type}`);
};

const normalizeRuntimeFields = (
  fields: Readonly<Record<string, RuntimeFieldConfig>>,
  databaseOptions: Record<string, HostFieldDatabaseOptions> = {},
): Record<string, BetterAuthFieldContract> => {
  const result: Record<string, BetterAuthFieldContract> = {};
  for (const [name, config] of Object.entries(fields)) {
    if (config.references !== undefined) {
      throw new Error(`Unsupported host auth field reference: ${name}`);
    }
    const contract = hostField(
      name,
      normalizeRuntimeFieldType(config.type),
      databaseOptions[name],
    );
    result[name] = {
      ...contract,
      logical: {
        default: normalizeDefault(config.defaultValue),
        indexed: config.index ?? false,
        input: config.input === false ? "server-managed" : "allowed",
        onUpdate: config.onUpdate !== undefined,
        reference: null,
        required: config.required ?? false,
        returned: config.returned !== false,
        sortable: config.sortable ?? false,
        type: normalizeRuntimeFieldType(config.type),
        unique: config.unique ?? false,
      },
    };
  }
  return result;
};

const TWO_FACTOR_ENABLED_FIELD = betterAuthTwoFactor({
  issuer: "Stella",
}).schema.user.fields.twoFactorEnabled;

const HOST_USER_FIELDS = {
  ...normalizeRuntimeFields(
    {
      ...AUTH_USER_ADDITIONAL_FIELDS,
      twoFactorEnabled: TWO_FACTOR_ENABLED_FIELD,
    },
    {
      checkCitationsWhileWriting: {
        databaseDefault: { kind: "literal", value: true },
        databaseNotNull: true,
      },
      memoryInAnswers: {
        databaseDefault: { kind: "literal", value: true },
        databaseNotNull: true,
      },
      timezoneId: {
        databaseDefault: { kind: "literal", value: "UTC" },
        databaseNotNull: true,
      },
      twoFactorEnabled: {
        databaseDefault: { kind: "literal", value: false },
        databaseNotNull: true,
      },
    },
  ),
  accessPauseId: hostField("accessPauseId", "string", {
    input: "server-managed",
    returned: false,
  }),
  deletedAt: hostField("deletedAt", "date", {
    input: "server-managed",
    returned: false,
  }),
  emailUndeliverableAddress: hostField("emailUndeliverableAddress", "string", {
    input: "server-managed",
    returned: false,
  }),
  emailUndeliverableReason: hostField("emailUndeliverableReason", "string", {
    input: "server-managed",
    returned: false,
  }),
  emailUndeliverableAt: hostField("emailUndeliverableAt", "date", {
    input: "server-managed",
    returned: false,
  }),
  notificationOverrides: hostField("notificationOverrides", "string", {
    input: "server-managed",
    returned: false,
  }),
};

const HOST_SESSION_FIELDS = normalizeRuntimeFields(
  { ...SESSION_LIFETIME_FIELDS, ...SSO_SESSION_FIELDS },
  {
    originConsentId: {
      databaseReference: {
        field: "id",
        model: "oauthConsent",
        onDelete: "cascade",
      },
    },
    refreshMode: {
      databaseDefault: {
        kind: "literal",
        value: SESSION_LIFETIME_FIELDS.refreshMode.defaultValue,
      },
      databaseNotNull: true,
    },
  },
);

const HOST_MEMBER_FIELDS = {
  ...normalizeRuntimeFields(BILLING_ACCESS_MEMBER_FIELDS, {
    billingAccess: {
      databaseDefault: { kind: "literal", value: false },
      databaseNotNull: true,
    },
  }),
  lastActiveWorkspaceId: hostField("lastActiveWorkspaceId", "string", {
    input: "server-managed",
    returned: false,
  }),
  // Read and written by the AI client policy on the owner connection only;
  // no Better Auth endpoint takes or returns it.
  aiClientAccess: hostField("aiClientAccess", "boolean", {
    databaseDefault: { kind: "literal", value: false },
    databaseNotNull: true,
    input: "server-managed",
    returned: false,
  }),
} as const;

// Better Auth declared `issuer` from 1.7.0 to 1.7.2 and retracted it in 1.7.3.
// The column is retained, nullable, for one release after the bump so a
// reversal stays available; from here it is the host's, not the library's.
const HOST_ACCOUNT_FIELDS = {
  issuer: hostField("issuer", "string", {
    input: "server-managed",
    returned: false,
  }),
  ...normalizeRuntimeFields(SSO_ACCOUNT_FIELDS),
};

const referenceTo = (tableName: string): BetterAuthFieldReference => {
  if (tableName === "oauth_consent") {
    return { field: "id", model: "oauthConsent", onDelete: "cascade" };
  }
  if (tableName === "organization" || tableName === "user") {
    return { field: "id", model: tableName, onDelete: "cascade" };
  }
  throw new Error(`Unsupported core auth reference: ${tableName}`);
};

type NormalizeModelOptions = {
  expectedFields: Record<string, BetterAuthFieldContract>;
  modelName: string;
  table: AnyPgTable;
};

const normalizeModel = ({
  expectedFields,
  modelName,
  table,
}: NormalizeModelOptions) => {
  const columns = getColumns(table);
  const config = getTableConfig(table);
  const logicalNameByColumn = new Map(
    Object.entries(columns).map(([logicalName, column]) => [
      column.name,
      logicalName,
    ]),
  );
  const referencesByColumn = new Map<string, BetterAuthFieldReference>();
  for (const foreignKey of config.foreignKeys) {
    const reference = foreignKey.reference();
    if (
      reference.columns.length !== 1 ||
      reference.foreignColumns.length !== 1
    ) {
      throw new Error(`Composite auth foreign key on ${modelName}`);
    }
    const sourceColumn = reference.columns.at(0);
    const targetColumn = reference.foreignColumns.at(0);
    if (!sourceColumn || !targetColumn || targetColumn.name !== "id") {
      throw new Error(`Unexpected auth foreign key shape on ${modelName}`);
    }
    if (foreignKey.onDelete !== "cascade") {
      throw new Error(`Non-cascading auth foreign key on ${modelName}`);
    }
    referencesByColumn.set(
      sourceColumn.name,
      referenceTo(getTableConfig(reference.foreignTable).name),
    );
  }

  const fields: Record<string, BetterAuthFieldContract> = {};
  for (const [logicalName, column] of Object.entries(columns)) {
    const expected = expectedFields[logicalName];
    if (!expected) {
      throw new Error(`Undeclared auth field ${modelName}.${logicalName}`);
    }
    const columnType = normalizeColumnType(column.columnType);
    const storage =
      columnType === "timestamptz" &&
      "withTimezone" in column &&
      column.withTimezone
        ? "timestamp-with-time-zone"
        : null;
    fields[logicalName] = {
      database: {
        columnName: column.name,
        columnType,
        default: normalizeDefault(column.default),
        notNull: column.notNull,
        onUpdate: column.onUpdateFn !== undefined,
        precision:
          "precision" in column && typeof column.precision === "number"
            ? column.precision
            : null,
        reference: referencesByColumn.get(column.name) ?? null,
        storage,
        unique: column.isUnique,
      },
      logical: expected.logical,
    };
  }

  const dialect = new PgDialect();
  const indexes: BetterAuthIndexContract[] = config.indexes.map((index) => ({
    fields: index.config.columns.map((column) => {
      // A host expression index (the folded address lookups compare) is
      // named by its SQL; the contract names only columns, so it can only
      // match a host extension that spells the same expression.
      if (!("name" in column)) {
        if (column instanceof SQL) {
          return dialect.sqlToQuery(column).sql;
        }
        throw new Error(`Unnamed indexed column on ${modelName}`);
      }
      const logicalName = logicalNameByColumn.get(column.name);
      if (!logicalName) {
        throw new Error(
          `Unknown indexed column ${column.name} on ${modelName}`,
        );
      }
      return logicalName;
    }),
    predicate: index.config.where
      ? dialect.sqlToQuery(index.config.where).sql
      : null,
    unique: index.config.unique,
  }));

  return {
    fields,
    indexes,
    primaryKey: Object.entries(columns)
      .filter(([, column]) => column.primary)
      .map(([logicalName]) => logicalName),
    tableName: config.name,
  } satisfies BetterAuthModelContract;
};

const PRODUCT_MODEL_PLACEHOLDER = {
  fields: {},
  indexes: [],
  primaryKey: ["id"],
  tableName: "extension",
} satisfies BetterAuthModelContract;

describe("auth schema", () => {
  test("covers every Better Auth 1.7 OAuth-provider model and field", () => {
    const dependencySchema = betterAuthOAuthProvider({
      consentPage: "/oauth-ui/consent",
      loginPage: "/oauth-ui/auth",
    }).schema;

    expect(Object.keys(dependencySchema).toSorted()).toEqual(
      OAUTH_PROVIDER_MODEL_TABLES.map(([model]) => model).toSorted(),
    );
    for (const [model, table, hostColumns] of OAUTH_PROVIDER_MODEL_TABLES) {
      const dependencyFields = Object.keys(dependencySchema[model].fields);
      const hostFields = Object.keys(getColumns(table)).filter(
        (field) => !hostColumns.some((hostColumn) => hostColumn === field),
      );
      expect(hostFields.toSorted(), model).toEqual(
        ["id", ...dependencyFields].toSorted(),
      );
    }
  });

  test("normalized Better Auth core matches the shared contract", () => {
    expect(
      Object.keys(authSchema)
        .filter((modelName) => !CORE_AUTH_MODEL_NAMES.includes(modelName))
        .toSorted(),
    ).toEqual(PRODUCT_AUTH_MODEL_NAMES.toSorted());

    const models: Record<string, BetterAuthModelContract> = {
      user: normalizeModel({
        expectedFields: {
          ...BETTER_AUTH_CORE_SCHEMA.user.fields,
          ...HOST_USER_FIELDS,
        },
        modelName: "user",
        table: user,
      }),
      session: normalizeModel({
        expectedFields: {
          ...BETTER_AUTH_CORE_SCHEMA.session.fields,
          ...HOST_SESSION_FIELDS,
        },
        modelName: "session",
        table: session,
      }),
      account: normalizeModel({
        expectedFields: {
          ...BETTER_AUTH_CORE_SCHEMA.account.fields,
          ...HOST_ACCOUNT_FIELDS,
        },
        modelName: "account",
        table: account,
      }),
      verification: normalizeModel({
        expectedFields: BETTER_AUTH_CORE_SCHEMA.verification.fields,
        modelName: "verification",
        table: verification,
      }),
      organization: normalizeModel({
        expectedFields: BETTER_AUTH_CORE_SCHEMA.organization.fields,
        modelName: "organization",
        table: organization,
      }),
      member: normalizeModel({
        expectedFields: {
          ...BETTER_AUTH_CORE_SCHEMA.member.fields,
          ...HOST_MEMBER_FIELDS,
        },
        modelName: "member",
        table: member,
      }),
      invitation: normalizeModel({
        expectedFields: BETTER_AUTH_CORE_SCHEMA.invitation.fields,
        modelName: "invitation",
        table: invitation,
      }),
    };
    for (const modelName of PRODUCT_AUTH_MODEL_NAMES) {
      models[modelName] = PRODUCT_MODEL_PLACEHOLDER;
    }

    expect(AUTH_DATABASE_ADAPTER_OPTIONS.schema).toBe(authSchema);

    const result = compareBetterAuthSchema(
      {
        adapter: {
          camelCase: AUTH_DATABASE_ADAPTER_OPTIONS.camelCase,
          dateStorage: normalizeDateStorage(
            models["user"]?.fields["createdAt"]?.database.storage,
          ),
          idGeneration: normalizeIdGeneration(AUTH_DATABASE_ID_OPTIONS),
          modelNames: {
            user: getTableConfig(user).name,
            session: getTableConfig(session).name,
            account: getTableConfig(account).name,
            verification: getTableConfig(verification).name,
            organization: getTableConfig(organization).name,
            member: getTableConfig(member).name,
            invitation: getTableConfig(invitation).name,
          },
          provider: AUTH_DATABASE_ADAPTER_OPTIONS.provider,
          sessionStorage: normalizeDatabaseStorage(
            AUTH_SESSION_STORAGE_OPTIONS.storeSessionInDatabase,
            "Session",
          ),
          transaction: AUTH_DATABASE_ADAPTER_OPTIONS.transaction,
          usePlural: AUTH_DATABASE_ADAPTER_OPTIONS.usePlural,
          verificationStorage: normalizeDatabaseStorage(
            AUTH_VERIFICATION_STORAGE_OPTIONS.storeInDatabase,
            "Verification",
          ),
        },
        models,
      },
      {
        fields: {
          session: HOST_SESSION_FIELDS,
          account: HOST_ACCOUNT_FIELDS,
          user: HOST_USER_FIELDS,
          member: HOST_MEMBER_FIELDS,
        },
        indexes: {
          session: [
            { fields: ["priorTokenHash"], predicate: null, unique: true },
            { fields: ["originConsentId"], predicate: null, unique: false },
          ],
          account: [
            {
              fields: ["providerId"],
              predicate: `"account"."provider_id" = 'credential'`,
              unique: true,
            },
            // The identity key, host-owned since 1.7.3 stopped declaring one.
            {
              fields: ["providerId", "accountId"],
              predicate: null,
              unique: true,
            },
          ],
          user: [
            {
              fields: ["createdAt", "id"],
              predicate: null,
              unique: false,
            },
            // Account lookups by address compare the folded column.
            {
              fields: [
                new PgDialect().sqlToQuery(emailColumnFold(user.email)).sql,
              ],
              predicate: null,
              unique: false,
            },
          ],
          member: [
            {
              fields: ["lastActiveWorkspaceId"],
              predicate: null,
              unique: false,
            },
          ],
          // Bounds the expired-row sweep.
          verification: [
            { fields: ["expiresAt"], predicate: null, unique: false },
          ],
        },
        models: PRODUCT_AUTH_MODEL_NAMES,
      },
    );

    expect(result).toEqual({ status: "compatible" });
  });

  test("jwks includes the columns Better Auth's jwt plugin writes", () => {
    expect(Object.keys(getColumns(jwks)).toSorted()).toEqual([
      "alg",
      "createdAt",
      "crv",
      "expiresAt",
      "id",
      "privateKey",
      "publicKey",
    ]);
  });

  // Locks the table in sync with node_modules/better-auth/dist/plugins/
  // two-factor/schema.mjs: 1.6.23 writes `failedVerificationCount` and
  // `lockedUntil` in its verification path (account lockout is on by default).
  test("twoFactor includes the columns Better Auth's two-factor plugin writes", () => {
    expect(Object.keys(getColumns(twoFactor)).toSorted()).toEqual([
      "backupCodes",
      "failedVerificationCount",
      "id",
      "lockedUntil",
      "secret",
      "userId",
      "verified",
    ]);
  });

  test("stella user grants account for every Better Auth user column", () => {
    const schemaColumnNamesByField: Record<string, string> = Object.fromEntries(
      Object.entries(getColumns(user)).map(([field, column]) => [
        field,
        column.name,
      ]),
    );
    const expectedColumnNames: string[] = [
      ...AUTH_USER_STELLA_SELECT_COLUMN_NAMES,
    ].toSorted();

    expect(schemaColumnNamesByField).toEqual(AUTH_USER_STELLA_SELECT_COLUMNS);
    expect(Object.values(schemaColumnNamesByField).toSorted()).toEqual(
      expectedColumnNames,
    );
  });
});

describe("two_factor user_id uniqueness (enable-race guard)", () => {
  // Better Auth's `/two-factor/enable` deletes-then-inserts a row per user
  // non-atomically, so two enable requests racing can both insert. A UNIQUE
  // index on user_id is the structural guard that serializes enrollment: the
  // losing insert fails instead of leaving duplicate secrets. Assert the
  // schema declares that uniqueness (the migration mirrors it).
  test("user_id carries a unique index, not a plain one", () => {
    const userIdIndexes = getTableConfig(twoFactor).indexes.filter((index) =>
      index.config.columns.some(
        (column) => "name" in column && column.name === "user_id",
      ),
    );

    expect(userIdIndexes).toHaveLength(1);
    expect(userIdIndexes[0]?.config.unique).toBe(true);
  });
});
