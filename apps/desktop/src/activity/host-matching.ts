// Ported from screenpipe's crates/screenpipe-a11y/src/url_filter.rs at commit 892199f7 (MIT, see NOTICE).

/** Match a canonical host at a domain label boundary. IPs match exactly. */
export const hostMatchesDomain = (host: string, domain: string) =>
  host === domain ||
  (!/^(?:\[|(?:\d+\.){3}\d+$)/u.test(domain) && host.endsWith(`.${domain}`));
