'use strict';

const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const { normPath, isSubPath } = require('./fsx');

const PS = 'powershell.exe';
const GAME_NAMES = new Set(['scum.exe', 'scum-win64-shipping.exe', 'scum-win64-test.exe']);
// Steam and its helpers run in the background all the time. They are not
// server launchers: treating them as one makes the wrong profile look active
// and gets Steam force-closed on every switch.
const PLATFORM_CLIENT_NAMES = new Set(['steam.exe', 'steamwebhelper.exe']);

function isPlatformClient(exePath) {
  return PLATFORM_CLIENT_NAMES.has(path.basename(String(exePath || '')).toLowerCase());
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function encodePS(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function runPS(script, timeout = 45000) {
  const full = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    '$OutputEncoding = [Console]::OutputEncoding',
    script,
  ].join('\n');
  return new Promise((resolve, reject) => {
    execFile(
      PS,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePS(full)],
      { windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout },
      (err, stdout, stderr) => {
        if (err) {
          const e = new Error(`PowerShell 调用失败: ${(stderr || err.message || '').trim()}`);
          e.code = 'EPS';
          e.stderr = stderr;
          reject(e);
          return;
        }
        resolve(stdout || '');
      }
    );
  });
}

function parseJsonArray(text) {
  const clean = String(text || '').replace(/^﻿/, '').trim();
  if (!clean) return [];
  let data;
  try {
    data = JSON.parse(clean);
  } catch {
    // Some PowerShell versions emit a stray warning before JSON.
    const start = clean.indexOf('[');
    const end = clean.lastIndexOf(']');
    if (start >= 0 && end > start) {
      try {
        data = JSON.parse(clean.slice(start, end + 1));
      } catch {
        // Fail closed: treating unreadable output as "no processes" would let
        // the switcher replace files while the game/launcher is still running.
        throw Object.assign(new Error(`无法解析进程列表输出: ${clean.slice(0, 200)}`), { code: 'EPS_PARSE' });
      }
    } else {
      throw Object.assign(new Error(`进程列表输出不是 JSON: ${clean.slice(0, 200)}`), { code: 'EPS_PARSE' });
    }
  }
  if (data === null || data === undefined) return [];
  return (Array.isArray(data) ? data : [data]).filter((p) => p && typeof p === 'object');
}

async function listProcesses() {
  const script = `
$procs = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine)
ConvertTo-Json -InputObject $procs -Compress -Depth 3
`;
  const out = await runPS(script);
  return parseJsonArray(out)
    .map((p) => ({
      pid: Number(p.ProcessId),
      parentPid: Number(p.ParentProcessId) || 0,
      name: String(p.Name || ''),
      exePath: String(p.ExecutablePath || ''),
      commandLine: String(p.CommandLine || ''),
    }))
    .filter((p) => Number.isInteger(p.pid) && p.pid > 0);
}

function profileMatchesProcess(profile, proc) {
  if (!profile || !profile.exePath || !proc || !proc.exePath) return false;
  if (normPath(profile.exePath) !== normPath(proc.exePath)) return false;
  const keyword = String(profile.commandLineKeyword || '').trim();
  if (keyword && !String(proc.commandLine || '').toLowerCase().includes(keyword.toLowerCase())) return false;
  return true;
}

function isGameProcess(proc, paths) {
  const name = String(proc.name || '').toLowerCase();
  if (GAME_NAMES.has(name)) return true;
  if (paths && paths.gameRoot && isSubPath(paths.gameRoot, proc.exePath)) {
    return name === 'scum.exe' || name.includes('scum-win64');
  }
  return false;
}

