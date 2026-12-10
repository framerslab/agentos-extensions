import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'update-registry.js');
const repositoryRegistry = path.join(here, '..', '..', 'registry.json');
const OLD = '2026-10-18T17:11:31.345Z';

/** The repository's own registry.json as bytes, or null when the checkout has none (the build writes it). */
function readRepositoryRegistry() {
  return fs.existsSync(repositoryRegistry) ? fs.readFileSync(repositoryRegistry) : null;
}

/**
 * Writes `value` as JSON at `file` under `dir`, making its folders.
 * @param {string} dir
 * @param {string} file
 * @param {unknown} value
 */
function writeJson(dir, file, value) {
  fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * A workspace outside the repository, as the release's checkout and the release-plan tests hold one: a curated pack
 * with its manifest, a community pack and a template, and no registry.json.
 * @param {import('node:test').TestContext} t
 */
function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-registry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeJson(dir, 'registry/curated/research/alpha/package.json', { name: '@framers/agentos-ext-alpha', version: '0.1.0', description: 'd' });
  writeJson(dir, 'registry/curated/research/alpha/manifest.json', { id: 'com.framers.research.alpha', name: 'alpha' });
  writeJson(dir, 'registry/community/research/beta/package.json', { name: 'agentos-ext-beta', version: '0.0.1', description: 'c' });
  writeJson(dir, 'templates/basic/package.json', { name: '@framers/agentos-template-basic', version: '1.0.0', description: 'Basic template' });
  return dir;
}

/**
 * Runs the generator with `args` and holds the repository's own registry.json to the bytes it had before the run. A
 * run that changed it fails the test, and the file is put back first, so a generator that ignored --root leaves the
 * checkout as it found it.
 * @param {string[]} args
 */
function generate(args) {
  const before = readRepositoryRegistry();
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const after = readRepositoryRegistry();
  const kept = before === null ? after === null : after !== null && before.equals(after);
  if (!kept) {
    if (before === null) fs.rmSync(repositoryRegistry, { force: true });
    else fs.writeFileSync(repositoryRegistry, before);
  }
  assert.ok(kept, `node scripts/update-registry.js ${args.join(' ')} changed the repository's own registry.json (put back)`);
  return result;
}

test('--root generates the catalog from that folder and writes it there, and the repository registry.json is left as it was', (t) => {
  const dir = workspace(t);
  const result = generate(['--root', dir]);
  assert.equal(result.status, 0, result.stderr);
  const written = JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8'));
  assert.equal(written.extensions.curated[0].package, '@framers/agentos-ext-alpha');
  assert.equal(written.extensions.curated[0].version, '0.1.0');
  assert.equal(written.extensions.community[0].package, 'agentos-ext-beta');
  assert.equal(written.extensions.templates[0].package, '@framers/agentos-template-basic');
  assert.deepEqual(
    { curated: written.stats.curatedCount, community: written.stats.communityCount, templates: written.stats.templateCount },
    { curated: 1, community: 1, templates: 1 },
  );
});

test('--root keeps the timestamps of a registry.json placed in that folder first, byte for byte, where nothing changed', (t) => {
  // The release places the catalog of the root package's newest tarball at the checkout's registry.json before it
  // regenerates it, so the comparison that decides whether the root publishes sees a fresh timestamp only where an
  // entry changed. The placed copy here is the generator's own output with older timestamps, as a published one is.
  const dir = workspace(t);
  const file = path.join(dir, 'registry.json');
  const first = generate(['--root', dir]);
  assert.equal(first.status, 0, first.stderr);
  const placed = JSON.parse(fs.readFileSync(file, 'utf8'));
  placed.updated = OLD;
  placed.extensions.curated[0].verifiedAt = OLD;
  const placedText = JSON.stringify(placed, null, 2);
  fs.writeFileSync(file, placedText);

  const second = generate(['--root', dir]);
  assert.equal(second.status, 0, second.stderr);
  const text = fs.readFileSync(file, 'utf8');
  const regenerated = JSON.parse(text);
  assert.equal(regenerated.updated, OLD);
  assert.equal(regenerated.extensions.curated[0].verifiedAt, OLD);
  assert.equal(text, placedText);
});

