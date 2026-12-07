// @ts-nocheck
/**
 * Type declarations for @framers/agentos-extensions registry catalog.
 * @module @framers/agentos-extensions
 */

export interface ExtensionAuthor {
  name: string;
  email?: string;
  url?: string;
}

export interface ExtensionEntry {
  id: string;
  name: string;
  package: string;
  version: string;
  category: string;
  /**
   * The pack's folder in this repository (`registry/curated/<category>/<name>`), or `npm:<package>` for a pack
   * published to npm from another source tree, which no folder here holds.
   */
  path: string;
  description: string;
  author?: ExtensionAuthor;
  features: string[];
  tools: string[];
  keywords: string[];
  npm?: string;
  /** The pack's folder on GitHub; absent for a pack published from another source tree. */
  repository?: string;
  verified: boolean;
  verifiedAt?: string;
  verificationChecklistVersion?: string;
  downloads: number;
}

export interface TemplateEntry {
  id: string;
  name: string;
  package: string;
  version: string;
  path: string;
  description: string;
  repository?: string;
}

export interface RegistryStats {
  totalExtensions: number;
  curatedCount: number;
  communityCount: number;
  templateCount: number;
  totalDownloads: number;
}

export interface ExtensionRegistry {
  version: string;
  updated: string;
  categories: {
    templates: string[];
    curated: string[];
    community: string[];
  };
  extensions: {
    curated: ExtensionEntry[];
    community: ExtensionEntry[];
    templates: TemplateEntry[];
  };
  stats: RegistryStats;
}

declare const registry: ExtensionRegistry;
export default registry;
