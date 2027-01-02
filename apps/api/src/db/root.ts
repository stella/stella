import type { BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { createOpaqueOrganizationSlug } from "@stll/auth-model";
import { classifyFailure, declareFailureClass } from "@stll/errors";

import { agentRegistration } from "@/api/db/agent-auth-schema";
import { member, organization, user } from "@/api/db/auth-schema";
import { databaseRelations } from "@/api/db/database-relations";
import {
  oauthGrantRevocations,
  organizationCreationRequests as receipts,
} from "@/api/db/schema";
import { markRlsDatabase } from "@/api/db/scoped";
import type { TransactionOf } from "@/api/db/scoped";
import { sharedPoolConnectionSettings } from "@/api/db/shared-pool-connection-settings";
import { createDatabase, createSqlClient } from "@/api/db/sql-client";
import type { RootDatabase } from "@/api/db/types";
import { envBase } from "@/api/env-base";
import { AUTH_DATABASE_ADAPTER_OPTIONS } from "@/api/lib/auth-adapter-options";
import type { refuseTokenUnlessSsoAdmits } from "@/api/lib/auth/sso-organization-guard";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  instrumentSqlTransactionCounts,
  queryCountLogger,
} from "@/api/lib/db-query-counter";
import {
  lockMemberAccessRow,
  withAggregateLock,
  withAggregateSavepoint,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readMemberAiClientAccess } from "@/api/lib/db/ai-client-access";
