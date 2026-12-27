import { afterEach, describe, expect, it, vi } from 'vitest';

import { newCheckoutId } from './checkout.js';

/** What the server takes: `checkoutId` in server/schemas/index.ts. */
const ACCEPTED = /^[A-Za-z0-9_-]{8,64}$/;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('newCheckoutId', () => {
  it('is new each time, in the form the server takes', () => {
    const ids = [newCheckoutId(), newCheckoutId()];
    ids.forEach((id) => expect(id).toMatch(ACCEPTED));
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('works on a plain http address too, where the browser has no randomUUID', () => {
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => real.getRandomValues(bytes) });

    const ids = [newCheckoutId(), newCheckoutId()];
    ids.forEach((id) => expect(id).toMatch(ACCEPTED));
    expect(ids[0]).not.toBe(ids[1]);
  });
});
