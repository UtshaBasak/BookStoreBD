/** A web address with no `/` at its end, so joining a path to it never makes a double slash. */
export const withoutTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
};

/**
 * Whether text has the shape of an e-mail address: something, an `@`, and a
 * domain with a dot in it. A hint while typing; the server decides.
 */
export const looksLikeEmail = (value: string): boolean => /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(value);
