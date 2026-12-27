/**
 * The proxies between a visitor and this server, whose addresses in
 * X-Forwarded-For are skipped to find the visitor.
 *
 * On Render a request passes through Cloudflare, then Render's own proxies on
 * private addresses. Both are listed: trusting only the private ones would
 * make req.ip a Cloudflare edge, so everyone reaching the site through the
 * same edge would share a rate limit. Express reads the header from the right,
 * skipping every address listed
 * here, and takes the first one that is not: the visitor. Whatever a client
 * writes into the header itself sits further left and is never reached.
 *
 * Cloudflare's ranges are published at https://www.cloudflare.com/ips/ and
 * change rarely; these were taken from there on 29 September 2026. If
 * Cloudflare adds a range, visitors reaching the site through it are counted
 * by that edge's address until it is added here - a looser limit, not a
 * broken site.
 *
 * SonarQube asks of every fixed address whether it is safe. These are: they are
 * public, and trusting them is what this file is for. Hence the NOSONAR marks.
 */
const CLOUDFLARE_V4 = [
  '173.245.48.0/20', // NOSONAR
  '103.21.244.0/22', // NOSONAR
  '103.22.200.0/22', // NOSONAR
  '103.31.4.0/22', // NOSONAR
  '141.101.64.0/18', // NOSONAR
  '108.162.192.0/18', // NOSONAR
  '190.93.240.0/20', // NOSONAR
  '188.114.96.0/20', // NOSONAR
  '197.234.240.0/22', // NOSONAR
  '198.41.128.0/17', // NOSONAR
  '162.158.0.0/15', // NOSONAR
  '104.16.0.0/13', // NOSONAR
  '104.24.0.0/14', // NOSONAR
  '172.64.0.0/13', // NOSONAR
  '131.0.72.0/22', // NOSONAR
];

const CLOUDFLARE_V6 = [
  '2400:cb00::/32', // NOSONAR
  '2606:4700::/32', // NOSONAR
  '2803:f800::/32', // NOSONAR
  '2405:b500::/32', // NOSONAR
  '2405:8100::/32', // NOSONAR
  '2a06:98c0::/29', // NOSONAR
  '2c0f:f248::/32', // NOSONAR
];

/** For `app.set('trust proxy', ...)`: private networks, then Cloudflare. */
export const TRUSTED_PROXIES = ['loopback', 'linklocal', 'uniquelocal', ...CLOUDFLARE_V4, ...CLOUDFLARE_V6];
