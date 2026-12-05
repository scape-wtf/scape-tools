import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeTaskBindings } from './native-task-bindings.mjs';
const fixture = () =>
  createNativeTaskBindings({
    players: [{ id: 'player-id', name: 'Visitor' }],
    scene: {
      objects: [
        { id: 'object-a', emoji: '🎲' },
        { id: 'object-b', emoji: '🔔' },
      ],
    },
    appearance: { expressions: ['smile'] },
  });

test('unsupported discovery uses exact current labels and retains duplicate-target ambiguity', () => {
  const state = {
    scene: {
      objects: [
        { id: 'first', emoji: '🔮', gizmoLabel: 'Prism tuner' },
        { id: 'second', emoji: '🔮', gizmoLabel: 'Prism tuner' },
        { id: 'decoration', emoji: '🌲' },
      ],
    },
  };
  const bindings = createNativeTaskBindings(state);
  assert.deepEqual(bindings.uninspectedNamedGizmos('Activate the PRISM TUNER.'), ['o0', 'o1']);
  assert.deepEqual(bindings.uninspectedNamedGizmos('Activate the Prism tuners.'), []);
  assert.deepEqual(bindings.uninspectedNamedGizmos('Activate the AntiPrism tuner.'), []);
  assert.deepEqual(bindings.uninspectedNamedGizmos('Move the tree.'), []);
  bindings.inspected('first', { choices: [] });
  assert.deepEqual(bindings.uninspectedNamedGizmos('Activate Prism tuner.'), ['o1']);
  assert.deepEqual(
    bindings.uninspectedNamedGizmos('Activate Prism tuner.', {
      scene: { objects: [state.scene.objects[0]] },
    }),
    [],
  );
  bindings.inspected('second', {
    choices: [{ choice: 'a'.repeat(64), label: 'Activate', fields: [] }],
  });
  assert.deepEqual(bindings.uninspectedNamedGizmos('Activate Prism tuner.'), []);
  assert.deepEqual(
    createNativeTaskBindings(state).uninspectedNamedGizmos('Activate Prism tuner.'),
    ['o0', 'o1'],
    'old choices cannot establish current controls in a fresh task',
  );
});

test('private surface and control actions normalize to public use without widening capabilities', () => {
  const state = {
    self: { floor: 0 },
    players: [{ id: 'player' }],
    scene: {
      floor: 0,
      objects: [
        { id: 'surface', emoji: '🪶', stepTarget: true, floor: 0 },
        { id: 'control', emoji: '🔔', floor: 0 },
        { id: 'upstairs', emoji: '🪶', stepTarget: true, floor: 1 },
      ],
    },
  };
  const bindings = createNativeTaskBindings(state);
  bindings.inspected('control', { choices: [{ choice: 'a'.repeat(64), fields: [] }] });
  assert.deepEqual(
    bindings.plan({
      steps: [
        { action: 'visit', target: 'o0' },
        { action: 'enter_surface', target: 'o0', repeat: 2 },
        { action: 'operate_control', target: 'o1', choice: 'c0' },
      ],
    }).steps,
    [
      { action: 'visit', target: 'surface' },
      { action: 'use', target: 'surface', repeat: 2 },
      { action: 'use', target: 'control', choice: 'a'.repeat(64) },
    ],
  );
  assert.deepEqual(
    bindings.plan({
      steps: [
        { action: 'use', target: 'o0', repeat: 2 },
        { action: 'use', target: 'o1', choice: 'c0' },
      ],
    }).steps,
    [
      { action: 'use', target: 'surface', repeat: 2 },
      { action: 'use', target: 'control', choice: 'a'.repeat(64) },
    ],
    'public use remains compatible for both movement repeats and inspected controls',
  );
  for (const step of [
    { action: 'enter_surface', target: 'p0' },
    { action: 'enter_surface', target: 'o1' },
    { action: 'enter_surface', target: 'o2' },
    { action: 'enter_surface', target: 'o0', choice: 'c0' },
    { action: 'operate_control', target: 'o1' },
    { action: 'operate_control', target: 'o0', choice: 'c0' },
    { action: 'operate_control', target: 'o1', choice: 'unknown' },
  ])
    assert.throws(() => bindings.plan({ steps: [step] }));
  const fresh = structuredClone(state);
  fresh.scene.objects[0].stepTarget = undefined;
  assert.throws(() => bindings.plan({ steps: [{ action: 'enter_surface', target: 'o0' }] }, fresh));
  bindings.inspected('control', { choices: [{ choice: 'b'.repeat(64), fields: [] }] });
  assert.throws(() =>
    bindings.plan({ steps: [{ action: 'operate_control', target: 'o1', choice: 'c0' }] }),
  );
});

