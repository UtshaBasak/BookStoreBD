/**
 * The most valuable of the toasts, tested through the page that shows it.
 *
 * A visitor who is not signed in taps "Add to Cart" on the homepage. What used
 * to happen was `alert('Please sign in to use cart.')`: a modal box, with no
 * way to sign in, at the exact moment somebody wanted to buy something.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SnackbarProvider } from 'notistack';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import type { Book } from '@shared/api.js';

import Homepage from './Homepage.js';
import { keys } from '../hooks/queries.js';

// The page opens a socket on mount to count unread chats. Nothing here is
// about the socket, and a real one would try to reach a server.
vi.mock('socket.io-client', () => ({
  io: () => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn(), disconnect: vi.fn() }),
}));

const BOOK = {
  _id: 'book-1',
  title: 'The C++ Programming Language',
  author: 'Bjarne Stroustrup',
  price: 1200,
  stock: 5,
  bookType: 'new',
  images: [],
  createdAt: '2026-01-01T00:00:00.000Z',
} as unknown as Book;

const renderHomepage = (books: Book[] = [BOOK]) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // Seeded rather than fetched: the request is not what is being tested, and a
  // page with no books has no "Add to Cart" button to click. The strip asks
  // the API for the newest twelve, rather than filtering the whole catalogue.
  queryClient.setQueryData(keys.featured(12), books);
  // The shelves wait for both requests, so neither can push the other down.
  queryClient.setQueryData(keys.sections, {
    deals: [], trending: [], popular: [], bestsellers: [], topRated: [], budget: [], discover: [], writers: [], categories: [],
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <SnackbarProvider>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Homepage />} />
            <Route path="/sign-in" element={<h1>Sign in page</h1>} />
          </Routes>
        </MemoryRouter>
      </SnackbarProvider>
    </QueryClientProvider>
  );
};

beforeEach(() => {
  // Signed out: `setup.ts` clears localStorage, which is where the session
  // lives. Any query that slips through should fail rather than reach out.
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no network in tests')));
});

describe('the homepage, signed out', () => {
  it('offers a way to sign in when the cart is used', async () => {
    renderHomepage();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to Cart' }));

    const toast = await screen.findByRole('alert');
    expect(toast).toHaveTextContent('Sign in to use your cart.');
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('takes the visitor there when they accept', async () => {
    renderHomepage();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to Cart' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('heading', { name: 'Sign in page' })).toBeInTheDocument();
  });

  it('leaves the page usable while the message is up', async () => {
    renderHomepage();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to Cart' }));
    await screen.findByRole('alert');

    // The book is still there to be clicked, which is the whole difference
    // between a toast and the modal box this replaced.
    expect(screen.getByText(BOOK.title)).toBeVisible();
  });
});

describe('a shop with no books yet', () => {
  it('says so, and offers a way to list one, instead of an empty strip with two arrows', () => {
    renderHomepage([]);

    expect(screen.getByText('No books on the shelf yet.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'List a book' })).toHaveAttribute('href', '/add-book');
    expect(screen.queryByRole('button', { name: 'Scroll Latest books left' })).not.toBeInTheDocument();
  });

  it('shows the strip as usual once there are books', () => {
    renderHomepage();

    expect(screen.queryByText('No books on the shelf yet.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Scroll Latest books left' })).toBeInTheDocument();
  });
});

describe('the first shelves', () => {
  it('wait for each other, so Quick deals cannot push Latest books down the screen', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(keys.featured(12), [BOOK]); // Latest is in; Quick deals is not
    render(
      <QueryClientProvider client={queryClient}>
        <SnackbarProvider>
          <MemoryRouter>
            <Homepage />
          </MemoryRouter>
        </SnackbarProvider>
      </QueryClientProvider>
    );

    expect(screen.queryByRole('heading', { name: /Latest books/ })).not.toBeInTheDocument();
    expect(document.querySelector('.shelf[aria-busy="true"]')).toBeInTheDocument();
  });
});

describe('the categories menu', () => {
  it('closes on Escape, wherever the focus is', async () => {
    renderHomepage();
    const chip = screen.getByRole('button', { name: /categories/i });

    // Opened by the pointer alone, so the focus is not in the menu.
    await userEvent.hover(chip);
    expect(chip).toHaveAttribute('aria-expanded', 'true');
    expect(document.body).toHaveFocus();
    await userEvent.keyboard('{Escape}');

    expect(chip).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('the header', () => {
  it('names the shop BookStoreBD, as everywhere else', () => {
    renderHomepage();

    // A link now, so it can be opened in a new tab like any other.
    const home = screen.getByRole('link', { name: 'BookStoreBD home' });
    expect(home).toHaveTextContent(/^BookStoreBD$/);
    expect(home).toHaveAttribute('href', '/');
  });
});
