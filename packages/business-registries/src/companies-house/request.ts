export const COMPANIES_HOUSE_BASE =
  "https://api.company-information.service.gov.uk";

export const buildAuthHeader = (apiKey: string): string => {
  // HTTP Basic: base64("<key>:"). Use the Web standard `btoa` so the
  // package stays edge-runtime portable (Cloudflare Workers, Deno)
  // — Companies House keys are ASCII, so the legacy-encoding caveat
  // does not apply.
  const token = btoa(`${apiKey}:`);
  return `Basic ${token}`;
};