test('native scoped references bind exact players, objects, expressions and inspected controls', () => {
  const bindings = fixture();
  assert.equal(bindings.object('o0'), 'object-a');
  const view = bindings.inspected('object-a', {
    choices: [{ choice: 'a'.repeat(64), fields: [{ id: 'count', kind: 'number' }] }],
  });
  assert.equal(view.choices[0].choice, 'c0');
  assert.deepEqual(view.choices[0].fields, [{ id: 'count', kind: 'number' }]);
  assert.deepEqual(
    bindings.plan({
      steps: [
        { action: 'approach', target: 'p0' },
        { action: 'use', target: 'o0', choice: 'c0', values: { count: 2 } },
        { action: 'express', target: 'e0' },
      ],
    }).steps,
    [
      { action: 'approach', target: 'player-id' },
      { action: 'use', target: 'object-a', choice: 'a'.repeat(64), values: { count: 2 } },
      { action: 'express', target: 'smile' },
    ],
  );
});

test('malformed private steps name the missing or unexpected schema fields', () => {
  const bindings = fixture();
  for (const [step, expected] of [
    [{ step: 'visit', objectId: 'o0' }, /Step 1 requires an action field.*target/],
    [{ action: 'visit', objectId: 'o0' }, /Step 1.*requires target/],
    [
      { action: 'visit', target: 'o0', radius: 1 },
      /Step 1.*unexpected fields: radius.*action, target, repeat/,
    ],
    [{ action: 'step_on', target: 'o0' }, /Step 1.*unknown action.*enter_surface/],
  ])
    assert.throws(() => bindings.plan({ steps: [step] }), expected);
});

test('native scoped references reject unknown, wrong-kind, stale and cross-target choices', () => {
  const bindings = fixture();
  bindings.inspected('object-a', { choices: [{ choice: 'a'.repeat(64) }] });
  for (const step of [
    { action: 'approach', target: 'o0' },
    { action: 'visit', target: 'p0' },
    { action: 'use', target: 'unknown' },
    { action: 'use', target: 'o1', choice: 'c0' },
    { action: 'use', target: 'o0', choice: 'Roll' },
  ])
    assert.throws(() => bindings.plan({ steps: [step] }));
  bindings.inspected('object-a', { choices: [{ choice: 'b'.repeat(64) }] });
  assert.throws(() => bindings.plan({ steps: [{ action: 'use', target: 'o0', choice: 'c0' }] }));
  assert.throws(() =>
    bindings.plan({ steps: [{ action: 'use', target: 'o0', choice: 'a'.repeat(64) }] }),
  );
  assert.equal(
    bindings.plan({ steps: [{ action: 'use', target: 'o0', choice: 'c1' }] }).steps[0].choice,
    'b'.repeat(64),
  );
});

test('native bindings preserve fields for authoritative validation and never invent missing inputs', () => {
  const bindings = fixture();
  bindings.inspected('object-a', {
    choices: [{ choice: 'a'.repeat(64), fields: [{ id: 'text', kind: 'text' }] }],
  });
  assert.throws(
    () => bindings.plan({ steps: [{ action: 'use', target: 'o0', choice: 'c0' }] }),
    /exactly/,
  );
  assert.throws(
    () =>
      bindings.plan({
        steps: [{ action: 'use', target: 'o0', choice: 'c0', values: { wrong: 'text' } }],
      }),
    /exactly/,
  );
  assert.deepEqual(
    bindings.plan({
      steps: [{ action: 'use', target: 'o0', choice: 'c0', values: { text: 'hello' } }],
    }).steps[0].values,
    { text: 'hello' },
  );
  assert.throws(() => bindings.plan({ steps: [{ action: 'follow' }] }));
  assert.throws(() => bindings.plan({}));
});

test('native presentation only rewrites structural references, never user text or form values', () => {
  const bindings = fixture();
  const token = 'a'.repeat(64);
  bindings.inspected('object-a', { choices: [{ choice: token }] });
  const view = bindings.present({
    id: 'player-id',
    speaker: 'player-id',
    target: 'object-a',
    choice: token,
    text: 'smile',
    name: 'player-id',
    label: 'object-a',
    request: 'smile',
    expressions: ['smile'],
    values: { target: 'object-a', choice: token, name: 'smile' },
    fields: [{ label: 'smile', value: token }],
  });
  assert.deepEqual(view, {
    id: 'p0',
    speaker: 'p0',
    target: 'o0',
    choice: 'c0',
    text: 'smile',
    name: 'player-id',
    label: 'object-a',
    request: 'smile',
    expressions: ['e0'],
    values: { target: 'object-a', choice: token, name: 'smile' },
    fields: [{ label: 'smile', value: token }],
  });
});

test('short references take precedence over colliding expression values', () => {
  const bindings = createNativeTaskBindings({
    players: [],
    appearance: { expressions: ['e1', 'smile'] },
  });
  assert.equal(
    bindings.plan({ steps: [{ action: 'express', target: 'e1' }] }).steps[0].target,
    'smile',
  );
});

