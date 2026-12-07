#!/usr/bin/env node

/**
 * Script to update the extension registry
 * Scans all directories and updates registry.json
 *
 *   node scripts/update-registry.js               # this repository: its registry.json, from its own tree
 *   node scripts/update-registry.js --root <dir>  # <dir>/registry.json, from <dir>/registry and <dir>/templates
 *   node scripts/update-registry.js --published-elsewhere-versions <file>  # with the versions of the packs below
 *
 * The catalog lists each pack with a folder under registry/curated or registry/community, each template, and each
 * pack registry/published-elsewhere.json lists: a pack published to npm from its own source tree, which has no folder
 * here. Such an entry's `path` is `npm:<package>` and its `version` is npm's `latest`, read by the release plan's apply
 * and handed over in --published-elsewhere-versions (a JSON object of package name to version); without that file
 * the version the existing registry.json gives the package is kept, and a package neither names is left out of the
 * catalog, with a line in the log. A listed package that also has a folder here fails the run.
 *
 * --root lets the release regenerate the catalog in a checkout where it has placed the published copy first, and
 * lets the tests run the generator on a workspace outside the repository. An option it does not know, or --root
 * with no folder, fails before anything is read or written.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseArgs } from 'util';
import { readPublishedElsewhere } from './release-plan.mjs';
import { stabilizeRegistry } from './registry-stability.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const { values } = parseArgs({ options: { root: { type: 'string' }, 'published-elsewhere-versions': { type: 'string' } } });
if (values.root === '') {
  console.error('update-registry: --root names no folder');
  process.exit(1);
}
if (values['published-elsewhere-versions'] === '') {
  console.error('update-registry: --published-elsewhere-versions names no file');
  process.exit(1);
}
const rootDir = values.root === undefined ? path.join(__dirname, '..') : path.resolve(values.root);
const registryPath = path.join(rootDir, 'registry.json');
const leftOut = [];
const leftOutUnversioned = [];

/**
 * The versions --published-elsewhere-versions names, by package; an empty map without the option. A file that does
 * not parse or is not an object of package names to x.y.z versions fails the run.
 * @returns {Map<string, string>}
 */
