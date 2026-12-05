const opaque = new Set([
  'instruction',
  'instructions',
  'originalOwnerInstruction',
  'afterBuild',
  'participantAfterBuild',
  'text',
  'message',
  'name',
  'label',
  'description',
  'detail',
  'feedback',
  'request',
  'query',
  'configuration',
  'configurationFields',
  'configurationInspection',
  'values',
  'settings',
  'payload',
  'state',
  'objectConfig',
  'fields',
  'controls',
  'legend',
  'palette',
  'rows',
  'revisedBriefs',
]);
const references = new Set(['target', 'source', 'sourceId', 'targets', 'ids']);
const operationIds = new Set(['combine', 'separate', 'control', 'configure']);
const invalid = message => Object.assign(new Error(message), { code: 'invalid_edit' });
const sceneItem = value =>
  value &&
  Number.isSafeInteger(value.x) &&
  Number.isSafeInteger(value.y) &&
  typeof value.emoji === 'string' &&
  typeof value.id === 'string';

// Private model aliases for one inspected view. Server references and revision
// checks remain unchanged; labels and arbitrary authored values are never IDs.
export function createWorldWorkBindings(view) {
  const rows = new Map();
  for (const item of [...(view.items ?? []), ...(view.matches ?? [])]) {
    if (!sceneItem(item)) continue;
    const exact = [item.x, item.y, item.emoji].join(',');
    if (item.id !== exact) throw invalid('The inspected scene item has an inconsistent reference.');
    let row = rows.get(exact);
    if (!row)
      rows.set(
        exact,
        (row = {
          ref: `s${rows.size}`,
          value: exact,
          identities: new Set([exact]),
          emoji: item.emoji,
          x: item.x,
          y: item.y,
          ...(typeof view.palette?.find(definition => definition.emoji === item.emoji)?.label ===
          'string'
            ? { label: view.palette.find(definition => definition.emoji === item.emoji).label }
            : {}),
        }),
      );
    if (typeof item.objectId === 'string') row.identities.add(item.objectId);
  }
  const aliases = new Map([...rows.values()].map(row => [row.ref, row.value]));
  const identities = new Map();
  for (const row of rows.values())
    for (const identity of row.identities) {
      const matches = identities.get(identity) ?? new Set();
      matches.add(row.ref);
      identities.set(identity, matches);
    }
  const reference = (value, decode) => {
    if (typeof value !== 'string') return value;
    if (decode && aliases.has(value)) return aliases.get(value);
    const matches = identities.get(value);
    if (matches?.size === 1) {
      const ref = [...matches][0];
      return decode ? aliases.get(ref) : ref;
    }
    if (decode && (matches?.size > 1 || /^s\d+$/.test(value)))
      throw invalid('Use an exact scene reference offered in the current inspected view.');
    // New items may be placed and then wired/combined in the same atomic group.
    // Their coordinate references have no current alias; authority validates them.
    return value;
  };
  const walk = (value, decode, field, parent) => {
    if (opaque.has(field)) return structuredClone(value);
    if (field === 'operations' && typeof value === 'string') {
      let operations;
      try {
        operations = JSON.parse(value);
      } catch {
        throw invalid('Encode operations as a valid JSON array.');
      }
      if (!Array.isArray(operations)) throw invalid('Encode operations as a JSON array.');
      return JSON.stringify(walk(operations, decode, field, parent));
    }
    if (typeof value === 'string') {
      if (
        references.has(field) ||
        (field === 'id' && (sceneItem(parent) || operationIds.has(parent?.op))) ||
        (field === 'objectId' && sceneItem(parent))
      )
        return reference(value, decode);
      return value;
    }
    if (Array.isArray(value)) return value.map(child => walk(child, decode, field, parent));
    if (
      !decode &&
      field === 'connections' &&
      value &&
      typeof value.target === 'string' &&
      identities.get(value.target)?.size !== 1
    ) {
      // A persisted wire can leave the inspected area. Its UUID is not an
      // editable reference and cannot safely acquire an alias until inspected.
      const { target: _target, ...connection } = value;
      return { ...walk(connection, decode, field, parent), target: null, targetUnavailable: true };
    }
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, walk(child, decode, key, value)]),
      );
    return value;
  };
  return {
    get refs() {
      return [...aliases.keys()];
    },
    get table() {
      return [...rows.values()].map(({ value: _value, identities: _identities, ...row }) => ({
        ...row,
      }));
    },
    present: value => walk(value, false),
    decode: args => walk(args, true),
  };
}
