// oxlint-disable-next-line no-direct-ai-config-write/no-direct-ai-config-write -- fixture: clearing the configuration names no revision
const _cleared = { aiConfigEncrypted: null };
declare const _stored: { aiConfigIv: string | null };
// oxlint-disable-next-line no-direct-ai-config-write/no-direct-ai-config-write -- fixture: member mutation bypasses the owner
_stored.aiConfigIv = null;
// expect-clean: no-direct-ai-config-write/no-direct-ai-config-write
const _read = { aiConfigEncrypted: true, aiConfigIv: true };
export const __aiConfigWriteFixture = { _cleared, _read };
