const objectKeys = new WeakMap<object, number>();
const objectKeyCounter = { next: 0 };

/**
 * A number that names `value`, where a key must be primitive: an object keeps
 * its number, and no two objects share one.
 */
export const objectKey = (value: object): number => {
  const known = objectKeys.get(value);
  if (known !== undefined) {
    return known;
  }
  objectKeyCounter.next += 1;
  objectKeys.set(value, objectKeyCounter.next);
  return objectKeyCounter.next;
};
