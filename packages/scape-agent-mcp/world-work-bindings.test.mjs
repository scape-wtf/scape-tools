import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorldWorkBindings } from './world-work-bindings.mjs';

const source = { id: '53,27,🪶', objectId: 'persisted-trigger', x: 53, y: 27, emoji: '🪶' };
const target = { id: '55,27,🧊', objectId: 'persisted-light', x: 55, y: 27, emoji: '🧊' };
const fixture = () => ({
  revision: 17,
  items: [
    { ...source, connections: [{ output: 'tread', target: target.objectId, input: 'awaken' }] },
    { ...target, configuration: { id: source.id, target: 's99', color: '#3b82f6' } },
  ],
  matches: [target],
});

test('private editing references unify exact scene and persisted connection identities', () => {
  const view = fixture(),
    before = structuredClone(view);
  const bindings = createWorldWorkBindings(view);
  const shown = bindings.present({ view });
  assert.deepEqual(bindings.refs, ['s0', 's1']);
  assert.deepEqual(bindings.table, [
    { ref: 's0', emoji: '🪶', x: 53, y: 27 },
    { ref: 's1', emoji: '🧊', x: 55, y: 27 },
  ]);
  assert.equal(shown.view.items[0].id, 's0');
  assert.equal(shown.view.items[0].objectId, 's0');
  assert.equal(shown.view.items[0].connections[0].target, 's1');
  assert.equal(shown.view.matches[0].id, 's1');
  assert.equal(shown.view.revision, 17);
  assert.deepEqual(view, before);
  assert.deepEqual(bindings.decode({ target: 's0', sourceId: target.objectId }), {
    target: source.id,
    sourceId: target.id,
  });
});

test('finish JSON decodes only structural references and preserves newly placed coordinates', () => {
  const bindings = createWorldWorkBindings(fixture());
  const operations = [
    {
      op: 'configure',
      id: 's1',
      values: { id: 's99', source: source.id, target: target.objectId },
    },
    { op: 'move', ids: ['s0'], dx: 1, dy: 0 },
    { op: 'connect', source: 's0', targets: ['s1'], output: 's99', input: 's99' },
    { op: 'place', items: [{ x: 3, y: 4, emoji: '🔘', values: { id: 's99' } }] },
    { op: 'combine', id: '3,4,🔘', emoji: '➡️' },
    { op: 'restore', removalId: 's99' },
  ];
  const decoded = bindings.decode({
    operations: JSON.stringify(operations),
    more: false,
    afterBuild: 'Use s0 then s99.',
  });
  const expected = structuredClone(operations);
  expected[0].id = target.id;
  expected[1].ids = [source.id];
  expected[2].source = source.id;
  expected[2].targets = [target.id];
  assert.deepEqual(JSON.parse(decoded.operations), expected);
  assert.equal(decoded.afterBuild, 'Use s0 then s99.');
  assert.deepEqual(bindings.decode({ connections: [{ source: 's0', targets: ['3,4,🔘'] }] }), {
    connections: [{ source: source.id, targets: ['3,4,🔘'] }],
  });
  assert.deepEqual(bindings.decode({ operations }), { operations: expected });
});

test('prose, authored field values, control IDs and unrelated project identities are opaque', () => {
  const bindings = createWorldWorkBindings(fixture());
  const data = {
    instruction: source.id,
    originalOwnerInstruction: source.id,
    label: source.id,
    objectConfig: { values: { target: 's99' } },
    configuration: { target: source.id },
    values: { operations: 'not JSON', id: 's99' },
    fields: [{ id: source.id }],
    controls: [{ id: source.id, action: { name: 's99', payload: { target: 's99' } } }],
    projects: [{ id: source.id, description: source.id }],
    palette: [{ id: source.id }],
    legend: { a: { emoji: '🧊', values: { target: source.id } } },
  };
  assert.deepEqual(bindings.present(data), data);
  assert.deepEqual(bindings.decode(data), data);
});

test('unknown aliases, malformed groups and ambiguous persisted IDs fail without guessing', () => {
  const bindings = createWorldWorkBindings(fixture());
  for (const args of [
    { target: 's9' },
    { sourceId: 's9' },
    { ids: ['s9'] },
    { operations: '[{"op":"configure","id":"s9","values":{}}]' },
    { operations: '{' },
    { operations: '{}' },
  ])
    assert.throws(() => bindings.decode(args), { code: 'invalid_edit' });
  const ambiguous = createWorldWorkBindings({
    items: [source, { ...target, objectId: source.objectId }],
  });
  assert.throws(() => ambiguous.decode({ target: source.objectId }), { code: 'invalid_edit' });
  assert.deepEqual(ambiguous.decode({ target: 's1' }), { target: target.id });
  assert.throws(() => createWorldWorkBindings({ items: [{ ...source, id: 'made-up' }] }), {
    code: 'invalid_edit',
  });
});

test('bindings retain the inspected snapshot and never infer objects by names or instructions', () => {
  const view = fixture(),
    bindings = createWorldWorkBindings(view);
  view.items[0].id = '54,27,🪶';
  view.items[0].x = 54;
  assert.deepEqual(bindings.decode({ target: 's0' }), { target: source.id });
  assert.deepEqual(bindings.decode({ target: 'Lumen reed' }), { target: 'Lumen reed' });
  assert.deepEqual(createWorldWorkBindings({}).decode({ target: '3,4,🔘' }), { target: '3,4,🔘' });
  assert.throws(() => createWorldWorkBindings({}).decode({ target: 's0' }), {
    code: 'invalid_edit',
  });
});

test('target table uses installed labels as descriptions and never exposes private identities', () => {
  const bindings = createWorldWorkBindings({
    ...fixture(),
    palette: [{ emoji: '🪶', label: 'Lumen reed' }],
  });
  assert.equal(bindings.table[0].label, 'Lumen reed');
  assert.equal(bindings.table[1].label, undefined);
  assert.ok(!JSON.stringify(bindings.table).includes('persisted-'));
  assert.ok(!JSON.stringify(bindings.table).includes(source.id));
  bindings.table[0].x = 0;
  assert.equal(bindings.table[0].x, 53);
});

test('saved wires outside the inspected view expose unavailable targets rather than unusable UUIDs', () => {
  const view = fixture();
  view.items[0].connections.push({ output: 'tread', target: 'uninspected-uuid', input: 'awaken' });
  const bindings = createWorldWorkBindings(view);
  const shown = bindings.present(view);
  assert.deepEqual(shown.items[0].connections[1], {
    output: 'tread',
    input: 'awaken',
    target: null,
    targetUnavailable: true,
  });
  assert.equal(shown.items[0].connections[0].target, 's1');
  assert.ok(!JSON.stringify(shown).includes('uninspected-uuid'));
  assert.equal(view.items[0].connections[1].target, 'uninspected-uuid');
  assert.deepEqual(bindings.decode({ connections: [{ source: 's0', targets: ['3,4,🔘'] }] }), {
    connections: [{ source: source.id, targets: ['3,4,🔘'] }],
  });
});
