/**
 * @file index.ts
 * @description Stock Media Extension Pack: licensed stock photos and clips through a stock media API.
 *
 * @module @framers/agentos-ext-stock-media
 */

import type { ExtensionPack, ExtensionPackContext } from '@framers/agentos';
import { PACKAGE_NAME, PACKAGE_VERSION } from './packageVersion.js';

/** Builds the pack. */
export function createExtensionPack(_context: ExtensionPackContext): ExtensionPack {
  return { name: PACKAGE_NAME, version: PACKAGE_VERSION, descriptors: [] };
}

export default createExtensionPack;
