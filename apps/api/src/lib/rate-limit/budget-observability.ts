import { logger } from "@/api/lib/observability/logger";
import { getRequestContext } from "@/api/lib/observability/request-context";
import { emitRateLimitRejectedMetric } from "@/api/lib/observability/request-metrics";

export const BUDGET_NAMES = [
  "api.invoice_email.user",
  "api.invoice_email.organization",
  "api.invoice_email.platform",
  "api.invoice_email.young_organization",
  "api.address",
  "api.signed_in.address",
  "api.user",
  "api.agent_auth.address",
  "api.agent_auth_confirm.address",
  "api.folio_collab.address",
  "api.invoice_link.address",
  "api.invoice_link.token",
  "api.delete_account_otp.address",
  "api.two_factor_manage_otp.address",
  "api.hosted_usage_webhook.address",
  "api.translate.address",
  "api.citation_check.address",
  "api.upload.address",
  "api.public_sanctions.address",
  "api.public_corpus.search.address",
  "api.public_corpus.aggregate.address",
  "api.public_corpus.sitemap.address",
  "api.public_corpus.stored-body.address",
  "demo.action.user",
  "auth.framework.address",
  "auth.sign_up.address",
  "auth.verify_otp.address",
  "auth.forget_password.address",
  "auth.reset_password.address",
  "auth.two_factor.address",
  "auth.account",
  "auth.otp.account",
  "auth.otp.demo_account",
  "auth.two_factor.account",
  "auth.password.account",
  "auth.token.user_client",
  "auth.token.address",
  "auth.authorize.user",
  "auth.authorize.address",
  "auth.register.user",
  "auth.register.client",
  "auth.register.address",
  "auth.sign_in.email.account",
  "auth.sign_in.email.address",
  "auth.sign_in.otp.account",
  "auth.sign_in.otp.address",
  "auth.otp.send.account",
  "auth.otp.send.address",
  "auth.otp.send.target",
  "auth.social.address",
  "auth.social.user",
  "auth.sso.address",
  "auth.sso.user",
  "mcp.transport.bearer",
  "mcp.transport.address",
  "mcp.authentication.address",
  "mcp.capability.user",
  "mcp.translate.user",
  "mcp.upload.user",
  "mcp.gateway.user_client",
  "organizations.create.user",
  "dictation.user",
  "dictation.organization",
  "dictation_cleanup.user",
  "dictation_cleanup.organization",
  "skills.source.user",
  "skills.source.address",
] as const;

export type BudgetName = (typeof BUDGET_NAMES)[number];
export type BudgetKeyKind =
  "user" | "organization" | "client" | "account" | "bearer" | "address";
export type BudgetObservation = { name: BudgetName; keyKind: BudgetKeyKind };

/** Only the bounded budget vocabulary crosses the telemetry boundary. */
export const recordBudgetRejection = ({
  name,
  keyKind,
  windowMs,
  status = 429,
}: BudgetObservation & { windowMs: number; status?: 429 | 503 }): void => {
  const addressSource = getRequestContext()?.clientAddressSource;
  logger.warn("rate_limit.rejected", {
    budget: name,
    "budget.keyKind": keyKind,
    "budget.windowMs": windowMs,
    "http.status_code": status,
    // As on the request's own record: tells a read made for a built page from
    // one a browser made.
    ...(addressSource && { "client.address_source": addressSource }),
  });
  emitRateLimitRejectedMetric(name);
};
