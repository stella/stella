// expect-error-fixture
export const fixture = String.raw`
let total = 0;
let cache: number | undefined;
declare function read(value?: number): Promise<number>;
async function update() {
  // expect-error: no-suspended-shared-write/no-suspended-shared-write
  total += await read();
  // expect-error: no-suspended-shared-write/no-suspended-shared-write
  total = total + await read() + await read();
  // expect-error: no-suspended-shared-write/no-suspended-shared-write
  total = await read(total);
  // expect-error: no-suspended-shared-write/no-suspended-shared-write
  cache ??= await read();
  // expect-clean: no-suspended-shared-write/no-suspended-shared-write
  total = (await read()) + total;
  // expect-clean: no-suspended-shared-write/no-suspended-shared-write
  total = cache ? total : await read();
  // expect-error: no-suspended-shared-write/no-suspended-shared-write
  total = total ? 0 : await read();
  // expect-clean: no-suspended-shared-write/no-suspended-shared-write
  total = await Promise.resolve().then(() => total);
  let local = 0;
  // expect-clean: no-suspended-shared-write/no-suspended-shared-write
  local += await read();
  // expect-clean: no-suspended-shared-write/no-suspended-shared-write
  total = await read();
}
function* advance() {
  // expect-error: no-suspended-shared-write/no-suspended-shared-write
  total += yield 1;
}
`;