import {
  endAiClientsAfterRoleChange,
  readOrganizationAiClientSettings,
  setMemberAiClientAccess,
  updateOrganizationAiClientMode,
} from "@/api/lib/db/ai-client-policy";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@/api/lib/db/audit-recording";
import type { AuditRecorder } from "@/api/lib/db/audit-recording";
import { resolveAutoConnectMember } from "@/api/lib/db/auto-connect-member";
import { runTransactionsInCallerContext } from "@/api/lib/db/caller-async-context";
import {
  discardChatLimitResumeOnTx,
  readDueChatLimitResumesOnTx,
} from "@/api/lib/db/chat-limit-reminder-system";
import {
  holdQueueOfUnavailableMemberOnTx,
  readChatQueueAudienceOnTx,
  readComputerAwayThreadsOfSenderOnTx,
  readDueQueueHeadOnTx,
  sweepComputerAwayThreadsOnTx,
  sweepThreadsWithDueQueueOnTx,
} from "@/api/lib/db/chat-queue-system";
import { runReaderWriteOnLockedThreadOnTx } from "@/api/lib/db/chat-reader-write";
import {
  readChatThreadPeopleOnTx,
  readChatThreadReadersOnTx,
} from "@/api/lib/db/chat-thread-people";
import { sweepHandedOverChatTurnsOnTx } from "@/api/lib/db/chat-turn-handover-system";
import { recordLegalResolveAuditInTransaction } from "@/api/lib/db/legal-resolve-audit";
import type { LegalResolveAudit } from "@/api/lib/db/legal-resolve-audit";
import { meterSqlClient } from "@/api/lib/db/meter-client";
import { readAuditedActivitySummary } from "@/api/lib/db/operator-activity/read";
import type { RegistrationQuery } from "@/api/lib/db/operator-registrations/input";
import { readAuditedRegistrationPage } from "@/api/lib/db/operator-registrations/read";
import { createOrganizationWithEvaluation } from "@/api/lib/db/organization-creation";
import type { OrganizationEvaluation } from "@/api/lib/db/organization-creation";
import {
  countOrganizationOwners,
  findOrganizationMembership,
  isStandingMember,
} from "@/api/lib/db/organization-membership";
import { recordOrganizationRefusalAudit } from "@/api/lib/db/organization-refusal-audit";
import { runWithOrganizationSlugUpdate } from "@/api/lib/db/organization-slug-update-scope";
import { PARTNER_CLIENT_TYPE } from "@/api/lib/db/partner-client-contract";
import {
  changePartnerOAuthClientInTransaction,
  createPartnerOAuthClientInTransaction,
} from "@/api/lib/db/partner-client-operator";
import type {
  ChangePartnerOAuthClientOptions,
  CreatePartnerOAuthClientOptions,
} from "@/api/lib/db/partner-client-operator";
import type { createReviewAccountOrganizationStore } from "@/api/lib/db/review-account-organization-store";
import { instrumentRootPoolTransactions } from "@/api/lib/db/root-pool-reservation";
import { readRootPoolSnapshot } from "@/api/lib/db/root-pool-snapshot";
import { readOAuthClientBinding } from "@/api/lib/db/service-client-binding";
import {
  changeServiceOAuthClientInTransaction,
  createServiceOAuthClientInTransaction,
} from "@/api/lib/db/service-client-operator";
import type {
  ChangeServiceOAuthClientOptions,
  CreateServiceOAuthClientOptions,
} from "@/api/lib/db/service-client-operator";
import {
  needsIndependentApproval,
  readSessionSsoAccess,
  ssoRefusesSessionInAny,
} from "@/api/lib/db/sso-access";
import type { SsoRequestLookup } from "@/api/lib/db/sso-access";
import {
  createOrganizationOidcProvider,
  createOrganizationSamlProvider,
  createOrganizationSsoDomain,
  deleteOrganizationSsoDomain,
  deleteOrganizationSsoProvider,
  discoverSsoProviderById,
  discoverVerifiedSsoProvidersByDomain,
  listOrganizationSsoProvidersForMember,
  readAccountSsoSignIn,
  readOrganizationSsoDomain,
  readOrganizationSsoSettings,
  recordOrganizationSsoDomainCheck,
  updateOrganizationSsoRequirement,
} from "@/api/lib/db/sso-management";
import type {
  CreateOrganizationOidcProviderParams,
  CreateOrganizationSamlProviderParams,
} from "@/api/lib/db/sso-management";
import {
  approveOrganizationSsoPendingMember,
  provisionSsoMemberByProviderRecord,
  rejectOrganizationSsoPendingMember,
} from "@/api/lib/db/sso-provisioning";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import {
  findOrganizationTrustedIssuer,
  readOrganizationAutoConnectSettings,
  recordAutoConnectTokenIssue,
  removeOrganizationIssuer,
  trustOrganizationIssuer,
} from "@/api/lib/db/trusted-issuers";
import {
  readSessionTwoFactorAccess,
  twoFactorRefusingOrganization,
} from "@/api/lib/db/two-factor-access";
import type {
  SessionTwoFactorLookup,
  TwoFactorRequestLookup,
} from "@/api/lib/db/two-factor-access";
import {
  readOrganizationTwoFactorSettings,
  resetMemberTwoFactor,
  updateOrganizationTwoFactorRequirement,
} from "@/api/lib/db/two-factor-policy";
import { readRunStanding } from "@/api/lib/desktop-runner/run-standing";
import {
  createSecurityEmailLogStore,
  type RecordSecurityEmailDispatchOptions,
} from "@/api/lib/email/security-email-log";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  OwedWork,
  OwedWorkKey,
  runOwedWork,
} from "@/api/lib/idempotency/owed-work";
import { fingerprintRequest } from "@/api/lib/idempotency/request-receipts";
import { createSanctionsPublicReadDb } from "@/api/lib/lists/sanctions/read-db";
import type { removeMcpConnector } from "@/api/lib/mcp-upstream/connector-removal";
import type { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { isMemberRole } from "@/api/lib/member-roles";
import { createRootPoolWindow } from "@/api/lib/observability/root-pool-window";
import {
  hasMemberPermission,
  withCurrentMemberRole,
} from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import type {
  authorizeSyntheticSession,
  readSyntheticSessionAuthority,
  SyntheticSessionAuthorityReader,
} from "@/api/lib/synthetic-principal/session-authority";
import type { createSyntheticSessionStore } from "@/api/lib/synthetic-principal/store";
import { isLocalDevOpen } from "@/api/runtime-mode";

// Per-request query counter feeds the `x-db-queries` response header for the
// N+1 e2e guard. Local/CI only: deployed environments pass no logger at all,
// keeping zero per-query overhead on the hot path. The logger itself is a
// no-op unless a request has activated a counter store, so background jobs
// and boot-time queries are unaffected even when it is wired in. Must match
// the header gate in index.ts.
const queryLogger = isLocalDevOpen() ? queryCountLogger : undefined;

// Pool recycling in seconds, both pools. Deployed services must set a lifetime:
// prepared statements stay on a connection until it retires, and Bun waits for running work.
const poolRecycling = {
  maxLifetime: envBase.DATABASE_POOL_MAX_LIFETIME_S,
  idleTimeout: envBase.DATABASE_POOL_IDLE_TIMEOUT_S,
} as const;

// A transaction runs in the async context of the request that opened it, so
// its statements count toward that request's query budget, not a neighbour's.
const rootPoolWindow = createRootPoolWindow();
const rootPoolSettings = sharedPoolConnectionSettings("root");
const nativeRootClient = createSqlClient({
  url: envBase.DATABASE_URL,
  max: envBase.DATABASE_ROOT_POOL_MAX,
  ...poolRecycling,
  ...rootPoolSettings,
  connection: {
    ...rootPoolSettings.connection,
    application_name: `stella-root-${Bun.randomUUIDv7()}`,
  },
});
const rootClient = instrumentRootPoolTransactions(
  meterSqlClient(nativeRootClient),
  rootPoolWindow,
);

export const readRootPoolReport = async () => {
  const result = await readRootPoolSnapshot(nativeRootClient);
  return rootPoolWindow.flush(
    envBase.DATABASE_ROOT_POOL_MAX,
    result.isOk()
      ? { status: "observed", ...result.value }
      : { status: "unavailable", size: null, inUse: null, idle: null },
  );
};
const rlsClient = runTransactionsInCallerContext(
  instrumentSqlTransactionCounts(
    createSqlClient({
      url: envBase.DATABASE_URL,
      max: envBase.DATABASE_RLS_POOL_MAX,
      ...poolRecycling,
      ...sharedPoolConnectionSettings("raw_rls"),
    }),
  ),
);

/**
 * Primary database handle connecting as postgres (table owner).
 * This pool must never run scoped RLS transactions; it is reserved
 * for internal infrastructure such as workspace resolution and
 * Better Auth.
 */
export const rootDb: RootDatabase = createDatabase({
  client: rootClient,
  relations: databaseRelations,
  logger: queryLogger,
});

const rawRlsDb: RootDatabase = createDatabase({
  client: rlsClient,
  relations: databaseRelations,
  logger: queryLogger,
});

/**
 * Dedicated pool for scoped RLS transactions.
 *
 * Keeping this separate from `rootDb` makes root queries structurally
 * isolated from transaction-local role changes, even if a driver
 * ever mishandles connection cleanup after a role switch.
 * The export only exposes `transaction`, so callers cannot use this
 * pool for non-scoped root-style reads by accident. It is the pool's own
 * method: a wrapper with fewer parameters would drop the transaction config,
 * and still be assignable to it.
 */
export const rlsDb = markRlsDatabase({
  transaction: rawRlsDb.transaction.bind(rawRlsDb),
});

type TransactionConfig =
  Parameters<RootDatabase["transaction"]> extends [unknown, ...infer TConfig]
    ? TConfig
    : never;

/**
 * The scoped-transaction connection with `before` run first in each
 * transaction, while it still runs as the owner and ahead of the scoped role
 * switch. The review organization reset takes its organization-row lock and
 * membership check here; callers receive a scoped database, never the pool.
 */
export const createFencedRlsDatabase = (
  before: (tx: Transaction) => Promise<void>,
) =>
  markRlsDatabase({
    transaction: async <TResult>(
      fn: (tx: TransactionOf<typeof rawRlsDb>) => Promise<TResult>,
      ...config: TransactionConfig
    ): Promise<TResult> =>
      await rawRlsDb.transaction(
        async (tx) => {
          await before(tx);
          return await fn(tx);
        },
        ...config,
      ),
  });

/** The connection owner supplies only a role-restricted sanctions reader. */
export const createPublicSanctionsReader = () =>
  createSanctionsPublicReadDb(rlsDb);

/** The operator handler receives a bounded audited page, never the owner handle. */
export const readOperatorRegistrationPage = async (query: RegistrationQuery) =>
  await readAuditedRegistrationPage(rootDb, query);

/**
 * Binds the review-account organization store to the owner connection; the
 * operator command receives the operations, never the owner handle. The
 * store is passed in rather than imported, so nothing it depends on (the API
 * environment, audit, seeds) joins this module's import graph.
 */
export const bindOwnerReviewAccountOrganizationStore = (
  createStore: typeof createReviewAccountOrganizationStore,
) => createStore(rootDb);

/** The dedicated-session route receives its bounded store, never the owner handle. */
export const bindOwnerSyntheticSessionStore = (
  createStore: typeof createSyntheticSessionStore,
) => createStore(rootDb);

/** Dedicated-session validation receives one bounded owner operation. */
export const bindOwnerSyntheticSessionAuthorityReader =
  (
    readAuthority: typeof readSyntheticSessionAuthority,
  ): SyntheticSessionAuthorityReader =>
  async (options) =>
    await readAuthority(rootDb, options);

/** Better Auth binds its session decision without exporting the owner handle. */
export const bindOwnerSyntheticSessionAuthorizer =
  (authorize: typeof authorizeSyntheticSession) =>
  async (current: Parameters<typeof authorizeSyntheticSession>[1]) =>
    await authorize(rootDb, current);

export type Transaction = TransactionOf<RootDatabase>;

/** The deployment operator receives only audited activity aggregates. */
export const readOperatorActivitySummary = async (now: number) =>
  await withAggregateTransaction(rootDb, async (tx) =>
    readAuditedActivitySummary(tx, now),
  );

/**
 * The chat queue's sender reads across organizations which queues have a
 * message due and who queued it, before that member is proved again, and
 * holds a queue whose member can no longer be proved. Ids and owners only;
 * the send itself runs on the member's own connection.
 */
export const readDueChatQueueHead = async (threadId: SafeId<"chatThread">) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await readDueQueueHeadOnTx({ threadId, tx }),
  );
