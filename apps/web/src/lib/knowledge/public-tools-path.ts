// Every address of the published tools comes from here. Free of imports, so
// the crawl policy and the scripts that read it can use it outside the app.

/** Where the published tools' own pages live. The address itself is an
 *  organization's own page, so their list has one beside it. */
const PUBLIC_TOOLS_PATH = "/knowledge/tools";

/** The published tools' list. */
export const PUBLIC_TOOLS_CATALOGUE_PATH = `${PUBLIC_TOOLS_PATH}/catalogue`;

export const PUBLIC_TOOLS_CONTRIBUTE_PATH = `${PUBLIC_TOOLS_PATH}/contribute`;

export const publicToolPath = (slug: string): `/${string}` =>
  `${PUBLIC_TOOLS_PATH}/${slug}`;

/** The tool's page with the intent to add it, kept through sign-in. */
export const publicToolInstallPath = (slug: string): `/${string}` =>
  `${publicToolPath(slug)}?install=1`;

export const publicToolDownloadPath = (slug: string): `/${string}` =>
  `${publicToolPath(slug)}/download`;

export const isPublicToolDownloadPath = (pathname: string): boolean => {
  const normalized = pathname.replace(/\/$/u, "");
  const slug = normalized.split("/").at(-2);
  return (
    slug !== undefined &&
    slug !== "" &&
    normalized === publicToolDownloadPath(slug)
  );
};