// Map every process in the tree to the launcher PID it descends from.
// Launchers are often bootstrappers (SCUMLauncher.exe starts
// Data\Runtime\LauncherCore.exe); killing only the bootstrapper leaves the
// real launcher window running, and the next switch replaces files while it
// is still open.
function collectProcessTree(rootPids, procs) {
  const byParent = new Map();
  for (const p of procs) {
    if (!p.parentPid) continue;
    if (!byParent.has(p.parentPid)) byParent.set(p.parentPid, []);
    byParent.get(p.parentPid).push(p);
  }
  const roots = new Map();
  const queue = [];
  for (const pid of rootPids) {
    if (!roots.has(pid)) {
      roots.set(pid, pid);
      queue.push(pid);
    }
  }
  while (queue.length) {
    const pid = queue.shift();
    const rootPid = roots.get(pid);
    for (const child of byParent.get(pid) || []) {
      if (roots.has(child.pid)) continue;
      roots.set(child.pid, rootPid);
      queue.push(child.pid);
    }
  }
  return roots;
}

// Orphaned children: a bootstrapper may already have exited, leaving its real
// UI process (for example Data\Runtime\LauncherCore.exe) with a dead parent.
// Match those only inside the launcher's own folder and never in a broad
// system directory, so unrelated apps are not touched.
const SYSTEM_DIRS = new Set([
  'c:\\',
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
]);

function isOrphanedLauncherChild(profile, proc, procs) {
  if (!profile.exePath || !proc.exePath) return false;
  const launcherDir = path.dirname(profile.exePath);
  if (!isSubPath(launcherDir, proc.exePath)) return false;
  if (SYSTEM_DIRS.has(normPath(launcherDir))) return false;
  return !procs.some((p) => p.pid === proc.parentPid);
}

function detectFromList(config, paths, procs) {
  const launchers = [];
  const seen = new Set();
  for (const profile of config.profiles || []) {
    if (isPlatformClient(profile.exePath)) continue;
    const matches = procs.filter((p) => profileMatchesProcess(profile, p));
    const tree = collectProcessTree(matches.map((m) => m.pid), procs);
    for (const [pid, rootPid] of tree) {
      if (seen.has(pid)) continue;
      const proc = procs.find((p) => p.pid === pid);
      if (!proc) continue;
      // A launcher may spawn the game itself; the game is handled separately.
      if (isGameProcess(proc, paths)) continue;
      seen.add(pid);
      launchers.push({
        profileId: profile.id,
        pid,
        rootPid,
        child: pid !== rootPid,
        name: proc.name,
        exePath: proc.exePath,
        commandLine: proc.commandLine,
      });
    }

  }

  // Deepest launcher folder first, so an orphan under
  // Desktop\SCUM\6646mod启动器\... belongs to 6646 rather than to a profile
  // whose launcher sits in the shared Desktop\SCUM folder.
  const byDepth = (config.profiles || [])
    .filter((p) => p.exePath && !isPlatformClient(p.exePath))
    .slice()
    .sort((a, b) => path.dirname(b.exePath).length - path.dirname(a.exePath).length);
  for (const profile of byDepth) {
    for (const proc of procs) {
      if (seen.has(proc.pid)) continue;
      if (!isOrphanedLauncherChild(profile, proc, procs)) continue;
      if (isGameProcess(proc, paths)) continue;
      seen.add(proc.pid);
      launchers.push({
        profileId: profile.id,
        pid: proc.pid,
        rootPid: proc.parentPid,
        child: true,
        orphan: true,
        name: proc.name,
        exePath: proc.exePath,
        commandLine: proc.commandLine,
      });
    }
  }
  const games = procs
    .filter((p) => isGameProcess(p, paths))
    .map((p) => ({ pid: p.pid, name: p.name, exePath: p.exePath }));

  // First configured launcher wins, but keep the full list for the UI.
  const detectedProfileId = launchers.length ? launchers[0].profileId : null;
  return { launchers, games, detectedProfileId };
}

async function detect(config, paths) {
  const procs = await listProcesses();
  return detectFromList(config, paths, procs);
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function runTaskkill(args) {
  return new Promise((resolve) => {
    execFile('taskkill.exe', args, { windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', error: err });
    });
  });
}

async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return !isPidAlive(pid);
}