export const sweepThreadsWithDueChatQueue = async (limit: number) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await sweepThreadsWithDueQueueOnTx({ limit, tx }),
  );
export const readComputerAwayThreadsOfSender = async (
  options: Omit<
    Parameters<typeof readComputerAwayThreadsOfSenderOnTx>[0],
    "tx"
  >,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await readComputerAwayThreadsOfSenderOnTx({ ...options, tx }),
  );
export const sweepComputerAwayThreads = async (
  options: Omit<Parameters<typeof sweepComputerAwayThreadsOnTx>[0], "tx">,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await sweepComputerAwayThreadsOnTx({ ...options, tx }),
  );
/**
 * Who reads a thread's queue (its owner and co-workers), so a change one of
 * them makes reaches the others' open chats. Ids only.
 */
export const readChatQueueAudience = async (
  options: Omit<Parameters<typeof readChatQueueAudienceOnTx>[0], "tx">,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await readChatQueueAudienceOnTx({ ...options, tx }),
  );
/**
 * Whom a comment in a thread can name, for someone who reads the thread: a
 * participant's own connection sees only the share that names them.
 */
export const readChatThreadPeople = async (
  options: Omit<Parameters<typeof readChatThreadPeopleOnTx>[0], "tx">,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await readChatThreadPeopleOnTx({ ...options, tx }),
  );
/** Everyone who reads a thread, whatever their role in it. Ids only. */
export const readChatThreadReaders = async (
  options: Omit<Parameters<typeof readChatThreadReadersOnTx>[0], "tx">,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await readChatThreadReadersOnTx({ ...options, tx }),
  );
export const holdChatQueueOfUnavailableMember = async (
  options: Omit<Parameters<typeof holdQueueOfUnavailableMemberOnTx>[0], "tx">,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await holdQueueOfUnavailableMemberOnTx({ ...options, tx }),
  );

/**
 * The limit resumer reads across organizations which requests to continue a
 * chat after a usage limit are due and whose they are, before that member is
 * proved again, and drops one whose member can no longer act. Ids, owners
 * and times only; the resumed turn, or the notification instead, is written
 * on the member's own connection.
 */
export const readDueChatLimitResumes = async (
  options: Omit<Parameters<typeof readDueChatLimitResumesOnTx>[0], "tx">,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await readDueChatLimitResumesOnTx({ ...options, tx }),
  );