test('native presentation keeps overlapping player, object and expression identifiers in their own kinds', () => {
  const observation = {
    self: { id: 'shared' },
    players: [{ id: 'shared', name: 'shared' }],
    scene: { objects: [{ id: 'shared', emoji: '🎲' }] },
    appearance: { expressions: ['shared'] },
  };
  const bindings = createNativeTaskBindings(observation);
  assert.equal(bindings.reference('shared', 'object'), 'o0');
  assert.equal(bindings.reference('shared', 'player'), 'p0');
  assert.equal(bindings.reference('shared', 'expression'), 'e0');
  assert.equal(bindings.reference('shared'), 'shared');
  const view = bindings.present(observation);
  assert.equal(view.self.id, 'shared');
  assert.equal(view.players[0].id, 'p0');
  assert.equal(view.players[0].name, 'shared');
  assert.equal(view.scene.objects[0].id, 'o0');
  assert.deepEqual(view.appearance.expressions, ['e0']);
  assert.deepEqual(
    bindings
      .present([
        { action: 'follow', target: 'shared' },
        { action: 'use', target: 'shared' },
        { action: 'express', target: 'shared' },
      ])
      .map(step => step.target),
    ['p0', 'o0', 'e0'],
  );
});

test('required physical effects cannot be waived by a complete-looking but incomplete or reordered plan', async () => {
  const { assertNativeTaskRequirements } = await import('./native-task-bindings.mjs');
  const required = [
    { action: 'approach', target: 'speaker' },
    { action: 'use', target: 'control-object', control: true },
  ];
  const approach = { action: 'approach', target: 'speaker' },
    use = { action: 'use', target: 'control-object', choice: 'token' };
  for (const steps of [
    [approach, { action: 'visit', target: 'control-object' }],
    [use, approach],
    [{ ...approach, target: 'other' }, use],
    [approach, { action: 'use', target: 'control-object' }],
  ])
    assert.throws(() => assertNativeTaskRequirements(steps, required), {
      code: 'task_plan_mismatch',
    });
  assert.doesNotThrow(() =>
    assertNativeTaskRequirements(
      [approach, { action: 'visit', target: 'control-object' }, use],
      required,
    ),
  );
  assert.doesNotThrow(() =>
    assertNativeTaskRequirements(
      [{ action: 'stop' }, { action: 'follow', target: 'speaker' }],
      [{ action: 'stop' }, { action: 'follow', target: 'speaker' }],
    ),
  );
});

