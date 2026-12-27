/** Small text helpers that do their work without a regular expression, so no input can make one slow. */

/** An address with no `/` at its end, so joining a path to it never makes a double slash. */
export const withoutTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
};

/**
 * A connection string that is safe to print: everything between `://` and the
 * last `@` is masked. The last one, because a password typed without escaping
 * may hold an `@` of its own - better to mask too much than half a password.
 */
export const maskCredentials = (uri: string): string => {
  const at = uri.lastIndexOf('@');
  if (at === -1) return uri;
  const scheme = uri.indexOf('://');
  const start = scheme === -1 || scheme > at ? 0 : scheme + 3;
  return `${uri.slice(0, start)}***${uri.slice(at)}`;
};

/**
 * Sorts by character code, as `sort()` does with nothing given, but saying so.
 * For ids and codes, where the order must be the same on every machine;
 * `localeCompare` depends on the locale.
 */
export const byCharCode = (a: string, b: string): number => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};