function readElsewhereVersions() {
  const file = values['published-elsewhere-versions'];
  if (file === undefined) return new Map();
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (error) {
    throw new Error(`--published-elsewhere-versions ${file} could not be read: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`--published-elsewhere-versions ${file} is not an object of package names to versions`);
  }
  const versions = new Map();
  for (const [name, version] of Object.entries(parsed)) {
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
      throw new Error(`--published-elsewhere-versions ${file} gives ${name} the version ${JSON.stringify(version)}, which is not a version`);
    }
    versions.set(name, version);
  }
  return versions;
}

/** The version the existing registry.json gives `name`, from any of its lists; null when it lists none. */
function previousVersionOf(previous, name) {
  for (const group of Object.values(previous?.extensions || {})) {
    for (const entry of Array.isArray(group) ? group : []) {
      if (entry && entry.package === name && typeof entry.version === 'string') return entry.version;
    }
  }
  return null;
}

/**
 * Whether a package is private. npm never serves a private package, and a consumer installs a catalog entry by its
 * package name and version, so a private package gets no entry; the run's log names each one left out.
 * @param {{ name?: string, private?: boolean }} packageJson
 */
function leftOutAsPrivate(packageJson) {
  if (packageJson.private !== true) return false;
  leftOut.push(packageJson.name);
  return true;
}

function listSubdirectories(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  return fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * @param {object | null} previous The existing registry.json, or null when there is none.
 */
function scanExtensions(previous) {
  const curatedDir = path.join(rootDir, 'registry', 'curated');
  const communityDir = path.join(rootDir, 'registry', 'community');

  const registry = {
    version: '1.0.0',
    updated: new Date().toISOString(),
    categories: {
      templates: [],
      curated: listSubdirectories(curatedDir),
      community: listSubdirectories(communityDir)
    },
    extensions: {
      curated: [],
      community: [],
      templates: []
    },
    stats: {
      totalExtensions: 0,
      curatedCount: 0,
      communityCount: 0,
      templateCount: 0,
      totalDownloads: 0
    }
  };
  
  // Scan templates
  const templatesDir = path.join(rootDir, 'templates');
  if (fs.existsSync(templatesDir)) {
    fs.readdirSync(templatesDir).forEach(template => {
      const templatePath = path.join(templatesDir, template);
      const packageJsonPath = path.join(templatePath, 'package.json');
      
      if (fs.existsSync(packageJsonPath)) {
        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
        if (leftOutAsPrivate(packageJson)) return;
        registry.categories.templates.push(template);
        registry.extensions.templates.push({
          id: `com.framers.template.${template}`,
          name: packageJson.description || template,
          package: packageJson.name,
          version: packageJson.version,
          path: `templates/${template}`,
          description: packageJson.description,
          repository: `https://github.com/framerslab/agentos-extensions/tree/master/templates/${template}`
        });
        registry.stats.templateCount++;
      }
    });
  }
  
  // Scan curated extensions
  if (fs.existsSync(curatedDir)) {
    registry.categories.curated.forEach(category => {
      const categoryPath = path.join(curatedDir, category);
      if (fs.existsSync(categoryPath)) {
        fs.readdirSync(categoryPath).forEach(extension => {
          const extPath = path.join(categoryPath, extension);
          const packageJsonPath = path.join(extPath, 'package.json');
          const manifestPath = path.join(extPath, 'manifest.json');
          
          if (fs.existsSync(packageJsonPath)) {
            const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
            if (leftOutAsPrivate(packageJson)) return;
            const manifest = fs.existsSync(manifestPath) 
              ? JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))
              : {};
            
            registry.extensions.curated.push({
              id: manifest.id || `com.framers.${category}.${extension}`,
              name: manifest.name || packageJson.description,
              package: packageJson.name,
              version: packageJson.version,
              category,
              path: `registry/curated/${category}/${extension}`,
              description: manifest.description || packageJson.description,
              author: manifest.author || packageJson.author,
              features: manifest.features || [],
              tools: manifest.extensions?.map(e => e.id) || [],
              keywords: manifest.keywords || packageJson.keywords || [],
              npm: `https://www.npmjs.com/package/${packageJson.name}`,
              repository: `https://github.com/framerslab/agentos-extensions/tree/master/registry/curated/${category}/${extension}`,
              verified: true,
              // Verified curated extensions should carry verification metadata
              // so clients can explain the "verified" designation.
              verifiedAt: registry.updated,
              verificationChecklistVersion: registry.version,
              downloads: 0
            });
            registry.stats.curatedCount++;
          }
        });
      }
    });
  }
  
  // Scan community extensions
  if (fs.existsSync(communityDir)) {
    registry.categories.community.forEach(category => {
      const categoryPath = path.join(communityDir, category);
      if (fs.existsSync(categoryPath)) {
        fs.readdirSync(categoryPath).forEach(extension => {
          const extPath = path.join(categoryPath, extension);
          const packageJsonPath = path.join(extPath, 'package.json');
          const manifestPath = path.join(extPath, 'manifest.json');
          
          if (fs.existsSync(packageJsonPath)) {
            const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
            if (leftOutAsPrivate(packageJson)) return;
            const manifest = fs.existsSync(manifestPath) 
              ? JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))
              : {};
            
            registry.extensions.community.push({
              id: manifest.id || `com.community.${category}.${extension}`,
              name: manifest.name || packageJson.description,
              package: packageJson.name,
              version: packageJson.version,
              category,
              path: `registry/community/${category}/${extension}`,
              description: manifest.description || packageJson.description,
              author: manifest.author || packageJson.author,
              keywords: manifest.keywords || packageJson.keywords || [],
              npm: `https://www.npmjs.com/package/${packageJson.name}`,
              repository: `https://github.com/framerslab/agentos-extensions/tree/master/registry/community/${category}/${extension}`,
              downloads: 0
            });
            registry.stats.communityCount++;
          }
        });
      }
    });
  }
  
  // The packs published from another source tree: no folder here, their versions npm's.
  const versions = readElsewhereVersions();
  const onDisk = new Set(
    [...registry.extensions.curated, ...registry.extensions.community, ...registry.extensions.templates].map((entry) => entry.package),
  );
  for (const pack of readPublishedElsewhere(rootDir)) {
    if (onDisk.has(pack.package)) {
      throw new Error(`registry/published-elsewhere.json lists ${pack.package}, which also has a folder here: remove one of the two`);
    }
    const version = versions.get(pack.package) ?? previousVersionOf(previous, pack.package);
    if (version === null) {
      leftOutUnversioned.push(pack.package);
      continue;
    }
    if (!registry.categories.curated.includes(pack.category)) {
      registry.categories.curated.push(pack.category);
      registry.categories.curated.sort();
    }
    registry.extensions.curated.push({
      id: pack.id,
      name: pack.name,
      package: pack.package,
      version,
      category: pack.category,
      path: `npm:${pack.package}`,
      description: pack.description,
      author: pack.author,
      features: pack.features || [],
      tools: pack.tools || [],
      keywords: pack.keywords || [],
      npm: `https://www.npmjs.com/package/${pack.package}`,
      verified: true,
      verifiedAt: registry.updated,
      verificationChecklistVersion: registry.version,
      downloads: 0
    });
    registry.stats.curatedCount++;
  }

  // A category whose folder lists no entry (its every package private, or none its own, as the flat auth library's)
  // is no category a consumer can install from, so it is left out with its packages.
  for (const group of ['curated', 'community']) {
    registry.categories[group] = registry.categories[group].filter((category) =>
      registry.extensions[group].some((entry) => entry.category === category),
    );
  }

  registry.stats.totalExtensions = 
    registry.stats.curatedCount + 
    registry.stats.communityCount +
    registry.stats.templateCount;
  
  return registry;
}

function updateRegistry() {
  // The existing registry's timestamps stay where nothing else changed, so an unchanged tree regenerates that file
  // byte for byte and the release's comparison of the regenerated catalog with the published one holds. git tracks no
  // copy: the existing file is the published catalog the release places at <root>/registry.json before it runs this,
  // or an earlier build's output. One that does not parse is regenerated whole, with fresh timestamps, instead of
  // stopping the build.
  let previous = null;
  if (fs.existsSync(registryPath)) {
    try {
      previous = JSON.parse(fs.readFileSync(registryPath, 'utf-8'));
    } catch (error) {
      console.warn(`registry.json did not parse (${error.message}); regenerating it without its timestamps`);
    }
  }
  const registry = stabilizeRegistry(previous, scanExtensions(previous));
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
  
  console.log('✅ Registry updated:');
  console.log(`  - Curated: ${registry.stats.curatedCount}`);
  console.log(`  - Community: ${registry.stats.communityCount}`);
  console.log(`  - Templates: ${registry.stats.templateCount}`);
  console.log(`  - Total: ${registry.stats.totalExtensions}`);
  for (const name of leftOut) console.log(`  - Left out ${name}: its package.json is private, so npm never serves it`);
  for (const name of leftOutUnversioned) {
    console.log(`  - Left out ${name}: registry/published-elsewhere.json lists it, and neither --published-elsewhere-versions nor the existing registry.json gives its version`);
  }
}

try {
  updateRegistry();
} catch (error) {
  console.error(`update-registry: ${error.message}`);
  process.exit(1);
}