test('literal named controls require inspection and the exact effect, without extra persistent actions', async () => {
  const { assertNativeTaskRequirements } = await import('./native-task-bindings.mjs');
  const bindings = createNativeTaskBindings({
    scene: { objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice' }] },
  });
  assert.throws(
    () => bindings.requirements('Come here, then roll the die.', 'Chucky', 'speaker'),
    /Inspect/,
  );
  bindings.inspected('die', {
    choices: [
      { label: 'Roll', choice: 'roll' },
      { label: 'Reset', choice: 'reset' },
    ],
  });
  const { required, complete } = bindings.requirements(
    'Come here, then roll the die.',
    'Chucky',
    'speaker',
  );
  assert.equal(complete, true);
  assert.deepEqual(required, [
    { action: 'approach', target: 'speaker' },
    { action: 'use', target: 'die', choice: 'roll', control: true },
  ]);
  const approach = { action: 'approach', target: 'speaker' },
    use = { action: 'use', target: 'die', choice: 'roll' };
  for (const steps of [
    [approach, { action: 'visit', target: 'die' }],
    [approach, { ...use, choice: 'reset' }],
    [approach, { action: 'follow', target: 'speaker' }, use],
    [use, approach],
    [approach, use, use],
    [{ action: 'visit', target: 'die' }, approach, use],
    [approach, use, { action: 'visit', target: 'die' }],
  ])
    assert.throws(() => assertNativeTaskRequirements(steps, required, { complete }), {
      code: 'task_plan_mismatch',
    });
  assert.doesNotThrow(() =>
    assertNativeTaskRequirements([approach, { action: 'visit', target: 'die' }, use], required, {
      complete,
    }),
  );
});

test('control grounding leaves unrelated, ambiguous and nonimperative language to semantic review', () => {
  const bindings = createNativeTaskBindings({
    scene: { objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice' }] },
  });
  for (const message of [
    'Roll a joint',
    'Come here then roll it',
    'Explain "roll the die"',
    'If I ask, come here then roll the die',
    'Do not roll the die',
  ]) {
    const { required, complete } = bindings.requirements(message, 'Chucky', 'speaker');
    assert.equal(complete, false);
    assert.ok(required.every(item => item.action !== 'use'));
  }
  bindings.inspected('die', {
    choices: [
      { label: 'Roll', choice: 'one' },
      { label: 'Roll', choice: 'two' },
    ],
  });
  assert.equal(bindings.requirements('Roll the die', 'Chucky', 'speaker').complete, false);
  const ambiguous = createNativeTaskBindings({
    scene: {
      objects: [
        { id: 'a', emoji: '🎲', gizmoLabel: 'Dice' },
        { id: 'b', emoji: '🎲', gizmoLabel: 'Dice' },
      ],
    },
  });
  assert.deepEqual(ambiguous.requirements('Roll the die', 'Chucky', 'speaker'), {
    required: [],
    complete: false,
  });
});

for (const [label, name, message] of [
  ['Why do people say', 'come here', 'Why do people say come here and follow me?'],
  ['Tell Bob to', 'die', 'Tell Bob to die then follow me'],
  ['Say', 'come here', 'Say come here then follow me'],
  ['Ask Bob to', 'die', 'Ask Bob to die then follow me'],
  ['Repeat', 'come here', 'Come here then repeat come here'],
  ['Describe', 'die', 'Describe die then follow me'],
  ['Translate', 'come here', 'Translate come here then follow me'],
  ['Bob said', 'come here', 'Bob said come here then follow me'],
  ['No need to', 'come here', 'No need to come here then follow me'],
  ['Bob, come', 'here', 'Bob, come here then follow me'],
]) {
  test(`untrusted control labels cannot manufacture hard actions from communication: ${message}`, () => {
    const bindings = createNativeTaskBindings({
      players: [{ id: 'speaker' }],
      scene: { objects: [{ id: 'control', emoji: '🔘', gizmoLabel: name }] },
    });
    bindings.inspected('control', { choices: [{ label, choice: 'a'.repeat(64), fields: [] }] });
    assert.deepEqual(bindings.requirements(message, 'Chucky', 'speaker'), {
      required: [],
      complete: false,
    });
  });
}

test('literal control requests retain hard requirements after conservative communication guards', () => {
  const bindings = createNativeTaskBindings({
    players: [{ id: 'speaker' }],
    scene: { objects: [{ id: 'control', emoji: '🔘', gizmoLabel: 'button' }] },
  });
  bindings.inspected('control', {
    choices: [{ label: 'Press', choice: 'a'.repeat(64), fields: [] }],
  });
  const result = bindings.requirements(
    'Chucky, could you please press the button then follow me?',
    'Chucky',
    'speaker',
  );
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.required.map(step => step.action),
    ['use', 'follow'],
  );
});

for (const gesture of ['tap', 'bump']) {
  test(`exact SDK ${gesture} labels ground the offered action without losing the full display label`, () => {
    const bindings = createNativeTaskBindings({
      scene: { objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice' }] },
    });
    bindings.inspected('die', {
      choices: [{ label: `${gesture} · roll`, choice: 'roll-token', fields: [] }],
    });
    for (const message of [
      'Come here then roll the die',
      `Come here then ${gesture} · roll the die`,
    ]) {
      const result = bindings.requirements(message, 'Chucky', 'speaker');
      assert.equal(result.complete, true);
      assert.deepEqual(result.required, [
        { action: 'approach', target: 'speaker' },
        { action: 'use', target: 'die', choice: 'roll-token', control: true },
      ]);
    }
  });
}

for (const label of [
  'Tap · roll',
  'tap · Roll',
  'tap·roll',
  'tap • roll',
  'press · roll',
  ' tap · roll',
  'tap · roll ',
  'tap · roll\n',
  'tap · roll extra',
  'tap · roll then follow me',
  'tap · roll.reset',
  'tap · roll/steal',
]) {
  test(`SDK gesture normalization rejects lookalike or extended labels (${JSON.stringify(label)})`, () => {
    const bindings = createNativeTaskBindings({
      scene: { objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice' }] },
    });
    bindings.inspected('die', { choices: [{ label, choice: 'token' }] });
    assert.deepEqual(bindings.requirements('Come here then roll the die', 'Chucky', 'speaker'), {
      required: [],
      complete: false,
    });
  });
}

test('SDK action aliases preserve ambiguity, requested effects and communication guards', () => {
  const bindings = createNativeTaskBindings({
    scene: { objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice' }] },
  });
  bindings.inspected('die', {
    choices: [
      { label: 'tap · roll', choice: 'roll' },
      { label: 'Reset', choice: 'reset' },
    ],
  });
  for (const message of [
    'Come here then roll the die twice',
    'Say roll the die then follow me',
    'Why roll the die then follow me',
    'Do not roll the die then follow me',
    'Come here then ring the die',
  ])
    assert.deepEqual(bindings.requirements(message, 'Chucky', 'speaker'), {
      required: [],
      complete: false,
    });
  bindings.inspected('die', {
    choices: [
      { label: 'tap · roll', choice: 'tap-roll' },
      { label: 'bump · roll', choice: 'bump-roll' },
    ],
  });
  assert.deepEqual(bindings.requirements('Roll the die', 'Chucky', 'speaker'), {
    required: [],
    complete: false,
  });
  bindings.inspected('die', {
    choices: [
      { label: 'tap · say', choice: 'say' },
      { label: 'bump · why', choice: 'why' },
    ],
  });
  for (const message of ['Say die then follow me', 'Why die then follow me'])
    assert.deepEqual(bindings.requirements(message, 'Chucky', 'speaker'), {
      required: [],
      complete: false,
    });
});

test('native requirement preflight collects inspection targets without changing strict planner validation', () => {
  const bindings = createNativeTaskBindings({
    scene: { objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice' }] },
  });
  const message = 'Come here then roll the die';
  assert.deepEqual(
    bindings.requirements(message, 'Chucky', 'speaker', { collectInspections: true }),
    { required: [], complete: false, inspectionTargets: ['die'] },
  );
  assert.throws(() => bindings.requirements(message, 'Chucky', 'speaker'), /Inspect/);
  bindings.inspected('die', { choices: [{ label: 'tap · roll', choice: 'token', fields: [] }] });
  const result = bindings.requirements(message, 'Chucky', 'speaker', { collectInspections: true });
  assert.equal(result.complete, true);
  assert.deepEqual(result.inspectionTargets, []);
  assert.deepEqual(
    result.required.map(step => step.action),
    ['approach', 'use'],
  );
});

test('wrong target kinds explain the native action repair without guessing another target', () => {
  const bindings = fixture();
  assert.throws(
    () => bindings.plan({ steps: [{ action: 'visit', target: 'p0' }] }),
    /Player references require approach or follow/,
  );
  assert.throws(
    () => bindings.plan({ steps: [{ action: 'approach', target: 'o0' }] }),
    /Object references require visit or use/,
  );
});

// Target identity is shared by shortcuts and ordinary model tool admission.
test('native target identity distinguishes ambiguity, bound coordinates, and semantic qualifiers', async () => {
  const { resolveNativeObjectTargets: resolve, assertNativeObjectTargets: admit } =
    await import('./native-task-bindings.mjs');
  const state = {
    self: { floor: 0 },
    scene: {
      objects: [
        { id: 'switch-a', gizmoLabel: 'Beacon switch', x: 2, y: 4, floor: 0 },
        { id: 'switch-b', gizmoLabel: 'Beacon switch', x: 7, y: 4, floor: 1 },
        { id: 'bench', gizmoLabel: 'Bench', x: 2, y: 4, floor: 0 },
      ],
    },
  };
  for (const text of [
    'Activate the Beacon switch.',
    'Activate the BEACON SWITCH.',
    'Activate the Beacon switch and visit the Bench at (2, 4).',
  ]) {
    assert.equal(resolve(text, state).status, 'ambiguous', text);
    assert.throws(() => admit(text, state, ['switch-a']), { code: 'clarification_required' });
  }
  for (const text of [
    'Activate the Beacon switch at (7, 4).',
    'Activate the Beacon switch on floor 1.',
    'Activate the Beacon switch on floor 1 at (7, 4).',
    'Activate switch-b.',
  ]) {
    assert.equal(resolve(text, state).status, 'unique', text);
    assert.deepEqual(resolve(text, state).targets, ['switch-b']);
    assert.doesNotThrow(() => admit(text, state, ['switch-b']));
    assert.throws(() => admit(text, state, ['switch-a']), /uniquely identified/);
  }
  for (const text of [
    'Activate the nearest Beacon switch.',
    'Activate the Beacon switch beside the Bench at (2, 4).',
    'Choose either Beacon switch.',
    'Activate the Beacon switch at (9, 9).',
  ]) {
    assert.equal(resolve(text, state).status, 'unresolved', text);
    assert.equal(resolve(text, state).reviewRequired, true);
  }
  assert.equal(resolve('Activate every Beacon switch.', state).status, 'unresolved');
  assert.equal(resolve('Activate every Beacon switch.', state).reviewRequired, true);
  assert.equal(resolve('Activate the antiBeacon switch.', state).candidates.length, 0);
  assert.equal(
    resolve('Activate the Beacon switch.', { scene: { objects: [state.scene.objects[0]] } }).status,
    'unique',
  );
  assert.equal(resolve('Come here.', state).reviewRequired, false);
});

test('reviewed compound tasks may include another control without substituting a grounded named instance', async () => {
  const { assertNativeObjectTargets: admit } = await import('./native-task-bindings.mjs');
  const observation = {
    scene: {
      objects: [
        { id: 'switch-a', gizmoLabel: 'Beacon switch', x: 4, y: 3 },
        { id: 'switch-b', gizmoLabel: 'Beacon switch', x: 8, y: 3 },
        { id: 'tally-id', gizmoLabel: 'Tally panel', x: 10, y: 3 },
      ],
    },
  };
  const message = 'Activate the Beacon switch at (4, 3), then reset the counter.';
  assert.doesNotThrow(() =>
    admit(message, observation, ['switch-a', 'tally-id'], { reviewed: true }),
  );
  assert.throws(
    () => admit(message, observation, ['switch-b', 'tally-id'], { reviewed: true }),
    /uniquely identified/,
  );
  assert.throws(
    () => admit('Activate the Beacon switch at (4, 3).', observation, ['tally-id']),
    /uniquely identified/,
  );
});

test('a second named action cannot erase explicit coordinate identity for the first', async () => {
  const { assertNativeObjectTargets: admit } = await import('./native-task-bindings.mjs');
  const observation = {
    scene: {
      objects: [
        { id: 'switch-a', gizmoLabel: 'Beacon switch', x: 4, y: 3 },
        { id: 'switch-b', gizmoLabel: 'Beacon switch', x: 8, y: 3 },
        { id: 'bench-id', gizmoLabel: 'Bench', x: 10, y: 3 },
      ],
    },
  };
  const message = 'Activate the Beacon switch at (4, 3), then visit the Bench.';
  assert.doesNotThrow(() =>
    admit(message, observation, ['switch-a', 'bench-id'], { reviewed: true }),
  );
  assert.throws(
    () => admit(message, observation, ['switch-b', 'bench-id'], { reviewed: true }),
    /uniquely identified/,
  );
  assert.doesNotThrow(() =>
    admit(
      'Activate the Beacon switch at (4, 3), then activate the Beacon switch at (8, 3).',
      observation,
      ['switch-a', 'switch-b'],
      { reviewed: true },
    ),
  );
});

test('explicit IDs authorize another instance without making a leading verb collision an ambiguous noun', async () => {
  const { assertNativeObjectTargets: admit, resolveNativeObjectTargets: resolve } =
    await import('./native-task-bindings.mjs');
  const scene = {
    objects: [
      { id: 'first-switch', gizmoLabel: 'Beacon switch', x: 4, y: 3 },
      { id: 'second-switch', gizmoLabel: 'Beacon switch', x: 8, y: 3 },
    ],
  };
  assert.doesNotThrow(() =>
    admit(
      'Activate Beacon switch at (4,3), then activate second-switch.',
      { scene },
      ['first-switch', 'second-switch'],
      { reviewed: true },
    ),
  );
  const observation = {
    scene: {
      objects: [
        { id: 'switch-a', gizmoLabel: 'Switch' },
        { id: 'switch-b', gizmoLabel: 'Switch' },
        { id: 'lantern-id', gizmoLabel: 'Lantern' },
      ],
    },
  };
  assert.equal(resolve('Switch off the Lantern.', observation).status, 'unresolved');
  assert.equal(resolve('Switch off the Lantern.', observation).reviewRequired, true);
  assert.equal(resolve('Activate the Switch.', observation).status, 'ambiguous');
});

function anaphoricTargetObservation() {
  return {
    self: { floor: 0 },
    scene: {
      objects: [
        { id: 'key-a', emoji: '🎹', pianoNote: 'C4', x: 2, y: 2, floor: 0 },
        { id: 'key-b', emoji: '🎹', pianoNote: 'G4', x: 6, y: 2, floor: 0 },
        { id: 'star-a', emoji: '🌟', x: 2, y: 1, floor: 0 },
        { id: 'bell-a', emoji: '🔔', gizmoLabel: 'Bell', x: 3, y: 3, floor: 0 },
        { id: 'bell-b', emoji: '🔔', gizmoLabel: 'Bell', x: 7, y: 3, floor: 0 },
      ],
    },
  };
}

for (const message of [
  'I mean the piano key beside the star 🌟. Enter that key once.',
  'I mean the nearest Bell. Activate this Bell once.',
  'I mean the Bell at (3, 3). Activate the same Bell once.',
])
  test(`a single qualified antecedent sends anaphoric targets to semantic review: ${message}`, async () => {
    const { resolveNativeObjectTargets: resolve, assertNativeObjectTargets: admit } =
      await import('./native-task-bindings.mjs');
    const observation = anaphoricTargetObservation();
    const result = resolve(message, observation);
    assert.equal(result.status, 'unresolved');
    assert.equal(result.reviewRequired, true);
    assert.throws(() => admit(message, observation, ['key-a']), { code: 'task_planning_required' });
    // Admission cannot choose the relative target. Whole-plan semantic review is still required.
    assert.doesNotThrow(() => admit(message, observation, [], { reviewed: true }));
  });

for (const message of [
  'Enter that key once.',
  'Consider the key nearest the star and the key farthest from the star. Enter that key once.',
  'I mean the key beside the star. Ring that Bell once.',
  'I mean the key beside the star. Enter a key once.',
  'I mean the key beside the star. Enter that other key once.',
  'Enter that key once. I mean the key beside the star.',
  'Consider every key. Enter that key once.',
])
  test(`anaphora cannot waive a missing or conflicting antecedent: ${message}`, async () => {
    const { resolveNativeObjectTargets: resolve, assertNativeObjectTargets: admit } =
      await import('./native-task-bindings.mjs');
    const observation = anaphoricTargetObservation();
    assert.equal(resolve(message, observation).status, 'ambiguous');
    assert.throws(() => admit(message, observation, ['key-a'], { reviewed: true }), {
      code: 'clarification_required',
    });
  });

test('anaphoric review retains an earlier coordinate identity while allowing a different named task target', async () => {
  const { assertNativeObjectTargets: admit } = await import('./native-task-bindings.mjs');
  const observation = anaphoricTargetObservation();
  const message = 'I mean the Bell at (3, 3). Activate the same Bell once, then visit star-a.';
  assert.doesNotThrow(() => admit(message, observation, ['bell-a', 'star-a'], { reviewed: true }));
  assert.throws(
    () => admit(message, observation, ['bell-b', 'star-a'], { reviewed: true }),
    /uniquely identified/,
  );
});

test('a qualified anaphoric action reaches the planning and review roles before queue admission', async () => {
  const { createModelPolicy } = await import('./model-policy.mjs');
  const { parseAgentConfig } = await import('./runner-config.mjs');
  const { taskTool } = await import('./tasks.mjs');
  const player = {
    id: 'visitor',
    text: 'I mean the piano key beside the star 🌟. Enter that key once.',
  };
  const observation = { ...anaphoricTargetObservation(), status: 'connected', players: [player] };
  const requests = [],
    effects = [];
  const policy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'fixture-conversation' },
      models: { planning: 'fixture-planning', review: 'fixture-review' },
    }),
    toolDefinitions: [taskTool],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      const reviewing = request.tools[0].function.name === 'agent_review_task';
      requests.push(request.model);
      const input = JSON.parse(request.messages.at(-1).content);
      if (reviewing) {
        assert.deepEqual(effects, [], 'no action may precede independent review');
        assert.equal(input.sourceClauses.length, 1);
      }
      const args = reviewing
        ? {
            verdict: 'complete',
            coverage: [{ clause: input.sourceClauses[0].id, kind: 'action', steps: [1] }],
          }
        : { steps: [{ action: 'enter_surface', target: 'o0' }] };
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'call-' + requests.length,
                    type: 'function',
                    function: {
                      name: reviewing ? 'agent_review_task' : 'agent_task',
                      arguments: JSON.stringify(args),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', actionScope: 'single', taskPlanning: false },
      ],
    },
    {
      observation,
      signal: new AbortController().signal,
      tools: {
        call: async (name, args) => {
          effects.push({ name, args });
          return { accepted: true };
        },
      },
      stop() {},
    },
  );
  assert.deepEqual(requests, ['fixture-planning', 'fixture-review']);
  assert.deepEqual(effects, [
    { name: 'agent_task', args: { steps: [{ action: 'use', target: 'key-a' }] } },
  ]);
});

