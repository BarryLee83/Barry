'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { validateConfig, buildPaths, archiveFoldersForIds } = require('../src/core/config');
const { runSwitch } = require('../src/core/switcher');
const fsx = require('../src/core/fsx');
const { detectFromList, profileMatchesProcess } = require('../src/core/processes');
const extras = require('../src/core/extras');
const modmatch = require('../src/core/modmatch');
const firstrun = require('../src/core/firstrun');
const steam = require('../src/core/steam');

function write(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

function read(p) {
  return fs.readFileSync(p, 'utf8');
}

function setup(mode = 'copy') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scum-switch-'));
  const dataDir = path.join(root, 'LocalAppData', 'SCUM');
  const gameRoot = path.join(root, 'SteamLibrary', 'SCUM');
  const content = path.join(gameRoot, 'SCUM', 'Content');
  const paks = path.join(content, 'Paks');
  write(path.join(dataDir, 'Saved', 'SaveFiles', 'world.db'), 'SAVE-0509');
  write(path.join(paks, '~Mods', '0509.pak'), 'MOD-0509');
  write(path.join(dataDir, 'Saved.8805', 'SaveFiles', 'world.db'), 'SAVE-8805');
  write(path.join(content, '~Mods.8805', '8805.pak'), 'MOD-8805');
  const launcher = path.join(root, 'launcher8805.exe');
  write(launcher, 'dummy');

  const config = validateConfig({
    gameRoot,
    scumDataDir: dataDir,
    mode,
    profiles: [
      { id: '0509', name: '启动 0509 服', exePath: '' },
      { id: '8805', name: '启动 8805 服', exePath: launcher },
    ],
    safety: { trashKeep: 5 },
  });
  const paths = buildPaths(config);
  return { root, dataDir, gameRoot, content, paks, launcher, config, paths };
}

function fakeProc(overrides = {}) {
  return {
    detect: async () => ({ launchers: [], games: [], detectedProfileId: null }),
    killProcess: async () => ({ closed: true }),
    closeProcess: async () => ({ closed: true }),
    isPidAlive: () => false,
    findProfileProcesses: async () => [{ pid: 4321 }],
    ...overrides,
  };
}

async function run(env, fromId, toId, options = {}, proc = fakeProc(), launch = async () => ({ pid: 4321 })) {
  const journalFile = path.join(env.root, 'state', 'switch-journal.json');
  return runSwitch({
    config: env.config,
    paths: env.paths,
    fromId,
    toId,
    options,
    journalFile,
    deps: { processes: proc, launch },
    onProgress: () => {},
    onLog: () => {},
    t: (key, params) => {
      let s = key;
      if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
      return s;
    },
  });
}

test('copy mode switches Saved and ~Mods and remembers the active profile', async () => {
  const env = setup('copy');
  const result = await run(env, '0509', '8805');
  assert.strictEqual(result.ok, true, result.message);
  assert.strictEqual(read(path.join(env.dataDir, 'Saved', 'SaveFiles', 'world.db')), 'SAVE-8805');
  assert.strictEqual(read(path.join(env.dataDir, 'Saved.0509', 'SaveFiles', 'world.db')), 'SAVE-0509');
  assert.strictEqual(read(path.join(env.paks, '~Mods', '8805.pak')), 'MOD-8805');
  assert.strictEqual(read(path.join(env.content, '~Mods.0509', '0509.pak')), 'MOD-0509');
  assert.strictEqual(env.config.activeProfileId, '8805');
  assert.strictEqual(fs.existsSync(path.join(env.root, 'state', 'switch-journal.json')), false);
  assert.strictEqual(fs.existsSync(path.join(env.root, 'state', 'history.json')), true);
});