export const discardChatLimitResume = async (
  options: Omit<Parameters<typeof discardChatLimitResumeOnTx>[0], "tx">,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await discardChatLimitResumeOnTx({ ...options, tx }),
  );

/**
 * Ends what a person left in flight in a thread shared with them (their
 * queued messages, their unsettled turn) when they leave it after losing one
 * of its matters: they no longer pass the thread's row policies, so their own
 * connection cannot remove their rows. The work is the caller's routine
 * (`endInFlightCoworkOnTx`), handed the thread and the person only.
 */
export const endChatThreadCoworkAsSystem = async <T>(
  run: (tx: Transaction) => Promise<T>,
) => await withAggregateTransaction(rootDb, run);

/** A reader's own write in a chat whose row they may not lock themselves. */
export const runReaderWriteOnLockedThread = async <T>(
  options: Omit<
    Parameters<typeof runReaderWriteOnLockedThreadOnTx<T>>[0],
    "tx"
  >,
): Promise<T> =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await runReaderWriteOnLockedThreadOnTx({ ...options, tx }),
  );

/**
 * Ends a blind test whose author can no longer open its skill: they no longer
 * pass the test's row policy, and neither does the run that acts for them. The
 * work is the caller's routine (`stopUnreachableBlindTest`), handed the one
 * test it runs.
 */
export const endSkillBlindTestAsSystem = async <T>(
  run: (tx: Transaction) => Promise<T>,
) => await withAggregateTransaction(rootDb, run);

/**
 * The handed-over chat turns another task may adopt, across organizations,
 * before their members are proved again; the adoption runs on the member's
 * own connection.
 */
export const sweepHandedOverChatTurns = async (limit: number) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await sweepHandedOverChatTurnsOnTx({ limit, tx }),
  );

/** Organization-bound OAuth operations never expose the owner connection. */
export const readServiceOAuthClientBinding = async (clientId: string) =>
  await readOAuthClientBinding(rootDb, clientId);
export const createServiceOAuthClient = async (
  options: CreateServiceOAuthClientOptions,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) =>
      await createServiceOAuthClientInTransaction({ ...options, tx }),
  );
export const changeServiceOAuthClient = async (
  options: ChangeServiceOAuthClientOptions,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) =>
      await changeServiceOAuthClientInTransaction({ ...options, tx }),
  );
/** Whether a client is an operator-registered partner client. */
export const isPartnerOAuthClient = async (clientId: string) =>
  (await readOAuthClientBinding(rootDb, clientId))?.type ===
  PARTNER_CLIENT_TYPE;
/** Partner clients are global (no organization); each user consents. */
export const createPartnerOAuthClient = async (
  options: CreatePartnerOAuthClientOptions,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) =>
      await createPartnerOAuthClientInTransaction({ ...options, tx }),
  );
export const changePartnerOAuthClient = async (
  options: ChangePartnerOAuthClientOptions,
) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) =>
      await changePartnerOAuthClientInTransaction({ ...options, tx }),
  );
export const recordLegalResolveAudit = async (options: LegalResolveAudit) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) =>
      await recordLegalResolveAuditInTransaction({ ...options, tx }),
  );

/**
 * The SSO decision for the auth framework's organization endpoints, for
 * OAuth consent and for signed access tokens. Each runs outside any request
 * transaction, so the decision reads on this connection; callers receive the
 * answer, never the handle.
 */
export const readOrganizationRequestSsoRefusal = async (
  lookup: SsoRequestLookup,
) => await ssoRefusesSessionInAny(rootDb, lookup);
export const readConsentSsoAccess = async (
  lookup: Omit<Parameters<typeof readSessionSsoAccess>[1], "session">,
) => await readSessionSsoAccess(rootDb, { ...lookup, session: "live" });
/**
 * The SSO decision for a signed access token, which no row records: it is
 * decided when the token is signed, against the session the grant recorded.
 */
export const readSignedAccessTokenSsoAccess = async (
  lookup: Omit<Parameters<typeof readSessionSsoAccess>[1], "session">,
) => await readSessionSsoAccess(rootDb, { ...lookup, session: "recorded" });

/**
 * The two-factor decision for the same surfaces as the SSO decision above:
 * the auth framework's organization endpoints, OAuth consent and grants, and
 * the account's own view of its active organization.
 */
export const readOrganizationRequestTwoFactorRefusal = async (
  lookup: TwoFactorRequestLookup,
) => await twoFactorRefusingOrganization(rootDb, lookup);
export const readLiveSessionTwoFactorAccess = async (
  lookup: Omit<SessionTwoFactorLookup, "session">,
) => await readSessionTwoFactorAccess(rootDb, { ...lookup, session: "live" });
/** A grant is decided against the session it recorded, live or expired. */
export const readGrantTwoFactorAccess = async (
  lookup: Omit<SessionTwoFactorLookup, "session">,
) =>
  await readSessionTwoFactorAccess(rootDb, { ...lookup, session: "recorded" });

export const readOrgTwoFactorSettings = async (
  organizationId: Parameters<typeof readOrganizationTwoFactorSettings>[1],
) => await readOrganizationTwoFactorSettings(rootDb, organizationId);

export const updateOrgTwoFactorRequirement = async (
  params: Parameters<typeof updateOrganizationTwoFactorRequirement>[1],
) =>
  await updateOrganizationTwoFactorRequirement(
    rootDb,
    params,
    () => new Date(),
  );

