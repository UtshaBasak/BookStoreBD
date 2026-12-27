import { createHash } from 'crypto';

import type { Request, Response } from 'express';

/** What a stored image is allowed to be, whatever the record claims. */
export const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const DATA_URI = /^data:([\w/+.-]+);base64,(.*)$/s;

/**
 * Serves one stored image as an image.
 *
 * Images uploaded without image hosting are kept on the document as base64.
 * Served as their own request rather than inside JSON, they are cached,
 * revalidated with an ETag, and fetched only when looked at.
 *
 * An image only some people may see is served with `isPrivate`: no browser, and
 * no cache on the way, may then keep a copy of it.
 *
 * Returns false when there is nothing to serve, so the caller can 404 in
 * whatever words suit it.
 */
export const serveStoredImage = (
  req: Request,
  res: Response,
  image: unknown,
  { isPrivate = false }: { isPrivate?: boolean } = {}
): boolean => {
  // Before any answer, so that a redirect, a 304 and a 404 say it too.
  if (isPrivate) res.setHeader('Cache-Control', 'private, no-store');

  if (typeof image !== 'string' || image.length === 0) return false;

  // Hosted elsewhere: it is already an address, so send the caller there.
  if (/^https?:\/\//.test(image)) {
    res.redirect(302, image);
    return true;
  }

  const match = DATA_URI.exec(image);
  // The type is read from the record, and a record written before uploads were
  // type-checked could say anything. Only image types are served.
  if (!match || !IMAGE_TYPES.has(match[1])) return false;

  const bytes = Buffer.from(match[2], 'base64');
  const etag = `"${createHash('sha256').update(bytes).digest('base64url')}"`;

  if (req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return true;
  }

  res.setHeader('ETag', etag);
  // Replaceable, so not immutable - but a day of cache with revalidation after
  // it costs one 304 rather than a re-download.
  if (!isPrivate) res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type(match[1]).send(bytes);
  return true;
};

export default serveStoredImage;
