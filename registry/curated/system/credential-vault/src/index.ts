// @ts-nocheck
/**
 * @fileoverview Credential Vault Extension for AgentOS.
 *
 * Provides 5 tools for encrypted credential management — store, retrieve,
 * list, rotate, and import credentials, sealed with AES-256-GCM through
 * `sealSecret` of `@framers/agentos/auth`.
 *
 * Also exports `SealedCredentialStore`, which keeps an account's standalone
 * secrets as sealed text in storage the caller supplies. No tool reaches it:
 * a server calls it with its own keys.
 *
 * @module @framers/agentos-ext-credential-vault
 */

import * as crypto from 'crypto';
import { CredentialVaultService } from './CredentialVaultService.js';
import { CredentialsSetTool } from './tools/set.js';
import { CredentialsGetTool } from './tools/get.js';
import { CredentialsListTool } from './tools/list.js';
import { CredentialsRotateTool } from './tools/rotate.js';
import { CredentialsImportTool } from './tools/import.js';
import { PACKAGE_VERSION } from './packageVersion.js';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface CredentialVaultOptions {
  passphrase?: string;
  secrets?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Secret Resolution
// ---------------------------------------------------------------------------

const PASSPHRASE_SECRET_ID = 'credential-vault.passphrase';

const NO_PASSPHRASE_WARNING =
  'credential-vault: no passphrase is configured (options.passphrase, the ' +
  `${PASSPHRASE_SECRET_ID} secret, or CREDENTIAL_VAULT_PASSPHRASE), so the vault uses a random ` +
  'one for this process. Its key is random per vault either way, and it keeps credentials in memory only.';

/** A passphrase counts as configured only when it is a string with something besides whitespace. */
function configured(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** The configured passphrase, or undefined when none is configured. There is no default passphrase. */
function resolvePassphrase(
  opts: CredentialVaultOptions,
  secrets: Record<string, string>,
  context: ExtensionContext,
): string | undefined {
  return (
    configured(opts.passphrase) ??
    configured(secrets[PASSPHRASE_SECRET_ID]) ??
    configured(hostSecret(context)) ??
    configured(process.env.CREDENTIAL_VAULT_PASSPHRASE)
  );
}

/**
 * The passphrase from the host's secret lookup. getSecret is called as a method of the context, so
 * a host whose lookup reads its own state keeps its receiver. A lookup that throws (some hosts throw
 * for an unknown secret id) counts as no passphrase from the host: resolution goes on to
 * CREDENTIAL_VAULT_PASSPHRASE, and the pack warns when that is unset too.
 */
function hostSecret(context: ExtensionContext): string | undefined {
  if (typeof context.getSecret !== 'function') return undefined;
  try {
    const value: unknown = context.getSecret(PASSPHRASE_SECRET_ID);
    if (value && typeof (value as PromiseLike<unknown>).then === 'function') {
      // The lookup is synchronous by contract. A promise counts as no passphrase, and its
      // rejection is handled here so it cannot end the process as an unhandled rejection.
      (value as PromiseLike<unknown>).then(undefined, () => undefined);
      return undefined;
    }
    return value as string | undefined;
  } catch {
    return undefined;
  }
}

let warnedWithoutLogger = false;

/**
 * Says once that the vault runs without a configured passphrase: through the host's logger when
 * the host passes one (once per pack), otherwise as a Node.js process warning (once per process).
 */
function warnNoPassphrase(logger?: ExtensionContext['logger']): void {
  if (logger && typeof logger.warn === 'function') {
    try {
      logger.warn(NO_PASSPHRASE_WARNING);
      return;
    } catch {
      // A logger that throws (closed, misconfigured) must not stop the pack; the process warning
      // below says it instead.
    }
  }
  if (warnedWithoutLogger) return;
  warnedWithoutLogger = true;
  process.emitWarning(NO_PASSPHRASE_WARNING, { code: 'AGENTOS_CREDENTIAL_VAULT_NO_PASSPHRASE' });
}

// ---------------------------------------------------------------------------
// Extension Context (matches AgentOS extension protocol)
// ---------------------------------------------------------------------------

export interface ExtensionContext {
  options?: Record<string, unknown>;
  secrets?: Record<string, string>;
  /** The host's secret lookup (AgentOS `ExtensionPackContext.getSecret`). */
  getSecret?: (secretId: string) => string | undefined;
  /** The host's logger (AgentOS `ExtensionPackContext.logger`); only its `warn` is used. */
  logger?: { warn?(message: string, ...meta: any[]): void };
}

export interface ExtensionPack {
  name: string;
  version: string;
  descriptors: Array<{ id: string; kind: string; priority?: number; payload: unknown }>;
  onActivate?: () => Promise<void>;
  onDeactivate?: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createExtensionPack(context: ExtensionContext): ExtensionPack {
  const opts = (context.options ?? {}) as CredentialVaultOptions;
  const secrets = opts.secrets ?? context.secrets ?? {};
  let passphrase = resolvePassphrase(opts, secrets, context);
  if (passphrase === undefined) {
    // No public default: a random passphrase for this process, and a warning saying so.
    passphrase = crypto.randomBytes(32).toString('hex');
    warnNoPassphrase(context.logger);
  }

  const service = new CredentialVaultService(passphrase);

  const setTool = new CredentialsSetTool(service);
  const getTool = new CredentialsGetTool(service);
  const listTool = new CredentialsListTool(service);
  const rotateTool = new CredentialsRotateTool(service);
  const importTool = new CredentialsImportTool(service);

  return {
    name: '@framers/agentos-ext-credential-vault',
    version: PACKAGE_VERSION,
    descriptors: [
      { id: 'credentialsSet', kind: 'tool', priority: 50, payload: setTool },
      { id: 'credentialsGet', kind: 'tool', priority: 50, payload: getTool },
      { id: 'credentialsList', kind: 'tool', priority: 50, payload: listTool },
      { id: 'credentialsRotate', kind: 'tool', priority: 50, payload: rotateTool },
      { id: 'credentialsImport', kind: 'tool', priority: 50, payload: importTool },
    ],
    onActivate: async () => {
      await service.initialize();
    },
    onDeactivate: async () => {
      await service.shutdown();
    },
  };
}

// ---------------------------------------------------------------------------
// Public exports
// ---------------------------------------------------------------------------

export { CredentialVaultService } from './CredentialVaultService.js';
export type { CredentialEntry, CredentialInfo, ImportResult } from './CredentialVaultService.js';
export { CredentialSealError } from './sealing.js';
export type { CredentialSealReason } from './sealing.js';
export { ACCESS_GRANT_SECRET_TYPE, SealedCredentialStore } from './SealedCredentialStore.js';
export type {
  AccessOnlyGrant,
  SealedCredentialName,
  SealedCredentialRotation,
  SealedCredentialScope,
} from './SealedCredentialStore.js';
export { CredentialsSetTool } from './tools/set.js';
export { CredentialsGetTool } from './tools/get.js';
export { CredentialsListTool } from './tools/list.js';
export { CredentialsRotateTool } from './tools/rotate.js';
export { CredentialsImportTool } from './tools/import.js';