import {
  assertNativeObjectTargets as coordinateIdentityGuard,
  resolveNativeObjectTargets as coordinateIdentityResolve,
} from './native-task-bindings.mjs';
const coordinateIdentityScene = () => ({
  self: { floor: 0 },
  scene: {
    floor: 0,
    objects: [
      { id: 'pulse-first', gizmoLabel: 'Pulse station', emoji: '🔔', x: 2, y: 3, floor: 0 },
      { id: 'pulse-second', gizmoLabel: 'Pulse station', emoji: '🔔', x: 5, y: 3, floor: 0 },
      { id: 'pulse-third', gizmoLabel: 'Pulse station', emoji: '🔔', x: 8, y: 3, floor: 0 },
      { id: 'pattern-source', gizmoLabel: 'Pattern source', emoji: '🧵', x: 3, y: 3, floor: 0 },
    ],
  },
});
const coordinateIdentityRequest =
  'First activate Pulse station (2, 3). Next prepare on Pattern source and activate at (5, 3).';

test('BUG622 coordinate-only second target in reviewed multi-target plan must not inherit first-instance exclusion', () => {
  assert.doesNotThrow(() =>
    coordinateIdentityGuard(
      coordinateIdentityRequest,
      coordinateIdentityScene(),
      ['pulse-first', 'pattern-source', 'pulse-second'],
      { reviewed: true },
    ),
  );
  assert.ok(
    !coordinateIdentityResolve(
      coordinateIdentityRequest,
      coordinateIdentityScene(),
    ).excludedTargets.includes('pulse-second'),
  );
});
test('BUG622 repeated arbitrary control verb needs no print-specific grammar', () => {
  const text = 'First pulse Pulse station (2, 3). Then pulse at (5, 3).';
  assert.doesNotThrow(() =>
    coordinateIdentityGuard(text, coordinateIdentityScene(), ['pulse-first', 'pulse-second'], {
      reviewed: true,
    }),
  );
});
test('coordinate ellipsis does not waive the full scene-aware review requirement', () => {
  assert.throws(() =>
    coordinateIdentityGuard(coordinateIdentityRequest, coordinateIdentityScene(), [
      'pulse-first',
      'pattern-source',
      'pulse-second',
    ]),
  );
});
test('an unrelated extra duplicate remains excluded after the reviewed coordinate sequence', () => {
  assert.throws(() =>
    coordinateIdentityGuard(
      coordinateIdentityRequest,
      coordinateIdentityScene(),
      ['pulse-first', 'pattern-source', 'pulse-second', 'pulse-third'],
      { reviewed: true },
    ),
  );
});
test('a single qualified request still rejects a substituted duplicate even after review', () => {
  assert.throws(() =>
    coordinateIdentityGuard(
      'Activate Pulse station (2, 3).',
      coordinateIdentityScene(),
      ['pulse-second'],
      {
        reviewed: true,
      },
    ),
  );
});
for (const suffix of [
  'Do not activate at (5, 3).',
  'Never activate at (5, 3).',
  'The manual says "activate at (5, 3)".',
  'The other station is at (5, 3).',
  'If I return, activate at (5, 3).',
  'Why would somebody activate at (5, 3)?',
])
  test(`nonoperative coordinates cannot remove identity exclusions: ${suffix}`, () => {
    assert.throws(() =>
      coordinateIdentityGuard(
        'Activate Pulse station (2, 3). ' + suffix,
        coordinateIdentityScene(),
        ['pulse-first', 'pulse-second'],
        { reviewed: true },
      ),
    );
  });
