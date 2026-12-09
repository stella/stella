export const JUSTICE_ORIGIN = "https://or.justice.cz";

const UI = `${JUSTICE_ORIGIN}/ias/ui/`;
const SEARCH_PAGE: URL = new URL("rejstrik-$firma", UI);
const LIST_PAGE = new URL("vypis-sl-firma", UI);
const DETAIL_PAGE = new URL("vypis-sl-detail", UI);
const DOWNLOAD_PAGE = new URL("/ias/content/download", JUSTICE_ORIGIN);
const DECIMAL_ID = /^[1-9]\d{0,14}$/u;
const TOKEN = /^[0-9a-f]{32}$/iu;
/** A filing id: the portal's document, subject and record numbers. */
export const SBIRKA_FILING_ID_PATTERN: RegExp =
  /^cz-sbirka:([1-9]\d{0,14}):([1-9]\d{0,14}):([1-9]\d{0,14})$/u;
const FILING_ID = SBIRKA_FILING_ID_PATTERN;
const ATTACHMENT_ID = /^cz-sbirka-attachment:[0-9a-f]{64}$/u;

export const isSbirkaFilingId = (id: string): boolean => FILING_ID.test(id);
export const isSbirkaAttachmentId = (id: string): boolean =>
  ATTACHMENT_ID.test(id);
export const isSubjectId = (id: string): boolean => DECIMAL_ID.test(id);

type FilingAddress = {
  document: string;
  subject: string;
  record: string;
};

const addressFromId = (id: string): FilingAddress | null => {
  const match = FILING_ID.exec(id);
  const [, document, subject, record] = match ?? [];
  return document === undefined || subject === undefined || record === undefined
    ? null
    : { document, subject, record };
};

const samePortalPath = (url: URL, page: URL): boolean =>
  url.origin === JUSTICE_ORIGIN &&
  url.username === "" &&
  url.password === "" &&
  url.hash === "" &&
  url.pathname === page.pathname;

export const searchUrl = (ico: string): URL =>
  new URL(`?ico=${ico}`, SEARCH_PAGE);

export const listUrl = (subject: string): URL =>
  new URL(`?subjektId=${subject}`, LIST_PAGE);

export const detailUrl = (id: string): URL | null => {
  const address = addressFromId(id);
  if (address === null) {
    return null;
  }
  const { document, subject, record } = address;
  return new URL(
    `?dokument=${document}&subjektId=${subject}&spis=${record}`,
    DETAIL_PAGE,
  );
};

export const subjectFromLink = (href: string): string | null => {
  const url = URL.parse(href, LIST_PAGE.href);
  if (
    url === null ||
    !samePortalPath(url, LIST_PAGE) ||
    url.searchParams.size !== 1
  ) {
    return null;
  }
  const subject = url.searchParams.get("subjektId");
  return subject !== null && isSubjectId(subject) ? subject : null;
};

export const filingIdFromLink = (
  href: string,
  subjectId: string,
): string | null => {
  const url = URL.parse(href, DETAIL_PAGE.href);
  if (
    url === null ||
    !samePortalPath(url, DETAIL_PAGE) ||
    url.searchParams.size !== 3
  ) {
    return null;
  }
  const document = url.searchParams.get("dokument");
  const subject = url.searchParams.get("subjektId");
  const record = url.searchParams.get("spis");
  return document !== null &&
    isSubjectId(document) &&
    subject === subjectId &&
    record !== null &&
    isSubjectId(record)
    ? `cz-sbirka:${document}:${subject}:${record}`
    : null;
};

export const downloadUrl = (href: string): URL | null => {
  const url = URL.parse(href, DOWNLOAD_PAGE.href);
  if (
    url === null ||
    !samePortalPath(url, DOWNLOAD_PAGE) ||
    url.searchParams.size !== 1
  ) {
    return null;
  }
  const token = url.searchParams.get("id");
  return token !== null && TOKEN.test(token) ? url : null;
};

export const redirectUrl = (location: string, from: URL): URL | null => {
  const url = URL.parse(location, from.href);
  if (url === null || !samePortalPath(url, from)) {
    return null;
  }
  if (from.pathname === DOWNLOAD_PAGE.pathname) {
    return downloadUrl(url.href);
  }
  url.searchParams.sort();
  const original = new URL(from);
  original.searchParams.sort();
  // A page redirect cannot change the company or filing being read.
  return url.search === original.search ? url : null;
};
