export type PageMember = {
  readonly userId: string;
  readonly organizationId: string | null;
};

// The member this page last read. A session read that finds nobody leaves it:
// the page may still hold what that member typed. A visitor who never signed
// in has no session to lose.
let pageMember: PageMember | null = null;

export const readPageMember = (): PageMember | null => pageMember;

export const setPageMember = (member: PageMember | null): void => {
  pageMember = member;
};