export const resetOrgMemberTwoFactor = async (
  params: Parameters<typeof resetMemberTwoFactor>[1],
) => await resetMemberTwoFactor(rootDb, params, () => new Date());

export const recordOrgAccessRefusal = async (
  audit: Parameters<typeof recordOrganizationRefusalAudit>[1],
) => await recordOrganizationRefusalAudit(rootDb, audit);

/** Membership rows are control-plane rows, read on the owner connection. */
export const readOrgMembership = async (
  params: Parameters<typeof findOrganizationMembership>[1],
) => await findOrganizationMembership(rootDb, params);

export const readStandingMember = async (
  lookup: Parameters<typeof isStandingMember>[1],
) => await isStandingMember(rootDb, lookup);

type AskStoredTokenSsoOptions = {
  token: Parameters<typeof refuseTokenUnlessSsoAdmits>[1];
  /** The token's SSO decision, which this module cannot import at runtime. */
  refuseUnlessAdmits: typeof refuseTokenUnlessSsoAdmits;
};

/** The SSO decision of a stored token, asked without writing one. */
export const askStoredTokenSso = async ({
  token,
  refuseUnlessAdmits,
}: AskStoredTokenSsoOptions) => await refuseUnlessAdmits(rootDb, token);

export const countOrgOwners = async (
  organizationId: Parameters<typeof countOrganizationOwners>[1],
) => await countOrganizationOwners(rootDb, organizationId);

type RemoveOrgMemberOptions = {
  removal: Parameters<typeof removeOrganizationMemberInTransaction>[1];
  /** The offboarding owner, which this module cannot import at runtime. */
  removeInTransaction: typeof removeOrganizationMemberInTransaction;
};

/** Ends one membership and everything it held in a single transaction. */
export const removeOrgMember = async ({
  removal,
  removeInTransaction,
}: RemoveOrgMemberOptions): Promise<void> => {
  await withAggregateTransaction(rootDb, async (tx) => {
    await removeInTransaction(tx, removal);
  });
};

type RemoveOrgMcpConnectorOptions = {
  removal: Parameters<typeof removeMcpConnector>[1];
  /** The connector's removal, which this module cannot import at runtime. */
  removeInTransaction: typeof removeMcpConnector;
};

/** Removes one connector with every member's connection to it, in one transaction. */
export const removeOrgMcpConnector = async ({
  removal,
  removeInTransaction,
}: RemoveOrgMcpConnectorOptions) =>
  await withAggregateTransaction(
    rootDb,
    async (tx) => await removeInTransaction(tx, removal),
  );

type RunOwnerOwedWorkOptions = {
  work: OwedWork;
  key: OwedWorkKey;
  /** The owed work's runner, which this module cannot import at runtime. */
  runOwedWork: typeof runOwedWork;
};

/** Attempts one recorded piece of work after its request has ended. */
export const runOwnerOwedWork = async ({
  work,
  key,
  runOwedWork: attempt,
}: RunOwnerOwedWorkOptions) => await attempt(rootDb, work, key);

/** The auto-connect issuers: deny-stella control-plane rows, owner only. */
export const readOrgAutoConnectSettings = async (
  organizationId: Parameters<typeof readOrganizationAutoConnectSettings>[1],
) => await readOrganizationAutoConnectSettings(rootDb, organizationId);

export const trustOrgAutoConnectIssuer = async (
  params: Parameters<typeof trustOrganizationIssuer>[1],
) => await trustOrganizationIssuer(rootDb, params);

export const removeOrgAutoConnectIssuer = async (
  params: Parameters<typeof removeOrganizationIssuer>[1],
) => await removeOrganizationIssuer(rootDb, params);

/** The token endpoint resolves an assertion's issuer before any key fetch. */
export const readOrganizationTrustedIssuer = async (
  params: Parameters<typeof findOrganizationTrustedIssuer>[1],
) => await findOrganizationTrustedIssuer(rootDb, params);

export const recordAutoConnectToken = async (
  params: Parameters<typeof recordAutoConnectTokenIssue>[1],
) => await recordAutoConnectTokenIssue(rootDb, params);

/** Who an auto-connect assertion signs in, decided on the owner connection. */
export const resolveAutoConnectOrganizationMember = async (
  params: Parameters<typeof resolveAutoConnectMember>[1],
) => await resolveAutoConnectMember(rootDb, params);
/**
 * The AI assistant decision for OAuth consent and grants, which run outside
 * any request transaction; callers receive the answer, never the handle.
 */
export const readGrantAiClientAccess = async (
  lookup: Parameters<typeof readMemberAiClientAccess>[1],
) => await readMemberAiClientAccess(rootDb, lookup);

export const readOrgAiClientSettings = async (
  params: Parameters<typeof readOrganizationAiClientSettings>[1],
) => await readOrganizationAiClientSettings(rootDb, params);

export const updateOrgAiClientMode = async (
  params: Parameters<typeof updateOrganizationAiClientMode>[1],
) => await updateOrganizationAiClientMode(rootDb, params);

export const setOrgMemberAiClientAccess = async (
  params: Parameters<typeof setMemberAiClientAccess>[1],
) => await setMemberAiClientAccess(rootDb, params);

export const endOrgMemberAiClientsAfterRoleChange = async (
  params: Parameters<typeof endAiClientsAfterRoleChange>[1],
) => await endAiClientsAfterRoleChange(rootDb, params);

export const readOrgSsoSettings = async (
  organizationId: Parameters<typeof readOrganizationSsoSettings>[1],
  urls: Parameters<typeof readOrganizationSsoSettings>[2],
) => await readOrganizationSsoSettings(rootDb, organizationId, urls);

