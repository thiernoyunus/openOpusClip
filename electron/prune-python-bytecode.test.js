// Run with: node --test electron/prune-python-bytecode.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const config = require('./electron-builder');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openopusclip-prune-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appOutDir = path.join(root, 'new-build');
  const app = path.join(appOutDir, 'openOpusClip.app');
  const stage = path.join(app, 'Contents', 'Resources', 'stage');
  const python = path.join(stage, 'python');
  fs.mkdirSync(python, { recursive: true });
  const context = {
    electronPlatformName: 'darwin',
    appOutDir,
    packager: { appInfo: { productFilename: 'openOpusClip', updaterCacheDirName: 'openopusclip-desktop-updater' } },
  };
  return { root, appOutDir, app, stage, python, context };
}

function write(filename, content = 'fixture') {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, content);
  return filename;
}

test('removes only normal source-backed CPython caches in the new Python runtime', async (t) => {
  const f = fixture(t);
  const lib = path.join(f.python, 'lib', 'package');
  write(path.join(lib, 'module.py'), 'VALUE = 42\n');
  write(path.join(lib, '__init__.py'), '');
  const removed = [
    write(path.join(lib, '__pycache__', 'module.cpython-311.pyc'), 'first'),
    write(path.join(lib, '__pycache__', 'module.cpython-311.opt-1.pyc'), 'second'),
    write(path.join(lib, '__pycache__', 'module.cpython-311.opt-2.pyc'), 'third'),
    write(path.join(lib, '__pycache__', '__init__.cpython-311.pyc'), 'fourth'),
  ];
  const kept = [
    write(path.join(lib, '__pycache__', 'orphan.cpython-311.pyc')),
    write(path.join(lib, '__pycache__', 'module.cpython-311.opt-3.pyc')),
    write(path.join(lib, '__pycache__', 'module.unrecognized.pyc')),
    write(path.join(lib, '__pycache__', 'types.cpython-311.pyc')),
    write(path.join(lib, 'types.pyi')),
    write(path.join(lib, 'module.pyc')),
    write(path.join(lib, 'module.pyo')),
    write(path.join(f.stage, 'backend', '__pycache__', 'module.cpython-311.pyc')),
    write(path.join(f.stage, 'backend', 'module.py')),
    write(path.join(f.root, 'desktop-stage', 'python', 'module.py')),
    write(path.join(f.root, 'desktop-stage', 'python', '__pycache__', 'module.cpython-311.pyc')),
  ];

  const result = await config.afterPack(f.context);
  assert.deepEqual(result, { files: 4, bytes: 5 + 6 + 5 + 6 });
  for (const file of removed) assert.equal(fs.existsSync(file), false, file);
  for (const file of kept) assert.equal(fs.existsSync(file), true, file);
  assert.equal(fs.readFileSync(path.join(lib, 'module.py'), 'utf8'), 'VALUE = 42\n');
  assert.deepEqual(await config.afterPack(f.context), { files: 0, bytes: 0 });
});

test('preserves links, their cache targets, and files outside the app', async (t) => {
  const f = fixture(t);
  const lib = path.join(f.python, 'lib');
  const outside = path.join(f.root, 'outside');
  write(path.join(outside, 'external.py'));
  const outsideCache = write(path.join(outside, '__pycache__', 'external.cpython-311.pyc'));
  fs.mkdirSync(lib, { recursive: true });
  const directoryLink = path.join(lib, 'linked-directory');
  fs.symlinkSync(outside, directoryLink);

  write(path.join(lib, 'linked-cache.py'));
  const cacheLink = path.join(lib, '__pycache__', 'linked-cache.cpython-311.pyc');
  fs.mkdirSync(path.dirname(cacheLink), { recursive: true });
  fs.symlinkSync(outsideCache, cacheLink);

  const realSource = write(path.join(outside, 'source.py'));
  const sourceLink = path.join(lib, 'linked-source.py');
  fs.symlinkSync(realSource, sourceLink);
  const sourceLinkCache = write(path.join(lib, '__pycache__', 'linked-source.cpython-311.pyc'));

  write(path.join(lib, 'referenced.py'));
  const referencedCache = write(path.join(lib, '__pycache__', 'referenced.cpython-311.pyc'));
  const appLink = path.join(f.app, 'Contents', 'Resources', 'referenced-cache');
  fs.symlinkSync(path.relative(path.dirname(appLink), referencedCache), appLink);
  const brokenLink = path.join(f.app, 'Contents', 'Resources', 'broken-link');
  fs.symlinkSync('missing-file', brokenLink);

  const result = await config.afterPack(f.context);
  assert.deepEqual(result, { files: 0, bytes: 0 });
  for (const link of [directoryLink, cacheLink, sourceLink, appLink, brokenLink]) {
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, link);
  }
  for (const file of [outsideCache, sourceLinkCache, referencedCache]) {
    assert.equal(fs.readFileSync(file, 'utf8'), 'fixture');
  }
  assert.equal(fs.realpathSync(appLink), fs.realpathSync(referencedCache));
});