test('safety.verify=false skips copy verification', async () => {
  const env = setup('copy');
  env.config.safety.verify = false;
  const original = fsx.verifyCopy;
  fsx.verifyCopy = async () => {
    throw new Error('verify must not run when disabled');
  };
  try {
    const result = await run(env, '0509', '8805');
    assert.strictEqual(result.ok, true, result.message);
  } finally {
    fsx.verifyCopy = original;
  }
  assert.strictEqual(read(path.join(env.dataDir, 'Saved', 'SaveFiles', 'world.db')), 'SAVE-8805');
});

test('launch verification uses PID liveness instead of polling the process list', async () => {
  const env = setup('copy');
  let scanned = false;
  const proc = fakeProc({
    isPidAlive: () => true,
    findProfileProcesses: async () => {
      scanned = true;
      return [];
    },
  });
  const started = Date.now();
  const result = await run(env, '0509', '8805', {}, proc);
  const elapsed = Date.now() - started;
  assert.strictEqual(result.ok, true, result.message);
  assert.strictEqual(scanned, false);
  assert.deepStrictEqual(result.warnings, []);
  // Old code would spend 40 * (500ms + one process scan) here.
  assert.ok(elapsed < 5000, `switch took ${elapsed}ms`);
});

test('switching back keeps the newest live data in the profile folder', async () => {
  const env = setup('copy');
  let result = await run(env, '0509', '8805');
  assert.strictEqual(result.ok, true);
  // Simulate the game writing new data while 8805 is live.
  write(path.join(env.dataDir, 'Saved', 'SaveFiles', 'world.db'), 'SAVE-8805-NEW');
  write(path.join(env.paks, '~Mods', 'extra.pak'), 'NEW-MOD');
  result = await run(env, '8805', '0509');
  assert.strictEqual(result.ok, true, result.message);
  assert.strictEqual(read(path.join(env.dataDir, 'Saved', 'SaveFiles', 'world.db')), 'SAVE-0509');
  assert.strictEqual(read(path.join(env.dataDir, 'Saved.8805', 'SaveFiles', 'world.db')), 'SAVE-8805-NEW');
  assert.strictEqual(read(path.join(env.paks, '~Mods', '0509.pak')), 'MOD-0509');
  assert.strictEqual(read(path.join(env.content, '~Mods.8805', 'extra.pak')), 'NEW-MOD');
});

test('junction mode links live folders and is instant', async () => {
  const env = setup('junction');
  const result = await run(env, '0509', '8805');
  assert.strictEqual(result.ok, true, result.message);
  assert.strictEqual(fsx.isLinkSync(path.join(env.dataDir, 'Saved')), true);
  assert.strictEqual(fsx.isLinkSync(path.join(env.paks, '~Mods')), true);
  assert.strictEqual(
    fsx.samePath(fsx.readLinkSync(path.join(env.dataDir, 'Saved')), path.join(env.dataDir, 'Saved.8805')),
    true
  );
  assert.strictEqual(read(path.join(env.dataDir, 'Saved', 'SaveFiles', 'world.db')), 'SAVE-8805');
  assert.strictEqual(read(path.join(env.paks, '~Mods', '8805.pak')), 'MOD-8805');

  const back = await run(env, '8805', '0509');
  assert.strictEqual(back.ok, true, back.message);
  assert.strictEqual(
    fsx.samePath(fsx.readLinkSync(path.join(env.dataDir, 'Saved')), path.join(env.dataDir, 'Saved.0509')),
    true
  );
  assert.strictEqual(read(path.join(env.dataDir, 'Saved', 'SaveFiles', 'world.db')), 'SAVE-0509');
  assert.strictEqual(read(path.join(env.paks, '~Mods', '0509.pak')), 'MOD-0509');
});

test('missing target mods aborts before touching anything', async () => {
  const env = setup('copy');
  fs.rmSync(path.join(env.content, '~Mods.8805'), { recursive: true, force: true });
  const result = await run(env, '0509', '8805');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'TARGET_MODS_MISSING');
  assert.strictEqual(read(path.join(env.dataDir, 'Saved', 'SaveFiles', 'world.db')), 'SAVE-0509');
  assert.strictEqual(fs.existsSync(path.join(env.dataDir, 'Saved.0509')), false);
  assert.strictEqual(read(path.join(env.paks, '~Mods', '0509.pak')), 'MOD-0509');
});

