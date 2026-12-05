// @ts-nocheck
/**
 * @file Stored password hashes stay verifiable across bcrypt releases.
 *
 * The adapter hashes with bcrypt's `$2b$` format. Hashes written by earlier releases of
 * this pack (bcrypt 5) and by other bcrypt implementations (`$2a$`) must keep verifying
 * after the library moves to a new major. The fixed vectors below are the ones bcrypt's own
 * test suite pins in both 5.1.1 and 6.0.0 (test/implementation.test.js and
 * test/sync.test.js); the `$2b$` rows are the same hashes with the `b` minor version, which
 * bcrypt computes identically for passwords shorter than 72 bytes.
 */

import { describe, it, expect } from 'vitest';
import { JWTAuthAdapter } from '../src/adapters/JWTAuthAdapter.js';

const STORED_HASHES: ReadonlyArray<readonly [string, string]> = [
  ['U*U', '$2a$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW'],
  ['U*U*U', '$2a$05$XXXXXXXXXXXXXXXXXXXXXOAcXxm9kjPGEMsLznoKqmqw7tc8WCx4a'],
  [
    '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
    '$2a$05$abcdefghijklmnopqrstuu5s2v8.iXieOjg/.AySBTTZIIVFJeBui',
  ],
  ['envy1362987212538', '$2a$10$XOPbrlUPQdwdJUpSrIF6X.LbE14qsMmKGhM1A8W9iqaG3vv1BD7WC'],
  ['U*U', '$2b$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW'],
  ['envy1362987212538', '$2b$10$XOPbrlUPQdwdJUpSrIF6X.LbE14qsMmKGhM1A8W9iqaG3vv1BD7WC'],
];

describe('password hashes written by earlier bcrypt releases', () => {
  const auth = new JWTAuthAdapter({ jwtSecret: 'test-secret-key-for-testing', bcryptSaltRounds: 4 });

  it.each(STORED_HASHES)('verifies %s against its stored hash %s', async (password, hash) => {
    await expect(auth.verifyPassword(password, hash)).resolves.toBe(true);
  });

  it.each(STORED_HASHES)('refuses a different password for the stored hash of %s', async (password, hash) => {
    await expect(auth.verifyPassword(`x${password.slice(1)}`, hash)).resolves.toBe(false);
  });

  it('writes new hashes in the $2b$ format at the configured cost, which verify', async () => {
    const hash = await auth.hashPassword('correct horse battery staple');
    expect(hash).toMatch(/^\$2b\$04\$[./A-Za-z0-9]{53}$/);
    await expect(auth.verifyPassword('correct horse battery staple', hash)).resolves.toBe(true);
  });
});
