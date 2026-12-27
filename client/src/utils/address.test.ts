import { describe, expect, it } from 'vitest';

import { looksLikeEmail, withoutTrailingSlashes } from './address.js';

describe('withoutTrailingSlashes', () => {
  it.each([
    ['/api', '/api'],
    ['/api/', '/api'],
    ['https://api.example.com//', 'https://api.example.com'],
    ['', ''],
  ])('%j becomes %j', (given, expected) => {
    expect(withoutTrailingSlashes(given)).toBe(expected);
  });
});

describe('looksLikeEmail', () => {
  it.each(['reader@example.com', 'first.last+books@mail.example.co.uk', 'পাঠক@example.com'])('accepts %s', (value) => {
    expect(looksLikeEmail(value)).toBe(true);
  });

  it.each(['', 'reader', 'reader@', '@example.com', 'reader@example', 'a b@example.com', 'a@b@example.com', 'reader@example.', 'reader@example..com'])(
    'refuses %j',
    (value) => {
      expect(looksLikeEmail(value)).toBe(false);
    }
  );

  it('is quick with a long address that is not one', () => {
    const start = performance.now();
    looksLikeEmail(`a@${'.'.repeat(100_000)}@`);
    looksLikeEmail(`a@${'b.'.repeat(50_000)}@`);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