test('missing target saved asks the caller for a strategy', async () => {
  const env = setup('copy');
  fs.rmSync(path.join(env.dataDir, 'Saved.8805'), { recursive: true, force: true });
  const result = await run(env, '0509', '8805');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'TARGET_SAVED_MISSING');
  assert.strictEqual(result.info.canClone, true);
});

test('createEmptySaved creates a new profile and switches', async () => {
  const env = setup('copy');
  fs.rmSync(path.join(env.dataDir, 'Saved.8805'), { recursive: true, force: true });
  const result = await run(env, '0509', '8805', { createEmptySaved: true });
  assert.strictEqual(result.ok, true, result.message);
  assert.strictEqual(fs.existsSync(path.join(env.dataDir, 'Saved')), true);
  assert.strictEqual(fs.readdirSync(path.join(env.dataDir, 'Saved')).length, 0);
});

test('a failure during copy rolls everything back', async () => {
  const env = setup('copy');
  const original = fsx.copyDir;
  fsx.copyDir = async (src, dst, opts) => {
    await original(src, dst, opts);
    throw new Error('injected copy failure');
  };
  let result;
  try {
    result = await run(env, '0509', '8805');
  } finally {
    fsx.copyDir = original;
  }
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.rolledBack, true);
  assert.strictEqual(read(path.join(env.dataDir, 'Saved', 'SaveFiles', 'world.db')), 'SAVE-0509');
  assert.strictEqual(fs.existsSync(path.join(env.dataDir, 'Saved.0509')), false);
  assert.strictEqual(read(path.join(env.paks, '~Mods', '0509.pak')), 'MOD-0509');
  assert.strictEqual(fs.existsSync(path.join(env.root, 'state', 'switch-journal.json')), false);
});

test('game running blocks the switch unless force is allowed', async () => {
  const env = setup('copy');
  const proc = fakeProc({
    detect: async () => ({ launchers: [], games: [{ pid: 777, name: 'SCUM.exe', exePath: 'x' }] }),
  });
  const blocked = await run(env, '0509', '8805', {}, proc);
  assert.strictEqual(blocked.ok, false);
  assert.strictEqual(blocked.code, 'GAME_RUNNING');
  assert.strictEqual(read(path.join(env.dataDir, 'Saved', 'SaveFiles', 'world.db')), 'SAVE-0509');
});

test('process matching uses full path and optional command-line keyword', () => {
  const profile = {
    exePath: 'C:\\Tools\\Launcher.exe',
    commandLineKeyword: 'server=8805',
  };
  const good = {
    pid: 1,
    exePath: 'c:/tools/launcher.exe',
    commandLine: '"C:\\Tools\\Launcher.exe" --server=8805',
  };
  const noKeyword = { pid: 2, exePath: 'C:\\Tools\\Launcher.exe', commandLine: '"C:\\Tools\\Launcher.exe"' };
  const other = { pid: 3, exePath: 'C:\\Tools\\Other.exe', commandLine: '--server=8805' };
  assert.strictEqual(profileMatchesProcess(profile, good), true);
  assert.strictEqual(profileMatchesProcess(profile, noKeyword), false);
  assert.strictEqual(profileMatchesProcess(profile, other), false);
});

test('detectFromList reports launchers and the SCUM game process', () => {
  const config = {
    profiles: [{ id: '0509', exePath: 'C:\\L\\0509.exe', commandLineKeyword: '' }],
  };
  const paths = { gameRoot: 'E:\\SteamLibrary\\steamapps\\common\\SCUM' };
  const procs = [
    { pid: 10, name: '0509.exe', exePath: 'C:\\L\\0509.exe', commandLine: 'x' },
    { pid: 20, name: 'SCUM.exe', exePath: 'E:\\SteamLibrary\\steamapps\\common\\SCUM\\SCUM\\Binaries\\Win64\\SCUM.exe', commandLine: 'y' },
    { pid: 30, name: 'notepad.exe', exePath: 'C:\\Windows\\notepad.exe', commandLine: 'z' },
  ];
  const state = detectFromList(config, paths, procs);
  assert.strictEqual(state.detectedProfileId, '0509');
  assert.strictEqual(state.launchers.length, 1);
  assert.strictEqual(state.games.length, 1);
  assert.strictEqual(state.games[0].pid, 20);
});

