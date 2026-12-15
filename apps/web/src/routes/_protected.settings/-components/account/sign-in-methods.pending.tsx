import { RowsSkeleton } from "@stll/ui/rows-shell";

export const SIGN_IN_METHODS_SECTION_ID = "sign-in-methods";
export const SignInMethodsRowsPending = () => (
  <RowsSkeleton media description={{ type: "skeleton" }} />
);
