import { Result } from "better-result";

import type { SafeDb } from "@/api/db/safe-db-types";
import type transitionInvoice from "@/api/handlers/invoices/transition";
import { readInvoiceContent } from "@/api/lib/billing/invoice-content-revision";
import type { SafeId } from "@/api/lib/branded-types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type TransitionContext = Parameters<typeof transitionInvoice.handler>[0];
type TransitionBody = TransitionContext["body"];

type ReadTransitionBodyOptions = {
  /** A test database types its own transaction. */
  safeDb: unknown;
  scope: {
    organizationId: SafeId<"organization">;
    workspaceId: SafeId<"workspace">;
    invoiceId: SafeId<"invoice">;
  };
  action: TransitionBody["action"];
};

/** The body of a member who reads the invoice, then acts on what they read. */
export const readTransitionBody = async ({
  safeDb,
  scope,
  action,
}: ReadTransitionBodyOptions): Promise<TransitionBody> => {
  if (action !== "finalize") {
    return { action };
  }
  const content = Result.unwrap(
    await asTestRaw<SafeDb>(safeDb)(
      async (tx) => await readInvoiceContent(tx, scope),
    ),
  );
  return {
    action,
    // An invoice this member cannot read gives them nothing to state.
    expectedContentRevision: content?.revision ?? "unread",
  };
};

/** The same request, sent after reading the invoice as it is stored now. */
export const afterReading = async (
  context: TransitionContext,
): Promise<TransitionContext> => ({
  ...context,
  body: await readTransitionBody({
    safeDb: context.safeDb,
    scope: {
      organizationId: context.session.activeOrganizationId,
      workspaceId: context.workspaceId,
      invoiceId: context.params.invoiceId,
    },
    action: context.body.action,
  }),
});