test('same coordinate on multiple floors cannot pick a second identity without a floor qualifier', () => {
  const observation = coordinateIdentityScene();
  observation.scene.objects.push({ ...observation.scene.objects[1], id: 'upper', floor: 1 });
  assert.throws(() =>
    coordinateIdentityGuard(
      coordinateIdentityRequest,
      observation,
      ['pulse-first', 'pattern-source', 'upper'],
      {
        reviewed: true,
      },
    ),
  );
});
test('coordinates absent from the current scene cannot rescue another observed target', () => {
  assert.throws(() =>
    coordinateIdentityGuard(
      coordinateIdentityRequest.replace('(5, 3)', '(99, 99)'),
      coordinateIdentityScene(),
      ['pulse-first', 'pattern-source', 'pulse-second'],
      { reviewed: true },
    ),
  );
});

test('BUG622 explicit ordered coordinate references allow a different command head only after review', () => {
  const message = 'Pulse Pulse station (2, 3), then activate at (5, 3).';
  assert.doesNotThrow(() =>
    coordinateIdentityGuard(message, coordinateIdentityScene(), ['pulse-first', 'pulse-second'], {
      reviewed: true,
    }),
  );
  assert.throws(
    () =>
      coordinateIdentityGuard(message, coordinateIdentityScene(), ['pulse-first', 'pulse-second']),
    {
      code: 'task_planning_required',
    },
  );
  assert.throws(() =>
    coordinateIdentityGuard(
      message,
      coordinateIdentityScene(),
      ['pulse-first', 'pulse-second', 'pulse-third'],
      {
        reviewed: true,
      },
    ),
  );
});