test('detectFromList includes launcher child processes', () => {
  const config = {
    profiles: [{ id: '6646', exePath: 'C:\\L\\SCUMLauncher.exe', commandLineKeyword: '' }],
  };
  const paths = { gameRoot: 'E:\\SteamLibrary\\steamapps\\common\\SCUM' };
  const procs = [
    { pid: 100, parentPid: 1, name: 'SCUMLauncher.exe', exePath: 'C:\\L\\SCUMLauncher.exe', commandLine: '' },
    { pid: 101, parentPid: 100, name: 'LauncherCore.exe', exePath: 'C:\\L\\Data\\Runtime\\LauncherCore.exe', commandLine: '' },
    { pid: 102, parentPid: 101, name: 'QtWorker.exe', exePath: 'C:\\L\\Data\\Runtime\\QtWorker.exe', commandLine: '' },
    { pid: 200, parentPid: 1, name: 'notepad.exe', exePath: 'C:\\Windows\\notepad.exe', commandLine: '' },
  ];
  const state = detectFromList(config, paths, procs);
  assert.deepStrictEqual(state.launchers.map((l) => l.pid).sort((a, b) => a - b), [100, 101, 102]);
  assert.strictEqual(state.launchers.find((l) => l.pid === 100).child, false);
  assert.strictEqual(state.launchers.find((l) => l.pid === 101).child, true);
  assert.strictEqual(state.launchers.find((l) => l.pid === 102).child, true);
});

test('detectFromList ignores Steam platform client processes', () => {
  const config = {
    profiles: [
      { id: '0315', exePath: 'C:\\Program Files (x86)\\Steam\\steam.exe', commandLineKeyword: '' },
      { id: '6646', exePath: 'C:\\L\\SCUMLauncher.exe', commandLineKeyword: '' },
    ],
  };
  const paths = { gameRoot: 'E:\\SteamLibrary\\steamapps\\common\\SCUM' };
  const procs = [
    { pid: 10, parentPid: 1, name: 'steam.exe', exePath: 'C:\\Program Files (x86)\\Steam\\steam.exe', commandLine: '' },
    { pid: 11, parentPid: 10, name: 'steamwebhelper.exe', exePath: 'C:\\Program Files (x86)\\Steam\\bin\\steamwebhelper.exe', commandLine: '' },
  ];
  const state = detectFromList(config, paths, procs);
  assert.strictEqual(state.launchers.length, 0);
  assert.strictEqual(state.detectedProfileId, null);
});

test('detectFromList finds an orphaned launcher child after its parent exited', () => {
  const config = {
    profiles: [{ id: '6646', exePath: 'C:\\L\\SCUMLauncher.exe', commandLineKeyword: '' }],
  };
  const paths = { gameRoot: 'E:\\SteamLibrary\\steamapps\\common\\SCUM' };
  const procs = [
    // Parent PID 27940 is no longer running (the bootstrap already exited).
    { pid: 300, parentPid: 27940, name: 'LauncherCore.exe', exePath: 'C:\\L\\Data\\Runtime\\LauncherCore.exe', commandLine: '' },
    { pid: 301, parentPid: 1, name: 'other.exe', exePath: 'C:\\Other\\other.exe', commandLine: '' },
  ];
  const state = detectFromList(config, paths, procs);
  assert.deepStrictEqual(state.launchers.map((l) => l.pid), [300]);
  assert.strictEqual(state.launchers[0].child, true);
  assert.strictEqual(state.launchers[0].orphan, true);
});