export const createOrgOidcProvider = async (
  params: CreateOrganizationOidcProviderParams,
) => await createOrganizationOidcProvider(rootDb, params);

export const createOrgSamlProvider = async (
  params: CreateOrganizationSamlProviderParams,
) => await createOrganizationSamlProvider(rootDb, params);

export const deleteOrgSsoProvider = async (
  params: Parameters<typeof deleteOrganizationSsoProvider>[1],
) => await deleteOrganizationSsoProvider(rootDb, params);

export const updateOrgSsoRequirement = async (
  params: Parameters<typeof updateOrganizationSsoRequirement>[1],
) => await updateOrganizationSsoRequirement(rootDb, params);

export const createOrgSsoDomain = async (
  params: Parameters<typeof createOrganizationSsoDomain>[1],
) => await createOrganizationSsoDomain(rootDb, params);

export const readOrgSsoDomain = async (
  params: Parameters<typeof readOrganizationSsoDomain>[1],
) => await readOrganizationSsoDomain(rootDb, params);

export const recordOrgSsoDomainCheck = async (
  params: Parameters<typeof recordOrganizationSsoDomainCheck>[1],
) => await recordOrganizationSsoDomainCheck(rootDb, params);

export const deleteOrgSsoDomain = async (
  params: Parameters<typeof deleteOrganizationSsoDomain>[1],
) => await deleteOrganizationSsoDomain(rootDb, params);

export const discoverSsoByEmailDomain = async (domain: string) =>
  await discoverVerifiedSsoProvidersByDomain(rootDb, domain);

export const discoverSsoByProviderId = async (providerId: string) =>
  await discoverSsoProviderById(rootDb, providerId);

export const approveOrgSsoPendingMember = async (
  params: Parameters<typeof approveOrganizationSsoPendingMember>[1],
) => await approveOrganizationSsoPendingMember(rootDb, params);

export const rejectOrgSsoPendingMember = async (
  params: Parameters<typeof rejectOrganizationSsoPendingMember>[1],
) => await rejectOrganizationSsoPendingMember(rootDb, params);

/**
 * How SSO shapes one account's sign-in, read across every organization the
 * account belongs to (no single organization scope covers it).
 */
export const readUserSsoSignIn = async (
  params: Parameters<typeof readAccountSsoSignIn>[1],
) => await readAccountSsoSignIn(rootDb, params);

export const listOrgSsoProvidersForMember = async (
  params: Parameters<typeof listOrganizationSsoProvidersForMember>[1],
) => await listOrganizationSsoProvidersForMember(rootDb, params);

type ReadOAuthGrantAdmissionOptions = {
  accountGrant: boolean;
  clientId: string;
  organizationId: string;
  userId: string;
  grantId: string | undefined;
  issuedAtCutoff: number;
  db?: Pick<RootDatabase, "select"> | undefined;
};

/** Reads only control-plane attribution and revocation for one user grant. */
export const readOAuthGrantAdmission = async ({
  accountGrant,
  clientId,
  organizationId,
  userId,
  grantId,
  issuedAtCutoff,
  db = rootDb,
}: ReadOAuthGrantAdmissionOptions) =>
  (
    await db
      .select({
        registrationId: agentRegistration.id,
        reconnect: accountGrant
          ? needsIndependentApproval({
              clientId,
              userId: brandPersistedUserId(userId),
              organizationId,
              source: { kind: "access", grantId },
            })
          : sql<boolean>`false`,
        revokedAt: oauthGrantRevocations.revokedAt,
      })
      .from(sql`(SELECT 1) AS oauth_session`)
      .leftJoin(
        agentRegistration,
        and(
          eq(agentRegistration.clientId, clientId),
          eq(agentRegistration.boundUserId, userId),
          eq(agentRegistration.boundOrganizationId, organizationId),
          eq(agentRegistration.status, "claimed"),
        ),
      )
      .leftJoin(
        oauthGrantRevocations,
        and(
          eq(oauthGrantRevocations.oauthClientId, clientId),
          eq(oauthGrantRevocations.userId, userId),
          eq(oauthGrantRevocations.organizationId, organizationId),
          grantId === undefined
            ? sql`${oauthGrantRevocations.revokedAt} >= to_timestamp(${issuedAtCutoff})`
            : eq(oauthGrantRevocations.grantId, grantId),
        ),
      )
      .limit(1)
  ).at(0);

/** Where the run a token names stands, for the token's admission. */
export const readAgentRunStanding = async ({
  db = rootDb,
  ...run
}: Parameters<typeof readRunStanding>[1] & {
  db?: Pick<RootDatabase, "select"> | undefined;
}) => await readRunStanding(db, run);

// Migrated databases use PostgreSQL's inline UNIQUE name; schema-sync databases
// use Drizzle's name. Both also have the explicitly named unique index.
const SLUG_UNIQUE_CONSTRAINTS = [
  "organization_slug_key",
  "organization_slug_unique",
  "organization_slug_uidx",
] as const;

/** Better Auth and both schema origins report a taken organization slug. */
const isSlugConflict = (error: unknown) =>
  (error instanceof APIError &&
    (error.body?.code === "ORGANIZATION_ALREADY_EXISTS" ||
      error.body?.code === "ORGANIZATION_SLUG_ALREADY_TAKEN")) ||
  SLUG_UNIQUE_CONSTRAINTS.some((constraint) =>
    isPgConstraintError(error, PG_ERROR.UNIQUE_VIOLATION, constraint),
  );

