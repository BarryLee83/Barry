'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function queryRegistryValue(key, value) {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync('reg.exe', ['query', key, '/v', value], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const re = new RegExp(`${value}\\s+REG_\\w+\\s+(.+)`, 'i');
    const m = out.match(re);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

function collectSteamCandidates() {
  const candidates = [];
  const steamExe = queryRegistryValue('HKCU\\Software\\Valve\\Steam', 'SteamExe');
  if (steamExe) candidates.push(path.resolve(steamExe));
  const steamPath = queryRegistryValue('HKCU\\Software\\Valve\\Steam', 'SteamPath');
  if (steamPath) candidates.push(path.join(path.resolve(steamPath), 'steam.exe'));
  for (const key of ['HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'HKLM\\SOFTWARE\\Valve\\Steam']) {
    const install = queryRegistryValue(key, 'InstallPath');
    if (install) candidates.push(path.join(path.resolve(install), 'steam.exe'));
  }
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  candidates.push(path.join(pf86, 'Steam', 'steam.exe'));
  candidates.push(path.join(pf, 'Steam', 'steam.exe'));
  return candidates;
}

function findSteamExe(candidates) {
  for (const p of candidates || []) {
    try {
      if (!p) continue;
      const norm = path.normalize(path.resolve(p));
      if (fs.existsSync(norm) && fs.statSync(norm).isFile()) return norm;
    } catch {
      /* ignore */
    }
  }
  return '';
}

function detectSteamExe() {
  return findSteamExe(collectSteamCandidates());
}

module.exports = { detectSteamExe, findSteamExe, collectSteamCandidates };