test('closing a launcher closes its child processes first', async () => {
  const env = setup('copy');
  let remaining = [
    { profileId: '0509', pid: 100, rootPid: 100, child: false, name: 'SCUMLauncher.exe', exePath: 'C:\\L\\SCUMLauncher.exe' },
    { profileId: '0509', pid: 101, rootPid: 100, child: true, name: 'LauncherCore.exe', exePath: 'C:\\L\\Data\\Runtime\\LauncherCore.exe' },
  ];
  const calls = [];
  const proc = fakeProc({
    detect: async () => ({ launchers: remaining.slice(), games: [], detectedProfileId: '0509' }),
    killProcess: async (pid) => {
      calls.push(['kill', pid]);
      remaining = remaining.filter((l) => l.pid !== pid);
      return { closed: true, forced: true };
    },
    closeProcess: async (pid) => {
      calls.push(['close', pid]);
      remaining = remaining.filter((l) => l.pid !== pid);
      return { closed: true };
    },
  });
  const result = await run(env, '0509', '8805', {}, proc);
  assert.strictEqual(result.ok, true, result.message);
  assert.deepStrictEqual(calls, [
    ['kill', 101],
    ['close', 100],
  ]);
});

test('extraPaths validation rejects unsafe paths and normalizes duplicates', () => {
  const list = extras.cleanExtraPaths([
    'Mods',
    '.cn8805-mod-hold',
    'mods',
    '../evil',
    'C:/Windows/evil',
    'Content/Paks/evil.pak',
    'Binaries/Win64/a.dll',
  ]);
  assert.deepStrictEqual(list, [
    'Mods',
    '.cn8805-mod-hold',
    path.join('Binaries', 'Win64', 'a.dll'),
  ]);
});

test('switching away from 8805 archives extra game-folder items and restores them', async () => {
  const env = setup('copy');
  const scumDir = path.join(env.gameRoot, 'SCUM');
  let res = await run(env, '0509', '8805');
  assert.strictEqual(res.ok, true, res.message);

  write(path.join(scumDir, 'Mods', 'PNMQ_AdminCMD', 'Config', 'Game.ini'), 'ini');
  write(path.join(scumDir, '.cn8805-mod-hold', 'session.lock'), '');
  write(path.join(scumDir, 'Content', 'Paks', 'stray.pak'), 'stray');
  write(path.join(scumDir, 'Content', 'WeirdMod', 'x.txt'), 'x');
  write(path.join(scumDir, 'BAK.zip'), 'zip');
  env.config.profiles.find((p) => p.id === '8805').extraPaths = ['.cn8805-mod-hold', 'Mods'];

  res = await run(env, '8805', '0509');
  assert.strictEqual(res.ok, true, res.message);
  const addDir = path.join(env.content, '~Add.8805');
  assert.strictEqual(read(path.join(addDir, 'Mods', 'PNMQ_AdminCMD', 'Config', 'Game.ini')), 'ini');
  assert.strictEqual(read(path.join(addDir, '.cn8805-mod-hold', 'session.lock')), '');
  assert.strictEqual(read(path.join(addDir, 'Content', 'Paks', 'stray.pak')), 'stray');
  assert.strictEqual(read(path.join(addDir, 'Content', 'WeirdMod', 'x.txt')), 'x');
  assert.strictEqual(read(path.join(addDir, 'BAK.zip')), 'zip');

  assert.strictEqual(fs.existsSync(path.join(scumDir, 'Mods')), false);
  assert.strictEqual(fs.existsSync(path.join(scumDir, '.cn8805-mod-hold')), false);
  assert.strictEqual(fs.existsSync(path.join(scumDir, 'BAK.zip')), false);
  assert.strictEqual(fs.existsSync(path.join(scumDir, 'Content', 'Paks', 'stray.pak')), false);
  assert.strictEqual(fs.existsSync(path.join(scumDir, 'Content', 'WeirdMod')), false);

  res = await run(env, '0509', '8805');
  assert.strictEqual(res.ok, true, res.message);
  assert.strictEqual(read(path.join(scumDir, 'Mods', 'PNMQ_AdminCMD', 'Config', 'Game.ini')), 'ini');
  assert.strictEqual(read(path.join(scumDir, '.cn8805-mod-hold', 'session.lock')), '');
  assert.strictEqual(read(path.join(scumDir, 'Content', 'Paks', 'stray.pak')), 'stray');
  assert.strictEqual(read(path.join(scumDir, 'Content', 'WeirdMod', 'x.txt')), 'x');
});