const updatedOrganizationSchema = v.object({ slug: v.string() });
const slugConflict = () =>
  new HandlerError({
    status: 409,
    code: "organization_slug_conflict",
    message:
      "This organization slug is already taken. Choose another slug or use the opaque option.",
  });

type ChangeOrganizationSlugOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
  slug: string;
  recordAuditEvent: AuditRecorder;
  auth: OrganizationSlugUpdateAuth;
};

class OrganizationSlugUpdateError extends HandlerError<500> {
  override readonly name = "OrganizationSlugUpdateError";
  static {
    declareFailureClass(this, "tagged_failure");
  }
  constructor(cause: unknown) {
    super({
      status: 500,
      code: "organization_slug_update_failed",
      message: "Could not change the organization slug.",
      cause,
    });
  }
}

/** Auth tables deny application writes; the owner transaction binds the plugin write and audit. */
export const changeOrganizationSlug = async ({
  organizationId,
  userId,
  memberRole,
  slug,
  recordAuditEvent,
  auth,
}: ChangeOrganizationSlugOptions) =>
  await Result.tryPromise({
    try: async () =>
      await withAggregateTransaction(rootDb, async (tx) => {
        await withAggregateLock({
          tx,
          aggregate: "organization",
          id: organizationId,
          mode: "update",
        });
        const current = (
          await tx
            .select({ slug: organization.slug })
            .from(organization)
            .where(eq(organization.id, organizationId))
            .limit(1)
        ).at(0);
        const membership = await lockMemberAccessRow({
          tx,
          organizationId,
          userId,
          mode: "share",
        });
        if (
          !current ||
          !membership ||
          !isMemberRole(membership.role) ||
          !hasMemberPermission(
            withCurrentMemberRole({
              authority: memberRole,
              role: membership.role,
              billingAccess: membership.billingAccess,
            }),
            {
              organization: ["update"],
            },
          )
        ) {
          return abortTransaction(
            new HandlerError({
              status: 403,
              message:
                "Only organization owners and admins may change its slug.",
            }),
          );
        }
        const actor = (
          await tx
            .select({ user })
            .from(user)
            .innerJoin(
              member,
              and(
                eq(member.userId, user.id),
                eq(member.organizationId, organizationId),
              ),
            )
            .where(eq(user.id, userId))
            .limit(1)
        ).at(0);
        if (!actor) {
          return abortTransaction(
            new HandlerError({
              status: 401,
              message: "The account is no longer available.",
            }),
          );
        }
        // This server-only endpoint receives the already authenticated principal, not a
        // new credential. Its adapter stays inside the transaction; organization hooks run.
        const context = {
          ...(await auth.$context),
          adapter: drizzleAdapter(
            tx,
            AUTH_DATABASE_ADAPTER_OPTIONS,
          )(auth.options),
          getSession: async () =>
            await Promise.resolve({
              user: actor.user,
              session: { activeOrganizationId: organizationId },
            }),
        };
        const updated: unknown = await runWithOrganizationSlugUpdate(
          { organizationId, userId, slug },
          async () =>
            await auth.organizationUpdateEndpoint({
              headers: new Headers(),
              context,
              body: { organizationId, data: { slug } },
            }),
        );
        const result = v.parse(updatedOrganizationSchema, updated);
        if (current.slug !== result.slug) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: organizationId,
            changes: { slug: { old: current.slug, new: result.slug } },
          });
        }
        return result;
      }),
    catch: (cause: unknown) => {
      if (HandlerError.is(cause)) {
        return cause;
      }
      if (isSlugConflict(cause)) {
        return slugConflict();
      }
      return new OrganizationSlugUpdateError(cause);
    },
  });

const MAX_SLUG_ATTEMPTS = 20;

const createSlugConflict = () =>
  new HandlerError({
    status: 409,
    code: "organization_slug_conflict",
    message: "Organization slug is already in use.",
    hint: "Call organizations.create with a different slug, or omit slug to generate one.",
  });

export type CreateOrganizationOptions = {
  userId: SafeId<"user">;
  name: string;
  slug?: string;
  evaluation: OrganizationEvaluation;
  idempotencyKey: string | null;
};

export type OrganizationCreationDependencies = {
  fillRandom?: (bytes: Uint8Array) => void;
  database?: Pick<RootDatabase, "transaction">;
  createOrganization: (input: {
    transaction: Transaction;
    body: {
      name: string;
      slug: string;
      userId: SafeId<"user">;
      keepCurrentActiveOrganization: true;
    };
  }) => Promise<{ id: string; name: string; slug: string }>;
};

type OrganizationProviderDependencies = Required<
  Pick<OrganizationCreationDependencies, "createOrganization" | "fillRandom">
> & { transaction: Transaction };

