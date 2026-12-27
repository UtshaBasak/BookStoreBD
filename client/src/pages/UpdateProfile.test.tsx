/** "Add your bKash number first" leads here: to that field, ready to type. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SnackbarProvider } from 'notistack';
import { MemoryRouter } from 'react-router-dom';

import UpdateProfile from './UpdateProfile.js';
import { setSession } from '../utils/auth.js';

const PROFILE = { _id: 'u1', email: 'reader@example.com', username: 'reader', role: 'user', address: '', phone: '', bkashMerchant: '' };

const show = (entry: string) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SnackbarProvider>
        <MemoryRouter initialEntries={[entry]}>
          <UpdateProfile />
        </MemoryRouter>
      </SnackbarProvider>
    </QueryClientProvider>
  );

beforeEach(() => {
  setSession({ token: 'a-token', user: { email: PROFILE.email, role: 'user' } });
  // jsdom lays nothing out, so it has no scrolling.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>((input) =>
      Promise.resolve(String(input).includes('/user/profile') ? Response.json(PROFILE) : Response.json({ message: 'not here' }, { status: 404 }))
    )
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

describe('arriving at the profile form', () => {
  it('puts the cursor in the bKash field when sent there for it', async () => {
    show('/update-profile#bkash');
    await waitFor(() => expect(screen.getByLabelText(/bkash merchant number/i)).toHaveFocus());
  });

  it('leaves the cursor alone otherwise', async () => {
    show('/update-profile');
    expect(await screen.findByDisplayValue('reader')).toBeInTheDocument();
    expect(screen.getByLabelText(/bkash merchant number/i)).not.toHaveFocus();
  });
});
