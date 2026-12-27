'use strict';

const fsx = require('./fsx');

/**
 * First-run baseline:
 * If Saved.default does not exist yet, this is the first run of the switcher.
 * Copy the live Saved folder to Saved.default, create an empty ~Mods.default,
 * and add the built-in "SCUM default" profile (id: default, no mods).
 * If Saved.default already exists, do nothing.
 */
async function ensureDefaultProfile(paths, config, options = {}) {
  const steamExe = options.steamExe || '';
  const savedDefault = paths.savedProfile ? paths.savedProfile('default') : '';
  if (!savedDefault || fsx.existsSync(savedDefault)) {
    return { created: false, changed: false };
  }
  try {
    if (paths.savedLive && (await fsx.exists(paths.savedLive))) {
      const tmp = `${savedDefault}.tmp-${process.pid}`;
      if (fsx.existsSync(tmp)) fsx.removeEntrySync(tmp);
      await fsx.copyDir(paths.savedLive, tmp);
      await fsx.rename(tmp, savedDefault);
    } else {
      fsx.mkdirpSync(savedDefault);
    }
    const modsDefault = paths.modsProfile ? paths.modsProfile('default') : '';
    if (modsDefault) {
      if (fsx.existsSync(modsDefault) && !(await fsx.isDirEmpty(modsDefault))) {
        fsx.moveToTrashSync(modsDefault, paths.modsTrash, '~Mods.default');
      }
      if (!fsx.existsSync(modsDefault)) fsx.mkdirpSync(modsDefault);
    }
    let def = (config.profiles || []).find((p) => p.id.toLowerCase() === 'default');
    if (!def) {
      def = {
        id: 'default',
        name: 'SCUM default',
        exePath: steamExe,
        args: '',
        workDir: '',
        commandLineKeyword: '',
        noMods: true,
        extraPaths: [],
        autoDiscovered: false,
      };
      config.profiles.unshift(def);
    } else {
      if (!def.noMods) def.noMods = true;
      if (!def.exePath && steamExe) def.exePath = steamExe;
    }
    return { created: true, changed: true };
  } catch (err) {
    return { created: false, changed: false, error: err };
  }
}

/**
 * Save the current live Saved and ~Mods folders as Saved.<id> / ~Mods.<id>.
 * Existing stale folders for the same id go to the trash first.
 */
async function adoptCurrentProfile({ paths, config, id }) {
  const savedArchive = paths.savedProfile(id);
  const modsArchive = paths.modsProfile(id);
  if (fsx.existsSync(savedArchive)) fsx.moveToTrashSync(savedArchive, paths.savedTrash, `Saved.${id}`);
  if (fsx.existsSync(modsArchive)) fsx.moveToTrashSync(modsArchive, paths.modsTrash, `~Mods.${id}`);

  const junctionMode = config.mode === 'junction';
  const adoptDir = async (live, archive) => {
    if (await fsx.exists(live)) {
      if (junctionMode) {
        await fsx.copyDir(live, archive);
        if (await fsx.isLink(live)) fsx.removeJunctionSync(live);
        else await fsx.removeEntry(live);
        fsx.createJunction(live, archive);
      } else {
        await fsx.copyDir(live, archive);
      }
    } else {
      fsx.mkdirpSync(archive);
      if (junctionMode) fsx.createJunction(live, archive);
    }
  };
  await adoptDir(paths.savedLive, savedArchive);
  await adoptDir(paths.modsLive, modsArchive);
}

module.exports = { ensureDefaultProfile, adoptCurrentProfile };