const createWithAvailableSlug = async (
  {
    userId,
    name,
    slug,
  }: Pick<CreateOrganizationOptions, "userId" | "name" | "slug">,
  {
    createOrganization,
    fillRandom,
    transaction,
  }: OrganizationProviderDependencies,
) => {
  const created = await Result.tryPromise(
    {
      try: async () => {
        const candidate = slug ?? createOpaqueOrganizationSlug(fillRandom);
        return await withAggregateSavepoint(
          transaction,
          async (tx) =>
            await createOrganization({
              transaction: tx,
              body: {
                name,
                slug: candidate,
                userId,
                keepCurrentActiveOrganization: true,
              },
            }),
        );
      },
      catch: (cause) => cause,
    },
    {
      retry: {
        times: MAX_SLUG_ATTEMPTS - 1,
        delayMs: 0,
        backoff: "constant",
        shouldRetry: (cause) => slug === undefined && isSlugConflict(cause),
      },
    },
  );
  if (created.isOk()) {
    return created;
  }
  if (isSlugConflict(created.error)) {
    return Result.err(createSlugConflict());
  }
  if (created.error instanceof APIError && created.error.statusCode === 403) {
    return Result.err(
      new HandlerError({
        status: 403,
        code: "account_access_unavailable",
        message: "Organization creation is unavailable for this account.",
        hint: "Sign in with an unrestricted account.",
      }),
    );
  }
  return Result.err(
    classifyFailure(
      new HandlerError({
        status: 500,
        code: "internal_error",
        message: "Organization creation could not be completed.",
        cause: created.error,
      }),
      "tagged_failure",
    ),
  );
};

/** Organization, lifecycle defaults, evaluation claim, audit and receipt commit together. */
export const createOrganizationForAccount = async (
  { userId, name, slug, evaluation, idempotencyKey }: CreateOrganizationOptions,
  {
    database = rootDb,
    createOrganization,
    fillRandom = (bytes) => {
      crypto.getRandomValues(bytes);
    },
  }: OrganizationCreationDependencies,
) => {
  const fingerprint = fingerprintRequest({
    method: "POST",
    route: "organizations.create",
    body: { name, slug },
    params: {},
    query: {},
  });
  const key = idempotencyKey;
  if (key !== null && (key.length === 0 || key.length > 128)) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "invalid_idempotency_key",
        message: "Idempotency-Key must contain 1 to 128 characters.",
      }),
    );
  }
  return await Result.tryPromise({
    try: async () =>
      await withAggregateTransaction(database, async (tx) => {
        if (key !== null) {
          const claimed = await tx
            .insert(receipts)
            .values({ userId, key, fingerprint })
            .onConflictDoNothing()
            .returning({ key: receipts.key });
          if (claimed.length === 0) {
            const receipt = (
              await tx
                .select()
                .from(receipts)
                .where(and(eq(receipts.userId, userId), eq(receipts.key, key)))
                .limit(1)
            ).at(0);
            if (receipt === undefined) {
              panic("Conflicting organization receipt disappeared");
            }
            if (receipt.fingerprint !== fingerprint) {
              return abortTransaction(
                new HandlerError({
                  status: 409,
                  code: "idempotency_key_reused",
                  message: "This key identifies a different creation request.",
                  hint: "Retry the original input, or use a new Idempotency-Key for a new organization.",
                }),
              );
            }
            if (
              receipt.organizationId !== null &&
              receipt.name !== null &&
              receipt.slug !== null
            ) {
              return {
                organizationId: receipt.organizationId,
                name: receipt.name,
                slug: receipt.slug,
                role: "owner" as const,
              };
            }
            return abortTransaction(
              new HandlerError({
                status: 409,
                code: "idempotency_in_progress",
                message: "Organization creation is still pending.",
                hint: "Retry with the same Idempotency-Key later. If it remains pending, contact support; do not create a second organization.",
              }),
            );
          }
        }
        const created = await createOrganizationWithEvaluation(
          tx,
          { userId, evaluation },
          async () => {
            const inserted = await createWithAvailableSlug(
              { userId, name, ...(slug === undefined ? {} : { slug }) },
              { createOrganization, fillRandom, transaction: tx },
            );
            if (inserted.isErr()) {
              return Result.err(inserted.error);
            }
            return Result.ok({
              organizationId: brandPersistedOrganizationId(inserted.value.id),
              name: inserted.value.name,
              slug: inserted.value.slug,
              role: "owner" as const,
            });
          },
        );
        if (created.isErr()) {
          return abortTransaction(created.error);
        }
        const result = created.value;
        if (key !== null) {
          const write = replayWrite(receipts, {
            organizationId: result.organizationId,
            name: result.name,
            slug: result.slug,
          });
          await tx
            .update(receipts)
            .set(write.set)
            .where(
              and(
                eq(receipts.userId, userId),
                eq(receipts.key, key),
                write.setWhere,
              ),
            );
        }
        return result;
      }),
    catch: (cause) =>
      HandlerError.is(cause)
        ? cause
        : classifyFailure(
            new HandlerError({
              status: 500,
              code: "internal_error",
              message: "Organization creation could not be completed.",
              cause,
            }),
            "tagged_failure",
          ),
  });
};

export const provisionOrgSsoMemberByProviderRecord = async (
  params: Parameters<typeof provisionSsoMemberByProviderRecord>[1],
) => await provisionSsoMemberByProviderRecord(rootDb, params);

/**
 * Metadata-only security email dispatch log. Stored outside row security
 * alongside auth session history; callers receive only the operation result.
 */
export const recordSecurityEmailDispatch = async (
  options: RecordSecurityEmailDispatchOptions,
) => await createSecurityEmailLogStore(rootDb).record(options);

export const listRecentSecurityEmailsForUser = async (userId: SafeId<"user">) =>
  await createSecurityEmailLogStore(rootDb).listRecent(userId);

type OrganizationSlugUpdateAuth = {
  readonly $context: Promise<Record<string, unknown>>;
  readonly options: BetterAuthOptions;
  readonly organizationUpdateEndpoint: (input: {
    readonly headers: Headers;
    readonly context: Record<string, unknown>;
    readonly body: {
      readonly organizationId: string;
      readonly data: { readonly slug: string };
    };
  }) => Promise<unknown>;
};
