import { usePermissions } from "@/hooks/use-permissions";

/** Whether the member may change a contact's details; others read them. */
export const useCanEditContact = () => usePermissions({ contact: ["update"] });
