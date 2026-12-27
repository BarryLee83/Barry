'use strict';

/**
 * Compare the live ~Mods folder with each profile's ~Mods.<id> archive.
 *
 * Used when the active profile is unknown and the user picks one manually:
 * identical contents (same relative paths and sizes) are a strong hint about
 * which profile the live data actually belongs to. An absent or empty live
 * ~Mods folder is a valid "no mods" state and matches profiles whose archive
 * is empty or that are marked noMods.
 */

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const fsx = require('./fsx');

const EMPTY_SIGNATURE = { exists: false, files: 0, bytes: 0, sig: null };
const EMPTY_SIG = crypto.createHash('sha1').update('').digest('hex');

async function scanDir(dir) {
  if (!dir) return { ...EMPTY_SIGNATURE };
  let rootStat;
  try {
    // stat (not lstat) follows a junction: in junction mode ~Mods itself is
    // a link to the archive and must still be scanned.
    rootStat = await fs.promises.stat(fsx.longPath(dir));
  } catch {
    return { ...EMPTY_SIGNATURE };
  }
  if (!rootStat.isDirectory()) return { ...EMPTY_SIGNATURE };

  const entries = [];
  let files = 0;
  let bytes = 0;
  const seen = new Set();

  async function walk(current, rel) {
    let items;
    try {
      items = await fs.promises.readdir(fsx.longPath(current), { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      const abs = path.join(current, it.name);
      const r = rel ? `${rel}/${it.name}` : it.name;
      if (it.isSymbolicLink()) {
        // Record the link name so links are not silently ignored; avoid
        // following them to prevent loops.
        entries.push(`l|${r.toLowerCase()}`);
        continue;
      }
      if (it.isDirectory()) {
        await walk(abs, r);
        continue;
      }
      if (!it.isFile()) continue;
      let st;
      try {
        st = await fs.promises.stat(fsx.longPath(abs));
      } catch {
        continue;
      }
      const key = `f|${r.toLowerCase()}|${st.size}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(key);
      files++;
      bytes += st.size;
    }
  }

  await walk(dir, '');
  entries.sort();
  const sig = crypto.createHash('sha1').update(entries.join('\n')).digest('hex');
  return { exists: true, files, bytes, sig };
}

async function matchLiveMods(paths, profiles) {
  let live = paths.modsLive ? await scanDir(paths.modsLive) : { ...EMPTY_SIGNATURE };
  if (!live.exists) live = { ...live, sig: EMPTY_SIG };
  const hasFiles = live.exists && live.files > 0;
  const matches = [];
  for (const profile of profiles || []) {
    const dir = paths.modsProfile(profile.id);
    if (!dir) continue;
    const sig = await scanDir(dir);
    let matched = false;
    if (hasFiles) {
      matched = !profile.noMods && sig.exists && sig.sig === live.sig;
    } else {
      // Live is empty/absent: matches noMods profiles and empty archives.
      matched = !!profile.noMods || (sig.exists && sig.files === 0);
    }
    if (!matched) continue;
    matches.push({
      id: profile.id,
      name: profile.name,
      noMods: !!profile.noMods,
      files: hasFiles ? sig.files : 0,
      bytes: hasFiles ? sig.bytes : 0,
    });
  }
  if (!hasFiles) {
    // Prefer the built-in no-mods profile (SCUM default) as the first suggestion.
    matches.sort((a, b) => Number(b.noMods) - Number(a.noMods));
  }
  return { live: { exists: live.exists, files: live.files, bytes: live.bytes }, matches };
}

module.exports = { scanDir, matchLiveMods, EMPTY_SIG };