test('extraPaths covers files outside the auto-scanned folders', async () => {
  const env = setup('copy');
  const scumDir = path.join(env.gameRoot, 'SCUM');
  env.config.profiles.find((p) => p.id === '0509').extraPaths = [path.join('Binaries', 'Win64', 'some.dll')];
  write(path.join(scumDir, 'Binaries', 'Win64', 'some.dll'), 'dll');
  write(path.join(scumDir, 'Binaries', 'Win64', 'SCUM.exe'), 'game');
  let res = await run(env, '0509', '8805');
  assert.strictEqual(res.ok, true, res.message);
  const addDir = path.join(env.content, '~Add.0509');
  assert.strictEqual(read(path.join(addDir, 'Binaries', 'Win64', 'some.dll')), 'dll');
  assert.strictEqual(fs.existsSync(path.join(scumDir, 'Binaries', 'Win64', 'some.dll')), false);
  assert.strictEqual(read(path.join(scumDir, 'Binaries', 'Win64', 'SCUM.exe')), 'game');
  res = await run(env, '8805', '0509');
  assert.strictEqual(res.ok, true, res.message);
  assert.strictEqual(read(path.join(scumDir, 'Binaries', 'Win64', 'some.dll')), 'dll');
});

test('extras deleted while their profile was active are pruned from the archive', async () => {
  const env = setup('copy');
  const scumDir = path.join(env.gameRoot, 'SCUM');
  let res = await run(env, '0509', '8805');
  assert.strictEqual(res.ok, true, res.message);
  write(path.join(scumDir, 'Mods', 'a.pak'), 'a');
  write(path.join(scumDir, 'TempExtra', 'b.txt'), 'b');
  res = await run(env, '8805', '0509');
  assert.strictEqual(res.ok, true, res.message);
  assert.ok(fs.existsSync(path.join(env.content, '~Add.8805', 'Mods', 'a.pak')));
  res = await run(env, '0509', '8805');
  assert.strictEqual(res.ok, true, res.message);
  assert.ok(fs.existsSync(path.join(scumDir, 'Mods', 'a.pak')));
  assert.ok(fs.existsSync(path.join(scumDir, 'TempExtra', 'b.txt')));

  fs.rmSync(path.join(scumDir, 'TempExtra'), { recursive: true, force: true });
  res = await run(env, '8805', '0509');
  assert.strictEqual(res.ok, true, res.message);
  assert.strictEqual(fs.existsSync(path.join(env.content, '~Add.8805', 'TempExtra', 'b.txt')), false);
  assert.ok(fs.existsSync(path.join(env.content, '~Add.8805', 'Mods', 'a.pak')));
});

test('a brand-new profile automatically gets empty Saved and ~Mods folders', async () => {
  const env = setup('copy');
  fs.rmSync(path.join(env.dataDir, 'Saved.8805'), { recursive: true, force: true });
  fs.rmSync(path.join(env.content, '~Mods.8805'), { recursive: true, force: true });
  const result = await run(env, '0509', '8805');
  assert.strictEqual(result.ok, true, result.message);
  assert.ok(fs.existsSync(path.join(env.dataDir, 'Saved.8805')));
  assert.ok(fs.existsSync(path.join(env.content, '~Mods.8805')));
  assert.ok(fs.existsSync(path.join(env.dataDir, 'Saved')));
  assert.ok(fs.existsSync(path.join(env.paks, '~Mods')));
  assert.strictEqual(fs.readdirSync(path.join(env.dataDir, 'Saved.8805')).length, 0);
  assert.strictEqual(fs.readdirSync(path.join(env.content, '~Mods.8805')).length, 0);
  assert.strictEqual(fs.readdirSync(path.join(env.dataDir, 'Saved')).length, 0);
  assert.strictEqual(fs.readdirSync(path.join(env.paks, '~Mods')).length, 0);
});