test('a package whose package.json is private gets no entry and no count, and the run names it', (t) => {
  // A consumer installs a catalog entry by its package name and version, and a private package is never published:
  // @framers/agentos-extensions 1.0.5 listed postgres-memory, relationship-memory and email-intelligence as verified
  // curated packs, and npm answers 404 for each.
  const dir = workspace(t);
  const hidden = {
    curated: '@framers/agentos-ext-gamma',
    community: 'agentos-ext-delta',
    communityAlone: 'agentos-ext-epsilon',
    template: '@framers/agentos-template-hidden',
  };
  writeJson(dir, 'registry/curated/memory/gamma/package.json', { name: hidden.curated, version: '0.1.0', description: 'g', private: true });
  writeJson(dir, 'registry/community/research/delta/package.json', { name: hidden.community, version: '0.0.1', description: 'p', private: true });
  writeJson(dir, 'registry/community/labs/epsilon/package.json', { name: hidden.communityAlone, version: '0.0.1', description: 'e', private: true });
  writeJson(dir, 'templates/hidden/package.json', { name: hidden.template, version: '1.0.0', description: 'Hidden template', private: true });
  // A flat package under registry/curated (the auth library) is no category's entry, so its folder lists nothing.
  writeJson(dir, 'registry/curated/auth/package.json', { name: '@framers/agentos-ext-auth', version: '1.0.0', description: 'a' });

  const result = generate(['--root', dir]);
  assert.equal(result.status, 0, result.stderr);
  const written = JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8'));
  assert.deepEqual(written.extensions.curated.map((entry) => entry.package), ['@framers/agentos-ext-alpha']);
  assert.deepEqual(written.extensions.community.map((entry) => entry.package), ['agentos-ext-beta']);
  assert.deepEqual(written.extensions.templates.map((entry) => entry.package), ['@framers/agentos-template-basic']);
  assert.deepEqual(written.categories.templates, ['basic']);
  // A category that lists no entry, its every package private (memory) or none its own (auth), is left out too.
  assert.deepEqual(written.categories.curated, ['research']);
  assert.deepEqual(written.categories.community, ['research']);
  assert.deepEqual(
    { curated: written.stats.curatedCount, community: written.stats.communityCount, templates: written.stats.templateCount, total: written.stats.totalExtensions },
    { curated: 1, community: 1, templates: 1, total: 3 },
  );
  for (const name of Object.values(hidden)) {
    assert.ok(
      result.stdout.split('\n').some((line) => line.includes(name) && line.includes('private')),
      `the run names ${name} as left out for being private:\n${result.stdout}`,
    );
  }
});

test('an option the generator does not know, or --root with no folder, fails before anything is written', (t) => {
  // Without this a misspelt flag regenerates the repository's own registry.json while the caller reads its folder.
  const dir = workspace(t);
  for (const args of [['--roots', dir], ['--root'], ['--root', '']]) {
    const result = generate(args);
    assert.notEqual(result.status, 0, `${args.join(' ')} exited 0: ${result.stdout}`);
    assert.equal(fs.existsSync(path.join(dir, 'registry.json')), false, `${args.join(' ')} wrote a registry.json`);
  }
});

// Packs published to npm from their own source tree: registry/published-elsewhere.json lists them, no folder here
// holds them, and their catalog entries point at npm with npm's version.
const ELSEWHERE = '@framers/agentos-ext-elsewhere';
const ELSEWHERE_ENTRY = {
  package: ELSEWHERE,
  id: 'com.framers.safety.elsewhere',
  category: 'safety',
  name: 'Elsewhere guardrail',
  description: 'A guardrail published from another source tree',
  author: 'Frame.dev',
  features: [],
  tools: [],
  keywords: ['guardrail'],
};

/** A versions file as the release plan's apply writes one: package name to npm's latest. */
function versionsFile(dir, versions) {
  const file = path.join(dir, 'elsewhere-versions.json');
  fs.writeFileSync(file, JSON.stringify(versions));
  return file;
}

test('a pack registry/published-elsewhere.json lists is a curated entry at the version the release plan read from npm, pointing at npm', (t) => {
  const dir = workspace(t);
  writeJson(dir, 'registry/published-elsewhere.json', { packages: [ELSEWHERE_ENTRY] });

  const result = generate(['--root', dir, '--published-elsewhere-versions', versionsFile(dir, { [ELSEWHERE]: '0.3.6' })]);
  assert.equal(result.status, 0, result.stderr);
  const written = JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8'));
  const entry = written.extensions.curated.find((item) => item.package === ELSEWHERE);
  assert.ok(entry, `the catalog lists ${ELSEWHERE}`);
  assert.equal(entry.version, '0.3.6');
  assert.equal(entry.id, 'com.framers.safety.elsewhere');
  assert.equal(entry.category, 'safety');
  assert.equal(entry.path, `npm:${ELSEWHERE}`);
  assert.equal(entry.npm, `https://www.npmjs.com/package/${ELSEWHERE}`);
  // No folder of this repository holds it, so the entry names none.
  assert.equal('repository' in entry, false);
  assert.deepEqual(entry.keywords, ['guardrail']);
  assert.equal(entry.verified, true);
  // Its category has no folder here, and is listed all the same.
  assert.deepEqual(written.categories.curated, ['research', 'safety']);
  assert.equal(written.stats.curatedCount, 2);
  assert.equal(written.stats.totalExtensions, 4);
});

