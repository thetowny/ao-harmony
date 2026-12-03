/**
 * Shared positive/negative host fixtures for the three :3001 red-line
 * implementations:
 *   - web/src/api/security.ts
 *   - web/server/aoProxyCore.mjs
 *   - harmony/entry/src/main/ets/bridge/SecurityGuard.ets
 *
 * The ArkTS predicate is exercised by `hvigorw` compilation plus the
 * source-contract test; these fixtures drive the two executable JS layers and
 * document the exact spellings the native parser must classify identically.
 */
export const BLOCKED_LOOPBACK_HOSTS: string[] = [
  '127.0.0.1',
  '127.0.0.2',
  '127.255.255.254',
  '127.1',
  '2130706433',
  'localhost',
  'localhost.',
  'LOCALHOST.',
  'sub.localhost',
  '0.0.0.0',
  '0',
  '::1',
  '[::1]',
  '0:0:0:0:0:0:0:1',
  '::',
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '::ffff:7f00:0001',
  '::ffff:127.42.0.1',
  '0:0:0:0:0:ffff:7f00:1',
  '::ffff:0.0.0.0',
  '::ffff:0:0',
  '::127.0.0.1',
];

export const ALLOWED_HOSTS: string[] = [
  '192.168.1.100',
  '10.0.0.1',
  '8.8.8.8',
  'example.com',
  'localhost.evil.com',
  'notlocalhost',
  '127.0.0.1.evil.com',
  '::ffff:192.168.1.10',
  '2001:db8::1',
];

/** Builds an absolute URL while bracketing raw IPv6 literals. */
export function hostToUrl(host: string, port = 3001, protocol = 'http'): string {
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${protocol}://${bracketed}:${port}`;
}
