/**
 * The signed-in frame (sidebar, inspector, chat and their registrations). It
 * loads only once a member is known, so sign-in and pages for visitors never
 * evaluate it. The signed-in route asks for it beside its own data; the frame
 * host renders what that load brings.
 */
export const loadMemberFrame = async () => {
  const module = await import("@/routes/-protected-app");
  return { default: module.ProtectedAppFrame };
};
