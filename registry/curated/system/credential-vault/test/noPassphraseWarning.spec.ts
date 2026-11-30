// @ts-nocheck
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The warning a pack gives when no passphrase is configured and the host passes no usable logger.
// It is once per process, so each test loads a fresh copy of the module.

const savedEnv = process.env.CREDENTIAL_VAULT_PASSPHRASE;

beforeEach(() => {
  vi.resetModules();
  delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedEnv === undefined) delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
  else process.env.CREDENTIAL_VAULT_PASSPHRASE = savedEnv;
});

async function freshCreateExtensionPack() {
  return (await import('../src/index')).createExtensionPack;
}

describe('no-passphrase warning without a host logger', () => {
  it('is one process warning per process, with its code', async () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const createExtensionPack = await freshCreateExtensionPack();
    createExtensionPack({});
    createExtensionPack({ options: {} });

    expect(emit).toHaveBeenCalledTimes(1);
    expect(String(emit.mock.calls[0][0])).toContain('CREDENTIAL_VAULT_PASSPHRASE');
    expect(emit.mock.calls[0][1]).toMatchObject({ code: 'AGENTOS_CREDENTIAL_VAULT_NO_PASSPHRASE' });
  });

  it('falls back to the process warning for a logger without warn', async () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const createExtensionPack = await freshCreateExtensionPack();
    createExtensionPack({ logger: { info: vi.fn() } });

    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('falls back to the process warning when the logger throws, and the pack still builds', async () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const createExtensionPack = await freshCreateExtensionPack();
    const pack = createExtensionPack({
      logger: {
        warn() {
          throw new Error('logger closed');
        },
      },
    });

    expect(pack.name).toBe('@framers/agentos-ext-credential-vault');
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('counts a promise from getSecret as no passphrase and handles its rejection', async () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const createExtensionPack = await freshCreateExtensionPack();
      createExtensionPack({
        getSecret: async () => {
          throw new Error('unknown secret id');
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(unhandled).not.toHaveBeenCalled();
      expect(emit).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
