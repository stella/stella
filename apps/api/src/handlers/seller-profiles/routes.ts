import archiveSettlementAccount from "@/api/handlers/seller-profiles/accounts/archive";
import createSettlementAccount from "@/api/handlers/seller-profiles/accounts/create";
import updateSettlementAccountDefault from "@/api/handlers/seller-profiles/accounts/default/update";
import listSettlementAccounts from "@/api/handlers/seller-profiles/accounts/list";
import updateSettlementAccount from "@/api/handlers/seller-profiles/accounts/update";
import archiveSellerProfile from "@/api/handlers/seller-profiles/archive";
import createSellerProfile from "@/api/handlers/seller-profiles/create";
import updateSellerProfileDefault from "@/api/handlers/seller-profiles/default/update";
import getSellerProfile from "@/api/handlers/seller-profiles/get";
import listSellerProfiles from "@/api/handlers/seller-profiles/list";
import deleteSellerProfileLogo from "@/api/handlers/seller-profiles/logo/delete";
import updateSellerProfileLogo from "@/api/handlers/seller-profiles/logo/update";
import createSellerProfileLogoUpload from "@/api/handlers/seller-profiles/logo/uploads/create";
import updateSellerProfile from "@/api/handlers/seller-profiles/update";
import { routes } from "@/api/http/route";
import { featureAccessGate } from "@/api/lib/auth/feature-access/route";

export const sellerProfilesRoute = routes(
  {
    "/": { GET: listSellerProfiles, POST: createSellerProfile },
    "/:sellerProfileId": { GET: getSellerProfile, PATCH: updateSellerProfile },
    "/:sellerProfileId/default": { POST: updateSellerProfileDefault },
    "/:sellerProfileId/archive": { POST: archiveSellerProfile },
    "/:sellerProfileId/accounts": {
      GET: listSettlementAccounts,
      POST: createSettlementAccount,
    },
    "/:sellerProfileId/accounts/:settlementAccountId": {
      PATCH: updateSettlementAccount,
    },
    "/:sellerProfileId/accounts/:settlementAccountId/default": {
      POST: updateSettlementAccountDefault,
    },
    "/:sellerProfileId/accounts/:settlementAccountId/archive": {
      POST: archiveSettlementAccount,
    },
    "/:sellerProfileId/logo": {
      PUT: updateSellerProfileLogo,
      DELETE: deleteSellerProfileLogo,
    },
    "/:sellerProfileId/logo/uploads": { POST: createSellerProfileLogoUpload },
  },
  {
    prefix: "/seller-profiles",
    deployment: { type: "flag", flag: "FEATURE_TIME_BILLING" },
    middleware: [featureAccessGate("time-billing")],
  },
);