for (const suffix of [
  'The manual says prepare a pattern and activate at (5, 3).',
  'Never prepare a pattern and activate at (5, 3).',
  'Explain the pattern, then activate at (5, 3).',
  'The other station is available at (5, 3).',
  'Activate the sign describing a station at (5, 3).',
])
  test(`BUG622 coordinate reference framing survives conjunctions: ${suffix}`, () => {
    const observation = coordinateIdentityScene();
    observation.scene.objects.push({ id: 'sign', gizmoLabel: 'sign', x: 1, y: 1, floor: 0 });
    assert.throws(() =>
      coordinateIdentityGuard(
        'Activate Pulse station (2, 3). ' + suffix,
        observation,
        ['pulse-first', 'pulse-second'],
        {
          reviewed: true,
        },
      ),
    );
  });

test('BUG622 coordinates modifying an unobserved object cannot identify another family member', () => {
  for (const operand of [
    'a sign describing machinery',
    'an unknown console',
    'the panel near a station',
  ]) {
    const message = `Activate Pulse station (2, 3). Then activate ${operand} at (5, 3).`;
    assert.throws(() =>
      coordinateIdentityGuard(message, coordinateIdentityScene(), ['pulse-first', 'pulse-second'], {
        reviewed: true,
      }),
    );
  }
});

