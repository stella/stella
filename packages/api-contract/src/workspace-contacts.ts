export const TIME_BILLING_FORMATS = ["categories", "ledes"] as const;
export const SANCTIONS_CONTACT_MODES = ["included", "excluded"] as const;

export const CONTACT_TYPES = ["person", "organization"] as const;

export type ContactType = (typeof CONTACT_TYPES)[number];

export const WORKSPACE_CONTACT_ROLES = [
  "opposing_party",
  "opposing_counsel",
  "co_counsel",
  "witness",
  "expert_witness",
  "third_party",
  "judge",
  "mediator",
  "other",
] as const;

export type WorkspaceContactRole = (typeof WORKSPACE_CONTACT_ROLES)[number];

export const MATTER_CONTACT_CAPACITY_CODE = {
  reached: "matter_contact_capacity_reached",
  exceeded: "matter_contact_capacity_exceeded",
} as const;

export const CONTACT_EMAIL_TYPES = ["work", "personal", "other"] as const;

export const CONTACT_PHONE_TYPES = [
  "mobile",
  "office",
  "home",
  "fax",
  "other",
] as const;

export const CONTACT_ADDRESS_TYPES = [
  "office",
  "mailing",
  "billing",
  "service",
  "home",
  "other",
] as const;