async function closeProcess(pid, options = {}) {
  const graceMs = options.graceMs ?? 4000;
  if (!isPidAlive(pid)) return { closed: true, forced: false, alreadyClosed: true };
  // Graceful attempt: taskkill without /F posts WM_CLOSE for GUI apps.
  // /T also covers child processes; bootstrapper launchers keep their real UI
  // in a child (for example SCUMLauncher.exe -> Data\Runtime\LauncherCore.exe).
  await runTaskkill(['/T', '/PID', String(pid)]);
  if (await waitForExit(pid, graceMs)) return { closed: true, forced: false };
  await runTaskkill(['/F', '/T', '/PID', String(pid)]);
  const closed = await waitForExit(pid, 4000);
  return { closed, forced: true };
}

async function killProcess(pid) {
  if (!isPidAlive(pid)) return { closed: true, alreadyClosed: true };
  await runTaskkill(['/F', '/T', '/PID', String(pid)]);
  const closed = await waitForExit(pid, 4000);
  return { closed, forced: true };
}

async function launchProcess(exePath, args = '', workDir = '') {
  if (!exePath || !fs.existsSync(exePath)) {
    throw Object.assign(new Error(`启动器不存在: ${exePath || '(空)'}`), { code: 'ENOEXE' });
  }
  if (/[\r\n]/.test(exePath) || /[\r\n]/.test(args) || /[\r\n]/.test(workDir)) {
    throw Object.assign(new Error('启动器路径或参数包含非法换行符'), { code: 'EINVAL' });
  }
  const commandLine = `"${exePath}"${args ? ' ' + args : ''}`;
  const cwd = workDir || path.dirname(exePath);
  const script = `
$CommandLine = ${psQuote(commandLine)}
$WorkingDirectory = ${psQuote(cwd)}
$startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()
$startup.ShowWindow = 1
try {
  $r = ([wmiclass]'Win32_Process').Create($CommandLine, $WorkingDirectory, $startup)
  [pscustomobject]@{ ReturnValue = [int]$r.ReturnValue; ProcessId = [int]$r.ProcessId } | ConvertTo-Json -Compress
} catch {
  [pscustomobject]@{ ReturnValue = -1; ProcessId = 0; Error = $_.Exception.Message } | ConvertTo-Json -Compress
}
`;
  const out = await runPS(script, 30000);
  let result;
  try {
    result = JSON.parse(String(out).replace(/^﻿/, '').trim() || '{}');
  } catch {
    throw Object.assign(new Error(`启动器返回无法解析: ${out}`), { code: 'ELAUNCH' });
  }
  const returnValue = Number(result.ReturnValue);
  if (returnValue !== 0) {
    const messages = {
      2: '访问被拒绝（启动器可能需要管理员权限）',
      3: '权限不足（启动器可能需要管理员权限）',
      8: '未知错误',
      9: '找不到启动器路径',
      21: '参数无效',
    };
    const detail = result.Error ? `: ${result.Error}` : '';
    throw Object.assign(
      new Error(`启动失败（代码 ${returnValue}）${messages[returnValue] ? ' - ' + messages[returnValue] : ''}${detail}`),
      { code: 'ELAUNCH', returnValue }
    );
  }
  return { pid: Number(result.ProcessId) || 0 };
}

async function findProfileProcesses(config, paths, profileId) {
  const profile = (config.profiles || []).find((p) => p.id === profileId);
  if (!profile) return [];
  const procs = await listProcesses();
  return procs.filter((p) => profileMatchesProcess(profile, p));
}

module.exports = {
  listProcesses,
  detect,
  detectFromList,
  profileMatchesProcess,
  isGameProcess,
  isPidAlive,
  closeProcess,
  killProcess,
  launchProcess,
  findProfileProcesses,
  waitForExit,
};
