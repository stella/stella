/** What the release-order check compares: migrations, grant map and census. */
export const GRANT_ORDER_INPUT =
  /^apps\/api\/(?:drizzle\/.+\.sql|src\/lib\/public-law-relations\.ts|src\/lib\/case-law\/review-column-grants\.ts|src\/lib\/db\/role-privilege-census\.json)$|^scripts\/check-grant-release-order\./u;