test('skipLaunch switches files without starting a launcher', async () => {
  const env = setup('copy');
  let launched = false;
  const result = await run(
    env,
    '0509',
    '8805',
    { skipLaunch: true },
    fakeProc(),
    async () => {
      launched = true;
      return { pid: 4321 };
    }
  );
  assert.strictEqual(result.ok, true, result.message);
  assert.strictEqual(launched, false);
  assert.strictEqual(result.launch.skipped, true);
  assert.deepStrictEqual(result.warnings, []);
});

test('matchLiveMods finds profiles whose mod archive matches live ~Mods', async () => {
  const env = setup('copy');
  fs.rmSync(path.join(env.content, '~Mods.8805'), { recursive: true, force: true });
  write(path.join(env.content, '~Mods.8805', '0509.pak'), 'MOD-0509');
  const info = await modmatch.matchLiveMods(env.paths, env.config.profiles);
  assert.strictEqual(info.live.exists, true);
  assert.strictEqual(info.live.files, 1);
  assert.deepStrictEqual(info.matches.map((m) => m.id), ['8805']);

  // A different size is not a match.
  write(path.join(env.content, '~Mods.8805', '0509.pak'), 'MOD-0509-CHANGED');
  const info2 = await modmatch.matchLiveMods(env.paths, env.config.profiles);
  assert.deepStrictEqual(info2.matches, []);
});

test('first run creates SCUM default from live Saved with empty ~Mods.default', async () => {
  const env = setup('copy');
  const config = { profiles: [], mode: 'copy' };
  const steamExe = path.join(env.root, 'Steam', 'steam.exe');
  write(steamExe, 'dummy');
  const res = await firstrun.ensureDefaultProfile(env.paths, config, { steamExe });
  assert.strictEqual(res.created, true);
  assert.strictEqual(read(path.join(env.dataDir, 'Saved.default', 'SaveFiles', 'world.db')), 'SAVE-0509');
  assert.strictEqual(fs.existsSync(path.join(env.content, '~Mods.default')), true);
  assert.strictEqual(fs.readdirSync(path.join(env.content, '~Mods.default')).length, 0);
  const def = config.profiles.find((p) => p.id === 'default');
  assert.ok(def);
  assert.strictEqual(def.name, 'SCUM default');
  assert.strictEqual(def.noMods, true);
  assert.strictEqual(def.exePath, path.normalize(path.resolve(steamExe)));

  // Saved.default already exists: not a first run anymore.
  const res2 = await firstrun.ensureDefaultProfile(env.paths, config);
  assert.strictEqual(res2.created, false);
  assert.strictEqual(config.profiles.filter((p) => p.id === 'default').length, 1);
});

test('adoptCurrentProfile copies live Saved and ~Mods into the new profile archives', async () => {
  const env = setup('copy');
  await firstrun.adoptCurrentProfile({ paths: env.paths, config: env.config, id: '2077' });
  assert.strictEqual(read(path.join(env.dataDir, 'Saved.2077', 'SaveFiles', 'world.db')), 'SAVE-0509');
  assert.strictEqual(read(path.join(env.content, '~Mods.2077', '0509.pak')), 'MOD-0509');
  assert.strictEqual(read(path.join(env.dataDir, 'Saved', 'SaveFiles', 'world.db')), 'SAVE-0509');
  assert.strictEqual(read(path.join(env.paks, '~Mods', '0509.pak')), 'MOD-0509');
});

