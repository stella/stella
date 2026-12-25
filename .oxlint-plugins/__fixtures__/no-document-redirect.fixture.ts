// expect-error-fixture
export const fixture = String.raw`
// expect-error: no-document-redirect/no-document-redirect
const thrown = () => redirect({ href: "/workspaces", reloadDocument: true, throw: true });
// expect-error: no-document-redirect/no-document-redirect
const named = () => router.redirect({ to: "/workspaces", reloadDocument: true });
// expect-clean: no-document-redirect/no-document-redirect
const inPage = () => redirect({ to: "/workspaces", replace: true, throw: true });
// expect-clean: no-document-redirect/no-document-redirect
const opened = async () => await openDocument("/workspaces");
// expect-clean: no-document-redirect/no-document-redirect
const pressed = async () => await navigate({ to: "/auth", reloadDocument: true });
`;
