import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeReferenceContext } from './native-reference-context.mjs';
import { assertNativeObjectTargets } from './native-task-bindings.mjs';

function fixture() {
  const observation = {
    sessionId: 's',
    self: { id: 'a', floor: 0 },
    scene: {
      sceneRevision: 3,
      objects: [
        { id: 'one', emoji: '🟦', gizmoLabel: 'Blue marker', x: 1, y: 1 },
        { id: 'two', emoji: '🟦', gizmoLabel: 'Blue marker', x: 2, y: 1 },
        { id: 'three', emoji: '🟨', gizmoLabel: 'Yellow marker', x: 3, y: 1 },
        { id: 'four', emoji: '🟨', gizmoLabel: 'Yellow marker', x: 4, y: 1 },
      ],
    },
  };
  let live = true;
  const message = 'Move the Blue marker, then move the Yellow marker.';
  const context = createNativeReferenceContext(message, observation, {
    receipt: { status: 'complete', instruction: 'Placed a blue square and a yellow square.' },
    assertCurrent() {
      if (!live) throw new Error('retired');
    },
  });
  const selections = [
    { group: 'r0', target: 'q1' },
    { group: 'r1', target: 'q2' },
  ];
  return {
    observation,
    message,
    context,
    selections,
    retire: () => {
      live = false;
    },
  };
}
test('BUG629: complete group maps preserve independent review and exact family membership', () => {
  const f = fixture(),
    binding = f.context.select(f.selections, f.observation);
  assert.throws(
    () =>
      assertNativeObjectTargets(f.message, f.observation, ['two', 'three'], {
        referenceBinding: binding,
      }),
    { code: 'task_planning_required' },
  );
  assertNativeObjectTargets(f.message, f.observation, ['two', 'three'], {
    reviewed: true,
    referenceBinding: binding,
  });
  assert.throws(() =>
    assertNativeObjectTargets(f.message, f.observation, ['one'], {
      reviewed: true,
      referenceBinding: binding,
    }),
  );
  for (const selections of [
    [],
    [f.selections[0]],
    [f.selections[0], f.selections[0]],
    [{ group: 'r0', target: 'q2' }, f.selections[1]],
    [{ group: 'r0', target: 'q999' }, f.selections[1]],
    [{ ...f.selections[0], extra: true }, f.selections[1]],
  ])
    assert.throws(() => f.context.select(selections, f.observation));
});
for (const mutation of [
  'session',
  'agent',
  'floor',
  'revision',
  'position',
  'emoji',
  'remove',
  'new-candidate',
  'retire',
  'request',
])
  test(`BUG629: bound reference map rejects ${mutation} drift`, () => {
    const f = fixture(),
      binding = f.context.select(f.selections, f.observation);
    if (mutation === 'session') f.observation.sessionId = 'replacement';
    if (mutation === 'agent') f.observation.self.id = 'replacement';
    if (mutation === 'floor') f.observation.self.floor = 1;
    if (mutation === 'revision') f.observation.scene.sceneRevision++;
    if (mutation === 'position') f.observation.scene.objects[0].x++;
    if (mutation === 'emoji') f.observation.scene.objects[0].emoji = '🟨';
    if (mutation === 'remove') f.observation.scene.objects.shift();
    if (mutation === 'new-candidate')
      f.observation.scene.objects.push({
        id: 'new',
        emoji: '🟦',
        gizmoLabel: 'Blue marker',
        x: 7,
        y: 1,
      });
    if (mutation === 'retire') f.retire();
    assert.throws(() =>
      binding.resolve(mutation === 'request' ? 'Different request.' : f.message, f.observation),
    );
  });
test('BUG629: oversized contextual evidence cannot silently truncate a family', () => {
  const f = fixture();
  assert.equal(
    createNativeReferenceContext(f.message, f.observation, {
      receipt: { status: 'complete', instruction: 'x'.repeat(13000) },
      assertCurrent() {},
    }),
    undefined,
  );
  f.observation.scene.objects = Array.from({ length: 33 }, (_, i) => ({
    id: `object${i}`,
    emoji: '🟦',
    gizmoLabel: 'Blue marker',
    x: i,
    y: 1,
  }));
  assert.equal(
    createNativeReferenceContext('Move the blue square.', f.observation, {
      receipt: { status: 'complete' },
      assertCurrent() {},
    }),
    undefined,
  );
});
