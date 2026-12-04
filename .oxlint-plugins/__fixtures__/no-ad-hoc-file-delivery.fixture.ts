// oxlint-disable-next-line no-ad-hoc-file-delivery/no-ad-hoc-file-delivery -- fixture covers a camelCase response field
const legacy = { downloadUrl: "https://example.test/", expiry: 10 };
// oxlint-disable-next-line no-ad-hoc-file-delivery/no-ad-hoc-file-delivery -- fixture covers a snake_case response field
const snake = { download_url: "https://example.test/" };
// oxlint-disable-next-line no-ad-hoc-file-delivery/no-ad-hoc-file-delivery -- fixture covers a declared response field
type Legacy = { downloadUrl: string };
// expect-clean: no-ad-hoc-file-delivery/no-ad-hoc-file-delivery
const { downloadUrl } = legacy;
export { downloadUrl, legacy, snake, type Legacy };
