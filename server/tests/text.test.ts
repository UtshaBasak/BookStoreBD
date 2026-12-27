/**
 * The text helpers, and the two assistant functions that clean text: each gives
 * the answer it should, and gives it at once however long or awkward the input.
 */
import { describe, expect, it } from 'vitest';

import { cleanReply, plainlyOffTopic } from '../utils/assistant/engine.js';
import { byCharCode, maskCredentials, withoutTrailingSlashes } from '../utils/text.js';

/** Long enough that a pattern which backtracks over it takes seconds, not milliseconds. */
const LONG = 100_000;
const MOMENT_MS = 1000;

const timed = (work: () => unknown): number => {
  const start = performance.now();
  work();
  return performance.now() - start;
};

describe('withoutTrailingSlashes', () => {
  it.each([
    ['https://example.com/', 'https://example.com'],
    ['https://example.com///', 'https://example.com'],
    ['https://example.com/a/b', 'https://example.com/a/b'],
    ['///', ''],
    ['', ''],
  ])('%j becomes %j', (given, expected) => {
    expect(withoutTrailingSlashes(given)).toBe(expected);
  });

  it('is quick with a long run of slashes that is not at the end, as an Origin header could hold', () => {
    expect(timed(() => withoutTrailingSlashes(`${'/'.repeat(LONG)}x`))).toBeLessThan(MOMENT_MS);
  });
});

describe('maskCredentials', () => {
  /** Put together here, so no whole address with a password in it is written down for a secret scanner to find. */
  const uri = (scheme: string, login: string, rest: string): string => [scheme, login, login && '@', rest].join('');
  const LOGIN = ['someone', 'something'].join(':');

  it.each([
    ['one host', 'mongodb+srv://', 'cluster.example.com/shop'],
    ['several hosts', 'mongodb://', 'a.example.com:27017,b.example.com:27017/shop'],
    ['no scheme', '', 'cluster.example.com'],
  ])('hides the login: %s', (_name, scheme, rest) => {
    expect(maskCredentials(uri(scheme, LOGIN, rest))).toBe(uri(scheme, '***', rest));
  });

  it('leaves an address with no login as it is', () => {
    const plain = uri('mongodb://', '', '127.0.0.1:27017/shop');
    expect(maskCredentials(plain)).toBe(plain);
  });

  it('hides all of a password that holds an unescaped @ or /', () => {
    expect(maskCredentials(uri('mongodb://', `${LOGIN}@two/three`, 'db.example.com/shop'))).toBe(uri('mongodb://', '***', 'db.example.com/shop'));
  });
});

describe('byCharCode', () => {
  it('orders as a plain sort does, which the stored fingerprints rely on: capitals first, and no number sense', () => {
    expect(['b2', 'a10', 'a9', 'B1', '65f0', '65e9', 'a9', '_x', 'é'].sort(byCharCode)).toEqual([
      '65e9', '65f0', 'B1', '_x', 'a10', 'a9', 'a9', 'b2', 'é',
    ]);
  });
});

describe('plainlyOffTopic', () => {
  it.each(['Translate this into French', 'solve this equation for me', '12 x 4', '12+4=', 'what is 12 * 4 = ?', '7 ÷ 2?'])(
    'turns away %j',
    (message) => {
      expect(plainlyOffTopic(message)).toBe(true);
    }
  );

  it.each(['translate this book', 'my number is 01712345678', '3 - 5 days, is that right', 'hello'])('lets %j through', (message) => {
    expect(plainlyOffTopic(message)).toBe(false);
  });

  it('is quick with a sum followed by a great many spaces', () => {
    expect(timed(() => plainlyOffTopic(`1+1${' '.repeat(LONG)}x`))).toBeLessThan(MOMENT_MS);
  });
});

describe('cleanReply', () => {
  it('drops spaces at the ends of lines and runs of blank lines', () => {
    expect(cleanReply('One.  \t\nTwo.\n \n\n\nThree. ')).toBe('One.\nTwo.\n\nThree.');
  });

  it('is quick with a great many spaces inside a line', () => {
    expect(timed(() => cleanReply(`a${' '.repeat(LONG)}b`))).toBeLessThan(MOMENT_MS);
  });
});