test('BUG622 numeric and pronominal coordinate operands still require review', () => {
  for (const operand of ['17', 'it', 'that']) {
    const message = `Activate Pulse station (2, 3). Then pulse ${operand} at (5, 3).`;
    assert.doesNotThrow(() =>
      coordinateIdentityGuard(message, coordinateIdentityScene(), ['pulse-first', 'pulse-second'], {
        reviewed: true,
      }),
    );
    assert.throws(
      () =>
        coordinateIdentityGuard(message, coordinateIdentityScene(), [
          'pulse-first',
          'pulse-second',
        ]),
      { code: 'task_planning_required' },
    );
  }
});

test('BUG622 explicit floor resolves coordinate ellipsis without admitting the other floor', () => {
  const observation = coordinateIdentityScene();
  observation.scene.objects.push({ ...observation.scene.objects[1], id: 'upper', floor: 1 });
  const message = coordinateIdentityRequest.replace('(5, 3)', '(5, 3) on floor 1');
  assert.doesNotThrow(() =>
    coordinateIdentityGuard(message, observation, ['pulse-first', 'pattern-source', 'upper'], {
      reviewed: true,
    }),
  );
  assert.throws(() =>
    coordinateIdentityGuard(
      message,
      observation,
      ['pulse-first', 'pattern-source', 'pulse-second'],
      { reviewed: true },
    ),
  );
});

test('BUG622 two antecedent families at one coordinate remain unresolved rather than selecting a family', () => {
  const observation = coordinateIdentityScene();
  observation.scene.objects.push(
    { id: 'other-a', gizmoLabel: 'Echo control', x: 9, y: 3, floor: 0 },
    { id: 'other-b', gizmoLabel: 'Echo control', x: 5, y: 3, floor: 0 },
  );
  const message =
    'Activate Pulse station (2, 3). Activate Echo control (9, 3). Then activate at (5, 3).';
  assert.throws(() =>
    coordinateIdentityGuard(message, observation, ['pulse-first', 'other-a', 'pulse-second'], {
      reviewed: true,
    }),
  );
});
