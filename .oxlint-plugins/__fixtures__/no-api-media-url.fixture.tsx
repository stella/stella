// Passive regression fixture for `no-raw-api-url/no-api-media-url`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// it regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without
// a directive cover the allow-list and must keep passing.

declare const apiUrl: (path: `/${string}`) => string;
declare const fileId: string;
declare const view: { src: string; onError: () => void };

// oxlint-disable-next-line no-raw-api-url/no-api-media-url -- fixture proves a chat file URL built outside its owner is flagged
const contentUrl = apiUrl(`/user-files/${fileId}/content`);
const exportUrl = apiUrl(`/exports/${fileId}`);

export const _flaggedImage = () => (
  // oxlint-disable-next-line no-raw-api-url/no-api-media-url -- fixture proves an API URL reached through a binding is flagged as an element source
  <img alt="" src={exportUrl} />
);

// expect-clean: no-raw-api-url/no-api-media-url
export const _loadedImage = () => <img alt="" onError={view.onError} src={view.src} />;
export const _openLink = () => <a href={exportUrl}>Smlouva o dílo</a>;

export { contentUrl };
