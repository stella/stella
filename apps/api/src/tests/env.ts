export const readPgliteTestSnapshotPath = (name: string) => process.env[name];

/** Where route tests append the declared reads they ran read only, if set. */
export const readRouteEffectProofFile = () =>
  process.env["ROUTE_EFFECT_PROOF_FILE"];
