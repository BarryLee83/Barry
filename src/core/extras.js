'use strict';

/**
 * Per-profile extra items in the game folder.
 *
 * Some launchers drop files/folders into the SCUM folder itself. Left behind,
 * they break other servers after a switch. On switch away they are moved to
 * <game>\SCUM\Content\~Add.<id>\ and removed from the live folder; on switch
 * back they are copied from there again.
 *
 * Detection combines:
 *  - profile.extraPaths (relative to <game>\SCUM), for items anywhere in the
 *    game folder, e.g. Binaries\Win64\some.dll;
 *  - automatic scanning of unknown entries in the SCUM root, Content root and
 *    Content\Paks root (managed ~Mods / ~Add / trash folders are ignored).
 */

const fs = require('fs');
const path = require('path');
const fsx = require('./fsx');

const MANIFEST_NAME = '.switcher-add.json';

// Manifest/archive prefix for items living in the outer game root rather than
// in the SCUM folder. Archive layout: ~Add.<id>\@gameroot\<name>.
const GAMEROOT_PREFIX = '@gameroot';

const STANDARD_SCUM_ROOT = new Set([
  'binaries',
  'config',
  'content',
  'music',
  'plugins',
  'shaders',
  'engine',
]);

function normalizeRelative(p) {
  let s = String(p == null ? '' : p).trim().replace(/\//g, '\\').replace(/\\+/g, '\\');
  while (s.startsWith('.\\')) s = s.slice(2);
  s = s.replace(/\\+$/g, '');
  return s;
}

function isSafeRelative(rel) {
  if (!rel || rel === '.' || rel === '..') return false;
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split('\\');
  return parts.every((part) => part && part !== '.' && part !== '..');
}

// extraPaths must stay outside Content, which the switcher manages itself
// (live ~Mods, archives ~Mods.<id> / ~Add.<id>, trash).
function isSafeExtraPath(rel) {
  if (!isSafeRelative(rel)) return false;
  const first = rel.split('\\')[0].toLowerCase();
  if (first === GAMEROOT_PREFIX) return false;
  return first !== 'content';
}

function livePathFor(scumDir, rel) {
  const norm = normalizeRelative(rel);
  const prefix = GAMEROOT_PREFIX + '\\';
  if (norm.toLowerCase().startsWith(prefix.toLowerCase())) {
    return path.join(path.dirname(scumDir), norm.slice(prefix.length));
  }
  return path.join(scumDir, norm);
}

function isSafeManifestPath(rel) {
  if (!isSafeRelative(rel)) return false;
  const lower = rel.toLowerCase();
  if (lower === MANIFEST_NAME.toLowerCase()) return false;
  if (lower === GAMEROOT_PREFIX || lower === GAMEROOT_PREFIX + '\\') return false;
  return true;
}

function cleanExtraPaths(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const rel = normalizeRelative(item);
    if (!isSafeExtraPath(rel)) continue;
    if (out.some((x) => x.toLowerCase() === rel.toLowerCase())) continue;
    out.push(rel);
  }
  return out;
}

function cleanManifestPaths(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const rel = normalizeRelative(item);
    if (!isSafeManifestPath(rel)) continue;
    if (out.some((x) => x.toLowerCase() === rel.toLowerCase())) continue;
    out.push(rel);
  }
  return out;
}

async function readdirSafe(dir) {
  try {
    return await fs.promises.readdir(fsx.longPath(dir), { withFileTypes: true });
  } catch {
    return [];
  }
}

function isManagedContentName(name) {
  const lower = name.toLowerCase();
  return (
    lower === 'movies' ||
    lower === 'paks' ||
    lower === '.switcher-trash' ||
    lower.startsWith('~mods') ||
    lower.startsWith('~add.') ||
    lower === '~add'
  );
}

function isManagedPaksName(name) {
  const lower = name.toLowerCase();
  return (
    lower === '.switcher-trash' ||
    lower.startsWith('~mods') ||
    lower.startsWith('~add') ||
    /^pakchunk/i.test(name) ||
    /^windowsnoeditor\./i.test(name)
  );
}

/**
 * Return relative paths (from <game>\SCUM) of live extra items for a profile.
 */
async function detectExtras(scumDir, profile) {
  const found = new Map();
  const add = (rel) => {
    if (!isSafeRelative(rel)) return;
    const key = rel.toLowerCase();
    if (!found.has(key)) found.set(key, rel);
  };

  const explicit = cleanExtraPaths(profile && profile.extraPaths);
  for (const rel of explicit) {
    if (await fsx.exists(path.join(scumDir, rel))) add(rel);
  }

  const rootItems = await readdirSafe(scumDir);
  for (const it of rootItems) {
    const name = it.name;
    if (STANDARD_SCUM_ROOT.has(name.toLowerCase())) continue;
    if (name.toLowerCase() === MANIFEST_NAME.toLowerCase()) continue;
    add(name);
  }

  const contentDir = path.join(scumDir, 'Content');
  const contentItems = await readdirSafe(contentDir);
  for (const it of contentItems) {
    if (isManagedContentName(it.name)) continue;
    add(`Content\\${it.name}`);
  }

  const paksDir = path.join(contentDir, 'Paks');
  const paksItems = await readdirSafe(paksDir);
  for (const it of paksItems) {
    if (isManagedPaksName(it.name)) continue;
    add(`Content\\Paks\\${it.name}`);
  }

  return Array.from(found.values());
}

async function readManifest(archiveDir) {
  const file = path.join(archiveDir, MANIFEST_NAME);
  try {
    const data = JSON.parse(await fs.promises.readFile(fsx.longPath(file), 'utf8'));
    return cleanManifestPaths(data && data.paths);
  } catch {
    return [];
  }
}

async function writeManifest(archiveDir, paths) {
  const list = cleanManifestPaths(paths);
  fsx.mkdirpSync(archiveDir);
  const file = path.join(archiveDir, MANIFEST_NAME);
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.promises.writeFile(fsx.longPath(tmp), JSON.stringify({ version: 1, paths: list }, null, 2), 'utf8');
  await fs.promises.rename(fsx.longPath(tmp), fsx.longPath(file));
}

async function clearManifest(archiveDir) {
  try {
    await fs.promises.unlink(fsx.longPath(path.join(archiveDir, MANIFEST_NAME)));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

/**
 * Fallback when an archive has no manifest: treat top-level unknown entries
 * inside ~Add.<id> as archived extras. Standard folders are skipped so a
 * manually built archive cannot make us overwrite Content or Binaries.
 */
async function listArchiveEntries(archiveDir) {
  const items = await readdirSafe(archiveDir);
  const out = [];
  for (const it of items) {
    const lower = it.name.toLowerCase();
    if (lower === MANIFEST_NAME.toLowerCase()) continue;
    if (lower === GAMEROOT_PREFIX) {
      const children = await readdirSafe(path.join(archiveDir, it.name));
      for (const child of children) out.push(`${GAMEROOT_PREFIX}\\${child.name}`);
      continue;
    }
    if (STANDARD_SCUM_ROOT.has(lower)) continue;
    out.push(it.name);
  }
  return out;
}

module.exports = {
  MANIFEST_NAME,
  STANDARD_SCUM_ROOT,
  GAMEROOT_PREFIX,
  livePathFor,
  normalizeRelative,
  isSafeRelative,
  isSafeExtraPath,
  cleanExtraPaths,
  cleanManifestPaths,
  detectExtras,
  readManifest,
  writeManifest,
  clearManifest,
  listArchiveEntries,
};
