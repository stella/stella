import { panic } from "better-result";

import { SSO_SETTINGS_REFUSAL_CODE } from "@stll/api-contract/sso-entry";
import { classifyFailure } from "@stll/errors";

import type { SamlMetadataError } from "@/api/lib/auth/saml-metadata";
import type { ScimManagementError } from "@/api/lib/auth/scim-management";
import type { OidcDiscoveryError } from "@/api/lib/auth/sso-discovery";
import type { SsoDomainDnsError } from "@/api/lib/auth/sso-domain-verify";
import type { SsoManagementError } from "@/api/lib/db/sso-management";
import type { SsoProvisioningError } from "@/api/lib/db/sso-provisioning";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const mapSsoManagementError = (
  error: SsoManagementError,
): HandlerError => {
  switch (error.reason) {
    case "invalid_config":
    case "last_provider_while_required":
    case "sso_provider_in_use_while_required":
    case "sso_provider_required":
    case "sso_members_not_signed_in":
      return new HandlerError({
        status: 400,
        code: error.reason,
        message: error.message,
      });
    case "provider_not_found":
    case "domain_not_found":
      return new HandlerError({
        status: 404,
        code: error.reason,
        message: error.message,
      });
    case "provider_already_exists":
    case "domain_already_exists":
    case "domain_verified_elsewhere":
    case "sso_provider_limit_reached":
    case "sso_domain_limit_reached":
      return new HandlerError({
        status: 409,
        code: error.reason,
        message: error.message,
      });
    default:
      error.reason satisfies never;
      return panic("Unhandled SSO management error reason");
  }
};

export const mapOidcDiscoveryError = (
  error: OidcDiscoveryError,
): HandlerError => {
  switch (error.reason) {
    case "invalid_url":
    case "invalid_document":
    case "issuer_mismatch":
    case "unsupported_issuer":
      return new HandlerError({
        status: 400,
        code: `sso_oidc_${error.reason}`,
        message: error.message,
      });
    case "fetch_failed":
      return classifyFailure(
        new HandlerError({
          status: 502,
          code: "sso_oidc_fetch_failed",
          message: error.message,
        }),
        "upstream_unavailable",
      );
    default:
      error.reason satisfies never;
      return panic("Unhandled OIDC discovery error reason");
  }
};

export const mapSsoDomainDnsError = (error: SsoDomainDnsError): HandlerError =>
  classifyFailure(
    new HandlerError({
      status: 502,
      code: "sso_domain_dns_failed",
      message: error.message,
    }),
    "upstream_unavailable",
  );

export const mapSamlMetadataError = (
  error: SamlMetadataError,
): HandlerError => {
  switch (error.reason) {
    case "invalid_url":
    case "invalid_document":
      return new HandlerError({
        status: 400,
        code: `sso_saml_metadata_${error.reason}`,
        message: error.message,
      });
    case "fetch_failed":
      return classifyFailure(
        new HandlerError({
          status: 502,
          code: "sso_saml_metadata_fetch_failed",
          message: error.message,
        }),
        "upstream_unavailable",
      );
    default:
      error.reason satisfies never;
      return panic("Unhandled SAML metadata error reason");
  }
};

export const mapSsoProvisioningError = (
  error: SsoProvisioningError,
): HandlerError => {
  switch (error.reason) {
    case "pending_not_found":
      return new HandlerError({
        status: 404,
        code: error.reason,
        message: error.message,
      });
    case "seat_limit_reached":
    case "member_limit_reached":
    case "already_reviewed":
      return new HandlerError({
        status: 409,
        code: error.reason,
        message: error.message,
      });
    case "plan_limit_reached":
      return new HandlerError({
        status: 409,
        code: SSO_SETTINGS_REFUSAL_CODE.planLimitReached,
        message: error.message,
      });
    case "provider_removed":
      return new HandlerError({
        status: 409,
        code: SSO_SETTINGS_REFUSAL_CODE.requestProviderRemoved,
        message: error.message,
      });
    case "reviewer_not_allowed":
      return new HandlerError({ status: 403, message: error.message });
    default:
      error.reason satisfies never;
      return panic("Unhandled SSO provisioning error reason");
  }
};

export const mapScimManagementError = (
  error: ScimManagementError,
): HandlerError => {
  switch (error.reason) {
    case "not_found":
      return new HandlerError({
        status: 404,
        code: "scim_token_not_found",
        message: error.message,
      });
    case "token_limit_reached":
      return new HandlerError({
        status: 409,
        code: "scim_token_limit_reached",
        message: error.message,
      });
    case "token_not_active":
      return new HandlerError({
        status: 409,
        code: "scim_token_not_active",
        message: error.message,
      });
    case "changed_concurrently":
      return new HandlerError({
        status: 409,
        code: "scim_operation_failed",
        message: error.message,
      });
    case "operation_failed":
      return classifyFailure(
        new HandlerError({
          status: 502,
          code: "scim_operation_failed",
          message: error.message,
          cause: error.cause,
        }),
        "upstream_unavailable",
      );
    default:
      error.reason satisfies never;
      return panic("Unhandled SCIM management error reason");
  }
};
