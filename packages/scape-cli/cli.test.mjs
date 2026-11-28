import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const run = args =>
  spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 5000 });

test('gizmo preview prints the public form and identifies actions missing from its initial state', async () => {
  const { printParticipantPreview } = await import('./gizmo.mjs');
  const lines = [];
  const field = { id: 'color', kind: 'select', options: [{ value: 'blue', label: 'Blue' }] };
  printParticipantPreview(
    [
      {
        type: 'example.light',
        title: 'Light',
        instructions: 'Choose a color.',
        items: [{ title: 'Current color', description: 'Red' }],
        choices: [{ label: 'Set color', fields: [field], pressed: false, confirm: 'Apply color?' }],
        missing: ['reset'],
      },
    ],
    { line: (message, level) => lines.push([message, level]) },
  );
  assert.deepEqual(
    lines.slice(1, -1).map(([message]) => message.trim()),
    [
      'example.light · Light',
      'Choose a color.',
      'Current color · Red',
      'Set color (off)',
      JSON.stringify(field),
      'Apply color?',
    ],
  );
  assert.match(lines.at(-1)[0], /initial state for reset/);
  assert.equal(lines.at(-1)[1], 'warning');
});

test('help and argument errors work without loading compiler or MCP dependencies', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'scape-cli-help-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const standalone = path.join(directory, 'cli.mjs');
  await cp(script, standalone);
  await cp(new URL('./terminal.mjs', import.meta.url), path.join(directory, 'terminal.mjs'));
  for (const args of [
    [],
    ['--help'],
    ['gizmo', '--help'],
    ['agent', 'mcp', '--help'],
    ['agent', 'init', '--help'],
    ['agent', 'run', '--help'],
  ]) {
    const result = spawnSync(process.execPath, [standalone, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /scape gizmo init/);
    assert.match(result.stdout, /scape agent mcp config/);
    assert.match(result.stdout, /scape agent run/);
    assert.match(result.stdout, /https:\/\/scape\.wtf/);
    assert.doesNotMatch(result.stdout, /--origin|another host|compatibility guide/);
    assert.equal(result.stderr, '');
  }
  for (const args of [
    ['agent', 'run', '--unknown'],
    ['agent', 'mcp', 'serve', '--bad'],
    ['gizmo', 'init', 'one', 'two'],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Unknown command or invalid arguments/);
  }
});

test('namespaced initialization and its alias scaffold the same project without overwrites', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'scape-cli-init-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const prefix of [['gizmo', 'init'], ['init']]) {
    const destination = path.join(directory, prefix.join('-'));
    const result = run([...prefix, destination]);
    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(await readFile(path.join(destination, 'package.json'), 'utf8'));
    assert.equal(manifest.dependencies['@scape-wtf/sdk'], '0.3.6');
    const cliManifest = JSON.parse(
      await readFile(new URL('./package.json', import.meta.url), 'utf8'),
    );
    assert.equal(manifest.devDependencies['@scape-wtf/cli'], cliManifest.version);
    assert.match(result.stdout, /npm exec -- scape gizmo dev/);
    assert.equal(manifest.scripts.dev, 'scape gizmo dev');
    assert.equal(manifest.scape.entry, 'src/project.ts');
    const original = await readFile(path.join(destination, 'src/project.ts'), 'utf8');
    assert.equal(run([...prefix, destination]).status, 1);
    assert.equal(await readFile(path.join(destination, 'src/project.ts'), 'utf8'), original);
  }
});

test('dev and its alias reject invalid origins before creating a connection', () => {
  for (const prefix of [['gizmo', 'dev'], ['dev']]) {
    const result = run([...prefix, '--origin', 'http://public.example.invalid']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Use an HTTPS Scape origin/);
    assert.equal(result.stdout, '');
  }
});
