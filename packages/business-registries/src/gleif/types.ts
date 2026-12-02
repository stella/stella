type GleifAddress = {
  line1: string | null;
  line2: string | null;
  postalCode: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  textAddress: string | null;
};

export type GleifParent =
  | { status: "ok"; lei: string; name: string; sourceUrl: string }
  | { status: "not-registered"; reason: string; sourceUrl: string }
  | { status: "not-covered"; reason?: string; sourceUrl?: string }
  | { status: "unavailable"; sourceUrl: string };

export type GleifParents = {
  status: GleifParent["status"];
  direct: GleifParent;
  ultimate: GleifParent;
};

export type GleifCompany = {
  lei: string;
  name: string;
  legalForm: string | null;
  legalFormCode: string | null;
  address: GleifAddress | null;
  registryUrl: string;
  jurisdiction: string | null;
  entityStatus: string | null;
  registrationStatus: string | null;
  registrationAuthorityId: string | null;
  registrationAuthorityEntityId: string | null;
  parents?: GleifParents;
};
