import { resolveNativeObjectTargets } from './native-task-bindings.mjs';

const stale = () =>
  Object.assign(new Error('The contextual object references changed.'), {
    code: 'request_superseded',
  });
const invalid = () =>
  Object.assign(
    new Error('Resolve every contextual object reference or ask which object is intended.'),
    { code: 'invalid_routing' },
  );
const identity = object =>
  JSON.stringify([
    object?.id,
    object?.x,
    object?.y,
    object?.floor ?? 0,
    object?.emoji,
    object?.gizmoLabel,
  ]);

/** Private per-turn references: selections are proposals, never permission or action proof. */
export function createNativeReferenceContext(message, observation, context) {
  if (
    !context ||
    typeof context.assertCurrent !== 'function' ||
    context.receipt?.status !== 'complete'
  )
    return;
  if (!Number.isSafeInteger(observation.scene?.sceneRevision)) return;
  context.assertCurrent();
  const groups = resolveNativeObjectTargets(message, observation).ambiguousGroups;
  if (!groups?.length || groups.length > 8) return;
  const ids = [...new Set(groups.flatMap(group => group.candidates))];
  if (ids.length > 32) return;
  const objects = ids.map(id => observation.scene?.objects?.find(object => object.id === id));
  if (objects.some(object => !object || (object.floor ?? 0) !== (observation.self?.floor ?? 0)))
    return;
  const scope = JSON.stringify([
    observation.sessionId,
    observation.self?.id,
    observation.self?.floor,
    observation.scene?.sceneRevision,
  ]);
  const keys = objects.map(identity);
  const groupKey = groups =>
    JSON.stringify(
      (groups ?? []).map(group => [group.start, group.end, [...group.candidates].sort()]),
    );
  const membership = groupKey(groups);
  const table = objects.map((object, index) => ({
    ref: `q${index}`,
    x: object.x,
    y: object.y,
    floor: object.floor ?? 0,
    emoji: object.emoji,
    label: (object.gizmoLabel ?? '').slice(0, 160),
  }));
  const input = {
    receipt: context.receipt,
    dialogue: context.dialogue ?? [],
    groups: groups.map(group => ({
      id: group.id,
      phrase: group.phrase.slice(0, 160),
      candidates: group.candidates.map(id => `q${ids.indexOf(id)}`),
    })),
    objects: table,
  };
  if (JSON.stringify(input).length > 12000) return;
  const assertCurrent = (current = observation) => {
    context.assertCurrent();
    if (
      membership !== groupKey(resolveNativeObjectTargets(message, current).ambiguousGroups) ||
      scope !==
        JSON.stringify([
          current.sessionId,
          current.self?.id,
          current.self?.floor,
          current.scene?.sceneRevision,
        ]) ||
      ids.some(
        (id, index) =>
          identity(current.scene?.objects?.find(object => object.id === id)) !== keys[index],
      )
    )
      throw stale();
  };
  return {
    input,
    assertCurrent,
    schema: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['group', 'target'],
        properties: {
          group: { type: 'string', enum: groups.map(group => group.id) },
          target: { type: 'string', enum: table.map(object => object.ref) },
        },
      },
    },
    select(references, current) {
      assertCurrent(current);
      if (!Array.isArray(references) || references.length !== groups.length) throw invalid();
      const selected = groups.map(group => {
        const matches = references.filter(reference => reference?.group === group.id);
        const chosen = matches[0];
        if (
          matches.length !== 1 ||
          !chosen ||
          Object.keys(chosen).length !== 2 ||
          typeof chosen.target !== 'string'
        )
          throw invalid();
        const index = table.findIndex(object => object.ref === chosen.target),
          target = ids[index];
        if (!target || !group.candidates.includes(target)) throw invalid();
        return { start: group.start, end: group.end, target };
      });
      return {
        input: { ...input, selections: references.map(reference => ({ ...reference })) },
        ownerInput: {
          ...input,
          selections: references.map(reference => ({ ...reference })),
          admissionRevision: observation.scene.sceneRevision,
          provenance: 'historical_reference_selection',
        },
        targets: selected.map((selection, index) => ({
          group: groups[index].id,
          target: selection.target,
        })),
        assertCurrent,
        resolve(request, current) {
          assertCurrent(current);
          if (request !== message) throw stale();
          return resolveNativeObjectTargets(request, current, selected);
        },
      };
    },
  };
}