test('findSteamExe returns the first existing candidate', () => {
  const env = setup('copy');
  const fakeSteam = path.join(env.root, 'Steam', 'steam.exe');
  write(fakeSteam, 'dummy');
  assert.strictEqual(
    steam.findSteamExe([path.join(env.root, 'missing', 'steam.exe'), fakeSteam]),
    path.normalize(path.resolve(fakeSteam))
  );
  assert.strictEqual(steam.findSteamExe([path.join(env.root, 'missing', 'steam.exe')]), '');
});

test('matchLiveMods treats an absent or empty live ~Mods as the no-mods state', async () => {
  const env = setup('copy');
  fs.rmSync(path.join(env.paks, '~Mods'), { recursive: true, force: true });
  fs.mkdirSync(path.join(env.content, '~Mods.default'), { recursive: true });
  const profiles = env.config.profiles.concat([{ id: 'default', name: 'SCUM default', noMods: true }]);
  const info = await modmatch.matchLiveMods(env.paths, profiles);
  assert.strictEqual(info.live.exists, false);
  const ids = info.matches.map((m) => m.id);
  assert.ok(ids.includes('default'));
  assert.ok(!ids.includes('8805'));
  assert.strictEqual(info.matches[0].id, 'default');

  // An empty live dir behaves the same way.
  fs.mkdirSync(path.join(env.paks, '~Mods'), { recursive: true });
  const info2 = await modmatch.matchLiveMods(env.paths, profiles);
  assert.strictEqual(info2.live.exists, true);
  assert.strictEqual(info2.live.files, 0);
  assert.ok(info2.matches.some((m) => m.id === 'default'));
});

test('archiveFoldersForIds renames deleted profile folders with a .bak suffix', () => {
  const env = setup('copy');
  const saved = path.join(env.dataDir, 'Saved.2077');
  const mods = path.join(env.content, '~Mods.2077');
  write(path.join(saved, 'SaveFiles', 'world.db'), 'SAVE');
  write(path.join(mods, 'mod.pak'), 'MOD');
  write(path.join(env.dataDir, 'Saved.2077.bak', 'old.txt'), 'old');

  const res = archiveFoldersForIds(env.paths, ['2077']);
  assert.deepStrictEqual(res.errors, []);
  assert.ok(res.archived.includes('Saved.2077.bak.2'));
  assert.ok(res.archived.includes('~Mods.2077.bak'));
  assert.strictEqual(fs.existsSync(saved), false);
  assert.strictEqual(fs.existsSync(mods), false);
  assert.strictEqual(read(path.join(env.dataDir, 'Saved.2077.bak.2', 'SaveFiles', 'world.db')), 'SAVE');
  assert.strictEqual(read(path.join(env.dataDir, 'Saved.2077.bak', 'old.txt')), 'old');
  assert.strictEqual(read(path.join(env.content, '~Mods.2077.bak', 'mod.pak')), 'MOD');
});

test('the outer game root is not scanned for extras', async () => {
  const env = setup('copy');
  const outerExtra = path.join(env.gameRoot, '0315ModBackups', 'backup.txt');
  const outerExtra2 = path.join(env.gameRoot, '.scum-mod-launcher', 'state.txt');
  write(outerExtra, 'backup-data');
  write(outerExtra2, 'launcher-data');

  let res = await run(env, '0509', '8805');
  assert.strictEqual(res.ok, true, res.message);
  const addDir = path.join(env.content, '~Add.0509');
  assert.strictEqual(fs.existsSync(addDir), false);
  assert.strictEqual(read(outerExtra), 'backup-data');
  assert.strictEqual(read(outerExtra2), 'launcher-data');

  res = await run(env, '8805', '0509');
  assert.strictEqual(res.ok, true, res.message);
  assert.strictEqual(read(outerExtra), 'backup-data');
  assert.strictEqual(read(outerExtra2), 'launcher-data');
});