test('rejects a linked app or linked runtime instead of following it', async (t) => {
  const f = fixture(t);
  const outside = path.join(f.root, 'outside');
  write(path.join(outside, 'item.py'));
  const outsideCache = write(path.join(outside, '__pycache__', 'item.cpython-311.pyc'));
  fs.rmSync(f.python, { recursive: true });
  fs.symlinkSync(outside, f.python);
  await assert.rejects(config.afterPack(f.context), /ordinary directory/);
  assert.equal(fs.readFileSync(outsideCache, 'utf8'), 'fixture');
  assert.equal(fs.lstatSync(f.python).isSymbolicLink(), true);

  const linkedOut = path.join(f.root, 'linked-build');
  fs.mkdirSync(linkedOut);
  fs.symlinkSync(f.app, path.join(linkedOut, 'openOpusClip.app'));
  await assert.rejects(config.afterPack({ ...f.context, appOutDir: linkedOut }), /ordinary directory/);
  assert.equal(fs.readFileSync(outsideCache, 'utf8'), 'fixture');
});

test('leaves other platforms alone and rejects an invalid app name', async (t) => {
  const f = fixture(t);
  assert.equal(await config.afterPack({ electronPlatformName: 'win32' }), undefined);
  await assert.rejects(
    config.afterPack({
      ...f.context,
      packager: { appInfo: { productFilename: '../elsewhere' } },
    }),
    /Invalid app name/
  );
});

test('source and bytecode-only modules still import after pruning', async (t) => {
  const f = fixture(t);
  const lib = path.join(f.python, 'fixture-modules');
  fs.mkdirSync(lib);
  const python = process.env.PYTHON || 'python3';
  const prepare = [
    'import os, py_compile, sys',
    'from pathlib import Path',
    'root = Path(sys.argv[1])',
    "source = root / 'source_module.py'",
    "source.write_text('VALUE = 42\\n')",
    'py_compile.compile(str(source), doraise=True)',
    "only = root / 'bytecode_only.py'",
    "only.write_text('VALUE = 99\\n')",
    "py_compile.compile(str(only), cfile=str(root / 'bytecode_only.pyc'), doraise=True)",
    'only.unlink()',
  ].join('\n');
  execFileSync(python, ['-I', '-S', '-B', '-c', prepare, lib], { stdio: 'pipe' });

  const checkImport = [
    'import sys',
    'sys.path.insert(0, sys.argv[1])',
    'import source_module, bytecode_only',
    "print(source_module.VALUE, bytecode_only.VALUE)",
  ].join('\n');
  const runImport = () => execFileSync(python, ['-I', '-S', '-B', '-c', checkImport, lib], { encoding: 'utf8' }).trim();
  assert.equal(runImport(), '42 99');
  const result = await config.afterPack(f.context);
  assert.equal(result.files, 1);
  assert.equal(fs.existsSync(path.join(lib, 'bytecode_only.pyc')), true);
  assert.deepEqual(fs.readdirSync(path.join(lib, '__pycache__')), []);
  assert.equal(runImport(), '42 99');
  assert.deepEqual(fs.readdirSync(path.join(lib, '__pycache__')), []);
});