test("without the versions file a listed pack keeps the version the existing registry.json gives it, and one neither names is left out and named", (t) => {
  // ci.yml's build regenerates the catalog after the release plan's apply wrote it, with no versions file: the
  // version apply read from npm is carried. A local build with no catalog at all has no version to give.
  const dir = workspace(t);
  writeJson(dir, 'registry/published-elsewhere.json', { packages: [ELSEWHERE_ENTRY] });
  const first = generate(['--root', dir, '--published-elsewhere-versions', versionsFile(dir, { [ELSEWHERE]: '0.3.6' })]);
  assert.equal(first.status, 0, first.stderr);
  const firstText = fs.readFileSync(path.join(dir, 'registry.json'), 'utf8');

  const carried = generate(['--root', dir]);
  assert.equal(carried.status, 0, carried.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8'), firstText);

  fs.rmSync(path.join(dir, 'registry.json'));
  const bare = generate(['--root', dir]);
  assert.equal(bare.status, 0, bare.stderr);
  const written = JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8'));
  assert.deepEqual(written.extensions.curated.map((entry) => entry.package), ['@framers/agentos-ext-alpha']);
  assert.deepEqual(written.categories.curated, ['research']);
  assert.ok(
    bare.stdout.split('\n').some((line) => line.includes(ELSEWHERE) && line.includes('Left out')),
    `the run names ${ELSEWHERE} as left out:\n${bare.stdout}`,
  );
});

test('a listed pack that also has a folder here, a malformed list or a malformed versions file fails before anything is written', (t) => {
  const cases = [
    ['a folder and a list entry', (dir) => {
      writeJson(dir, 'registry/published-elsewhere.json', { packages: [{ ...ELSEWHERE_ENTRY, package: '@framers/agentos-ext-alpha' }] });
      return [];
    }],
    ['a list that is not { packages: [...] }', (dir) => {
      writeJson(dir, 'registry/published-elsewhere.json', [ELSEWHERE_ENTRY]);
      return [];
    }],
    ['an entry with no category', (dir) => {
      const { category, ...rest } = ELSEWHERE_ENTRY;
      writeJson(dir, 'registry/published-elsewhere.json', { packages: [rest] });
      return [];
    }],
    ['a package listed twice', (dir) => {
      writeJson(dir, 'registry/published-elsewhere.json', { packages: [ELSEWHERE_ENTRY, ELSEWHERE_ENTRY] });
      return [];
    }],
    ['a version that is not one', (dir) => {
      writeJson(dir, 'registry/published-elsewhere.json', { packages: [ELSEWHERE_ENTRY] });
      return ['--published-elsewhere-versions', versionsFile(dir, { [ELSEWHERE]: 'latest' })];
    }],
    ['a versions flag with no file', (dir) => {
      writeJson(dir, 'registry/published-elsewhere.json', { packages: [ELSEWHERE_ENTRY] });
      return ['--published-elsewhere-versions', ''];
    }],
  ];
  for (const [label, arrange] of cases) {
    const dir = workspace(t);
    const extra = arrange(dir);
    const result = generate(['--root', dir, ...extra]);
    assert.notEqual(result.status, 0, `${label}: exited 0\n${result.stdout}`);
    assert.equal(fs.existsSync(path.join(dir, 'registry.json')), false, `${label}: wrote a registry.json`);
  }
});

test("the repository's registry/published-elsewhere.json parses, and names no package a folder of this repository holds", async () => {
  const { readPublishedElsewhere } = await import('../release-plan.mjs');
  const repositoryRoot = path.join(here, '..', '..');
  const listed = readPublishedElsewhere(repositoryRoot).map((pack) => pack.package);
  assert.ok(listed.length > 0, 'the repository lists the packs published from another source tree');
  const onDisk = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const child = path.join(dir, entry.name);
      const manifest = path.join(child, 'package.json');
      if (fs.existsSync(manifest)) onDisk.add(JSON.parse(fs.readFileSync(manifest, 'utf8')).name);
      walk(child);
    }
  };
  walk(path.join(repositoryRoot, 'registry'));
  walk(path.join(repositoryRoot, 'templates'));
  for (const name of listed) assert.equal(onDisk.has(name), false, `${name} is listed as published elsewhere and has a folder here`);
});
