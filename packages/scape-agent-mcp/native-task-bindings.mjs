import { TaskPlanError, taskStepSchema } from './task-plans.mjs';
import { sceneEmojiName } from './verified-skills.mjs';
import { nativeRequestClauses, literalNativeAction } from './social-decisions.mjs';
import { usable } from './world-goals.mjs';

const escaped = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const named = (text, name) =>
  typeof name === 'string' &&
  name.length > 0 &&
  new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped(name)}(?=$|[^\\p{L}\\p{N}_])`, 'iu').test(text);

const objectNames = object => {
  const canonical = sceneEmojiName(object.emoji);
  return [
    ...new Set(
      [
        object.id,
        object.name,
        object.gizmoLabel,
        object.emoji,
        canonical,
        canonical?.split(' ').at(-1),
      ].filter(name => typeof name === 'string' && name.length),
    ),
  ];
};

// This recognizes a narrow repeated reference, not an executable command.
// Unfamiliar wording stays with the existing identity guard. In particular a
// coordinate in a quotation, condition or description is not another target.
const coordinateReferenceHead = (text, operandOnly = false) => {
  const sentence = text
    .split(/[.;!?]/u)
    .at(-1)
    .trim();
  if (
    /["“”`]|\b(?:if|unless|until|when|whenever|provided|assuming|not|never|don['’]t|cannot|can['’]t|without|except|only|said|says|told|asked|wrote|reads|according|imagine|pretend|explain|describe|quote)\b/iu.test(
      sentence,
    )
  )
    return;
  const clause = text
    .split(/[.;!?]|\b(?:and\s+then|then|and|next|finally|afterwards)\b/iu)
    .at(-1)
    .trim()
    .replace(/^(?:(?:first|please)\s+)+/iu, '');
  // A bare coordinate operand can omit the earlier object name. A noun phrase
  // such as "a sign near ..." instead names another object, including one that
  // is absent from observation; its location must not identify this family.
  if (
    operandOnly &&
    !/^\p{L}[\p{L}\p{N}_-]*(?:\s+(?:[+-]?\d+|it|this|that|them|these|those))?$/iu.test(clause)
  )
    return;
  if (
    /^(?:the|a|an|this|that|there|here|i|we|you|he|she|it|they|no|why|how|what|where|who|whose|which|do|does|did|is|are|was|were|can|could|would|will|say|tell|ask|read|explain|describe|quote|imagine|pretend|avoid|skip|leave|keep|preserve)\b/iu.test(
      clause,
    ) ||
    /\b(?:if|unless|until|when|whenever|provided|assuming|once|not|never|don['’]t|cannot|can['’]t|without|except|only|said|says|told|asked|wrote|means|located|is|are|was|were|should|may|might)\b/iu.test(
      clause,
    )
  )
    return;
  return /^(\p{L}[\p{L}\p{N}_-]*)(?=\s|$)/u.exec(clause)?.[1].toLowerCase();
};

// This proves only explicit identity, never intent. Relative descriptions and
// delegated choices require full-scene planning/review; an unqualified repeated
// name cannot become unique merely because a classifier selected one instance.
export function resolveNativeObjectTargets(message, observation, references = []) {
  if (typeof message !== 'string')
    return { status: 'unresolved', candidates: [], targets: [], reviewRequired: false };
  const objects = (observation.scene?.objects ?? []).filter(
    object => typeof object.id === 'string',
  );
  const aliases = [...new Set(objects.flatMap(objectNames))].sort((a, b) => b.length - a.length);
  const mentions = [];
  for (const alias of aliases) {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped(alias)}(?![\\p{L}\\p{N}_])`, 'giu');
    for (const match of message.matchAll(pattern)) {
      const start = match.index,
        end = start + match[0].length;
      if (mentions.some(mention => start < mention.end && end > mention.start)) continue;
      mentions.push({ alias, start, end });
    }
  }
  // Longest aliases win overlap detection, but referents follow source order.
  mentions.sort((a, b) => a.start - b.start);
  const candidates = new Set(),
    targets = new Set(),
    families = new Map();
  let ambiguous = false,
    unresolved = !mentions.length;
  const coordinateAntecedents = [];
  const ambiguousGroups = [];
  const coordinateReferencesEligible =
    !/[?"“”`]|(?:^|\s)'[^'\n]+'(?:$|[\s.,;!?])|\b(?:if|unless|until|when|whenever|provided|assuming)\b/iu.test(
      message,
    );
  for (const mention of mentions) {
    const matching = objects.filter(object =>
      objectNames(object).some(name => name.toLowerCase() === mention.alias.toLowerCase()),
    );
    const familyKey = matching
      .map(object => object.id)
      .sort()
      .join('\0');
    let family = families.get(familyKey);
    if (!family)
      families.set(
        familyKey,
        (family = {
          candidates: matching.map(object => object.id),
          targets: new Set(),
          unresolved: false,
          qualifiedAntecedents: 0,
        }),
      );
    matching.forEach(object => candidates.add(object.id));
    const suffix = message.slice(mention.end);
    const coordinate =
      /^\s+(?:at\s+)?\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)(?:\s+(?:on\s+)?floor\s+([01]))?/iu.exec(
        suffix,
      );
    const floorFirst =
      /^\s+(?:on\s+)?floor\s+([01])(?:\s+at\s+\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\))?/iu.exec(suffix);
    const x = coordinate?.[1] ?? floorFirst?.[2],
      y = coordinate?.[2] ?? floorFirst?.[3];
    const floor = coordinate?.[3] ?? floorFirst?.[1];
    const narrowed = matching.filter(
      object =>
        (x === undefined || (object.x === Number(x) && object.y === Number(y))) &&
        (floor === undefined || (object.floor ?? observation.self?.floor ?? 0) === Number(floor)),
    );
    if (narrowed.length === 1) {
      targets.add(narrowed[0].id);
      family.targets.add(narrowed[0].id);
      if (matching.length > 1 && (coordinate || floorFirst)) family.qualifiedAntecedents++;
      if (coordinateReferencesEligible && matching.length > 1 && (coordinate || floorFirst)) {
        const head = coordinateReferenceHead(message.slice(0, mention.start));
        if (head) coordinateAntecedents.push({ head, family, end: mention.end });
      }
      continue;
    }
    const before = message
      .slice(0, mention.start)
      .split(/[.;!?]|\b(?:and|then)\b/iu)
      .at(-1);
    const after = suffix.split(/[.;!?]|\b(?:and|then)\b/iu)[0];
    // A leading bare word may be the command verb rather than an object noun.
    // Do not turn that lexical collision into mandatory clarification.
    if (!before.trim() && /^\s+\p{L}/u.test(after)) {
      unresolved = true;
      family.unresolved = true;
      continue;
    }
    if (/\b(?:each|every|all(?:\s+the)?|both(?:\s+the)?)\s*$/iu.test(before)) {
      narrowed.forEach(object => targets.add(object.id));
      narrowed.forEach(object => family.targets.add(object.id));
      continue;
    }
    const qualified =
      /\b(?:east(?:ern|most)?|west(?:ern|most)?|north(?:ern|most)?|south(?:ern|most)?|left(?:most)?|right(?:most)?|upper|lower|nearest|closest|farthest|furthest|first|second|third|last|either|any|whichever|choose|pick|each|every|all|both|near|beside|behind|between|opposite|adjacent|facing|above|below|beyond)\b|\byour choice\b|\byou decide\b/iu.test(
        before + ' ' + after,
      );
    // A demonstrative can refer back to one earlier qualified mention of this
    // exact candidate family. It does not identify an instance: the complete
    // request still goes to scene-aware planning and independent review.
    const anaphoric = /\b(?:that|this|(?:the\s+)?same)\s*$/iu.test(before);
    if (!qualified && anaphoric && family.qualifiedAntecedents === 1) {
      unresolved = true;
      continue;
    }
    if (qualified || !narrowed.length) {
      unresolved = true;
      family.unresolved = true;
      if (qualified) family.qualifiedAntecedents++;
    } else {
      const group = {
        id: `r${ambiguousGroups.length}`,
        start: mention.start,
        end: mention.end,
        phrase: mention.alias,
        candidates: narrowed.map(object => object.id),
      };
      ambiguousGroups.push(group);
      const selected = references.find(
        reference => reference.start === group.start && reference.end === group.end,
      );
      if (selected && group.candidates.includes(selected.target)) {
        targets.add(selected.target);
        family.targets.add(selected.target);
        unresolved = true;
      } else ambiguous = true;
    }
  }
  if (coordinateReferencesEligible) {
    const coordinates = /\bat\s+\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)(?:\s+(?:on\s+)?floor\s+([01]))?/giu;
    for (const match of message.matchAll(coordinates)) {
      const prefix = message.slice(0, match.index);
      const head = coordinateReferenceHead(prefix, true);
      if (!head) continue;
      const clauseStart = [
        ...prefix.matchAll(/[.;!?]|\b(?:and\s+then|then|and|next|finally|afterwards)\b/giu),
      ].at(-1);
      const start = clauseStart ? clauseStart.index + clauseStart[0].length : 0;
      // A named reference already has its own exact identity proof. Do not use
      // another family's command head to override a named or qualified target.
      if (mentions.some(mention => mention.start >= start && mention.start < match.index)) continue;
      const ordered = /\b(?:then|next|finally|afterwards)\b/iu.test(prefix.split(/[.;!?]/u).at(-1));
      const antecedents = coordinateAntecedents.filter(
        entry => entry.end < start && (entry.head === head || ordered),
      );
      const familiesAtCoordinate = [...new Set(antecedents.map(entry => entry.family))]
        .map(family => ({
          family,
          objects: objects.filter(
            object =>
              family.candidates.includes(object.id) &&
              object.x === Number(match[1]) &&
              object.y === Number(match[2]) &&
              (match[3] === undefined ||
                (object.floor ?? observation.self?.floor ?? 0) === Number(match[3])),
          ),
        }))
        .filter(entry => entry.objects.length);
      if (familiesAtCoordinate.length !== 1 || familiesAtCoordinate[0].objects.length !== 1)
        continue;
      const { family, objects: atCoordinate } = familiesAtCoordinate[0];
      // A suffix describing/negating the location does not establish a new
      // imperative reference. Permit only a complete coordinate-ended clause.
      const suffix = message.slice(match.index + match[0].length);
      if (
        !/^(?:\s*[,.;!?]?\s*(?:(?:and\s+then|then|and|next|finally|afterwards)\b|$)|\s*[.;])/iu.test(
          suffix,
        )
      )
        continue;
      family.targets.add(atCoordinate[0].id);
      targets.add(atCoordinate[0].id);
      unresolved = true;
    }
  }
  return {
    status: ambiguous ? 'ambiguous' : unresolved || targets.size !== 1 ? 'unresolved' : 'unique',
    candidates: [...candidates],
    targets: [...targets],
    excludedTargets: [
      ...new Set(
        [...families.values()].flatMap(family =>
          family.unresolved
            ? []
            : family.candidates.filter(
                target => !family.targets.has(target) && !targets.has(target),
              ),
        ),
      ),
    ],
    reviewRequired: (unresolved && candidates.size > 1) || targets.size > 1,
    ...(ambiguousGroups.length ? { ambiguousGroups } : {}),
  };
}

export function assertNativeObjectTargets(
  message,
  observation,
  targets = [],
  { reviewed = false, referenceBinding } = {},
) {
  const resolution = referenceBinding
    ? referenceBinding.resolve(message, observation)
    : resolveNativeObjectTargets(message, observation);
  if (resolution.status === 'ambiguous')
    throw Object.assign(
      new TaskPlanError(
        'Several observed objects match the requested name. Ask which one before moving or operating a control; no action has been queued.',
      ),
      { code: 'clarification_required' },
    );
  if (
    targets.some(target => resolution.excludedTargets?.includes(target)) ||
    (resolution.status === 'unique' &&
      targets.some(
        target =>
          target !== resolution.targets[0] && (!reviewed || resolution.candidates.includes(target)),
      ))
  )
    throw new TaskPlanError(
      'Use the uniquely identified object from the current request, not another observed instance.',
    );
  if (resolution.reviewRequired && !reviewed)
    throw Object.assign(
      new TaskPlanError(
        'Resolve the qualified target against the full current scene and review the complete task before acting.',
      ),
      { code: 'task_planning_required' },
    );
  return resolution;
}

const controlPhrases = label => {
  if (typeof label !== 'string' || !label.trim()) return [];
  // participantInteractions constructs gesture labels as kind + ' · ' + action.name.
  // Accept only that whole machine-action grammar, retaining the original label.
  // The alias still binds the same inspected choice; it grants no new authority.
  const gesture = /^(?:tap|bump) · ([a-z][a-z0-9_-]*)$/.exec(label);
  return gesture && gesture[0] === label ? [label, gesture[1]] : [label.trim()];
};

// Private, per-turn model references. The public queue and gateway always receive
// exact observed IDs and authority-minted choices; no guessed IDs or substring matching.
export function createNativeTaskBindings(observation) {
  const rows = [
    ...(observation.roster ?? observation.players ?? []).map((player, index) => ({
      ref: `p${index}`,
      kind: 'player',
      value: player.id,
      name: player.name,
      x: player.x,
      y: player.y,
      floor: player.floor,
    })),
    ...(observation.scene?.objects ?? []).map((object, index) => ({
      ref: `o${index}`,
      kind: 'object',
      value: object.id,
      name: object.gizmoLabel ?? object.emoji,
      x: object.x,
      y: object.y,
      floor: object.floor ?? observation.self?.floor,
    })),
    ...(observation.appearance?.expressions ?? []).map((name, index) => ({
      ref: `e${index}`,
      kind: 'expression',
      value: name,
      name,
    })),
  ].filter(row => typeof row.value === 'string');
  const controls = new Map();
  const inspectedTargets = new Set();
  let serial = 0;
  const resolve = (value, kind) => {
    const row =
      rows.find(row => row.kind === kind && row.ref === value) ??
      rows.find(row => row.kind === kind && row.value === value);
    if (!row) {
      const other = rows.find(row => row.ref === value || row.value === value);
      const hint =
        kind === 'object' && other?.kind === 'player'
          ? 'Player references require approach or follow, not visit or use. '
          : kind === 'player' && other?.kind === 'object'
            ? 'Object references require visit or use, not approach or follow. '
            : '';
      throw new TaskPlanError(
        `${hint}Use an exact offered ${kind} reference: ${
          rows
            .filter(row => row.kind === kind)
            .map(row => row.ref)
            .join(', ') || 'none'
        }.`,
      );
    }
    return row.value;
  };
  const reference = (value, kind) => {
    const matching = rows.filter(row => row.value === value && (!kind || row.kind === kind));
    return matching.length === 1 ? matching[0].ref : value;
  };
  const present = (value, field, kind) => {
    if (['players', 'roster', 'player'].includes(field)) kind = 'player';
    if (field === 'objects') kind = 'object';
    if (field === 'expressions') kind = 'expression';
    if (field === 'self') kind = 'self';
    // References are structural, never search-and-replace inside player text,
    // names, labels, inspection descriptions or submitted field values.
    if (
      [
        'text',
        'name',
        'label',
        'message',
        'values',
        'fields',
        'description',
        'request',
        'instructions',
      ].includes(field)
    )
      return structuredClone(value);
    if (typeof value === 'string') {
      if (field === 'choice')
        return [...controls].find(([, control]) => control.choice === value)?.[0] ?? value;
      if (['player', 'speaker', 'focus'].includes(field)) return reference(value, 'player');
      if (field === 'expressions') return reference(value, 'expression');
      if (field === 'target') return reference(value, kind ?? 'object');
      if (field === 'id') return reference(value, kind);
      return value;
    }
    if (Array.isArray(value)) return value.map(child => present(child, field, kind));
    if (value && typeof value === 'object') {
      if (
        ['approach', 'follow'].includes(value.action) ||
        ['scape_approach', 'scape_follow'].includes(value.tool)
      )
        kind = 'player';
      if (
        ['visit', 'use'].includes(value.action) ||
        ['scape_inspect_gizmo', 'scape_use_gizmo'].includes(value.tool)
      )
        kind = 'object';
      if (value.action === 'express') kind = 'expression';
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, present(child, key, kind)]),
      );
    }
    return value;
  };
  return {
    refs: kind => rows.filter(row => row.kind === kind).map(row => row.ref),
    reference,
    present,
    get table() {
      return rows.map(({ value, ...row }) => row);
    },
    get choices() {
      return [...controls.keys()];
    },
    object: value => resolve(value, 'object'),
    // A missing control variant means this turn has not inspected its controls;
    // it is not evidence that a named installed gizmo cannot perform the request.
    // Return every exact label match: discovery must never choose between duplicates.
    uninspectedNamedGizmos(message, current = observation) {
      if (typeof message !== 'string') return [];
      return (current.scene?.objects ?? [])
        .filter(
          object =>
            typeof object.gizmoLabel === 'string' &&
            named(message, object.gizmoLabel) &&
            !inspectedTargets.has(object.id) &&
            rows.some(row => row.kind === 'object' && row.value === object.id),
        )
        .map(object => reference(object.id, 'object'));
    },
    requirements(message, agentName, speaker, { collectInspections = false } = {}) {
      const clauses = nativeRequestClauses(message, agentName);
      const required = [];
      const inspectionTargets = new Set();
      let complete = clauses.length > 0;
      for (const clause of clauses) {
        const action = literalNativeAction(clause);
        if (action && (action === 'stop' || speaker)) {
          required.push(action === 'stop' ? { action } : { action, target: speaker });
          continue;
        }
        const names = objectNames;
        const resolution = resolveNativeObjectTargets(clause, observation);
        const targets =
          resolution.status === 'unique'
            ? (observation.scene?.objects ?? []).filter(
                object => object.gizmoLabel && object.id === resolution.targets[0],
              )
            : [];
        if (targets.length !== 1) {
          complete = false;
          continue;
        }
        const target = targets[0].id;
        if (!inspectedTargets.has(target)) {
          if (collectInspections) {
            inspectionTargets.add(target);
            complete = false;
            continue;
          }
          throw new TaskPlanError(
            `Inspect ${reference(target, 'object')} before planning its requested operation. The named gizmo's actual controls have not been observed; no task has been queued.`,
          );
        }
        const matching = [...controls.values()].filter(
          control =>
            control.target === target &&
            controlPhrases(control.label).some(phrase =>
              names(targets[0]).some(name =>
                new RegExp(
                  `^${escaped(phrase)}\\s+(?:(?:the|a|an|this|that)\\s+)?${escaped(name)}$`,
                  'iu',
                ).test(clause),
              ),
            ),
        );
        if (matching.length !== 1) {
          complete = false;
          continue;
        }
        required.push({ action: 'use', target, choice: matching[0].choice, control: true });
      }
      return {
        required: complete ? required : [],
        complete,
        ...(collectInspections ? { inspectionTargets: [...inspectionTargets] } : {}),
      };
    },
    inspected(target, view) {
      inspectedTargets.add(target);
      for (const [ref, control] of controls) if (control.target === target) controls.delete(ref);
      for (const choice of view?.choices ?? []) {
        if (typeof choice.choice !== 'string') continue;
        controls.set(`c${serial++}`, {
          target,
          choice: choice.choice,
          label: choice.label,
          fields: choice.fields ?? [],
          confirm: choice.confirm,
        });
      }
      return present(view);
    },
    plan(args, current = observation) {
      if (!Array.isArray(args?.steps)) throw new TaskPlanError('Submit steps as an ordered array.');
      return {
        ...args,
        steps: args.steps.map((step, index) => {
          if (!step || typeof step !== 'object' || Array.isArray(step))
            throw new TaskPlanError('Each step must be an action object.');
          if (typeof step.action !== 'string')
            throw new TaskPlanError(
              `Step ${index + 1} requires an action field and the fields for that action. Targeted actions require target; do not substitute step, type or objectId.`,
            );
          if (
            !taskStepSchema.properties.action.enum.includes(step.action) &&
            !['enter_surface', 'operate_control'].includes(step.action)
          )
            throw new TaskPlanError(
              `Step ${index + 1} has an unknown action. Choose an offered action such as visit, enter_surface or operate_control; use the action field.`,
            );
          const targeted = [
            'approach',
            'follow',
            'visit',
            'use',
            'enter_surface',
            'operate_control',
            'express',
          ];
          if (targeted.includes(step.action) && typeof step.target !== 'string')
            throw new TaskPlanError(
              `Step ${index + 1} (${step.action}) requires target with an exact offered reference. Do not use objectId, object, player or step instead of target.`,
            );
          const fields = {
            approach: ['action', 'target', 'repeat'],
            follow: ['action', 'target'],
            visit: ['action', 'target', 'repeat'],
            enter_surface: ['action', 'target', 'repeat'],
            operate_control: ['action', 'target', 'choice', 'values', 'confirmed'],
            use:
              step.choice === undefined
                ? ['action', 'target', 'repeat']
                : ['action', 'target', 'choice', 'values', 'confirmed'],
            express: ['action', 'target', 'repeat'],
            stop: ['action'],
            wait: ['action', 'milliseconds', 'repeat'],
          }[step.action];
          const extra = fields && Object.keys(step).filter(key => !fields.includes(key));
          if (extra?.length)
            throw new TaskPlanError(
              `Step ${index + 1} (${step.action}) has unexpected fields: ${extra.join(', ')}. Allowed fields: ${fields.join(', ')}.`,
            );
          const mapped = { ...step };
          if (['enter_surface', 'operate_control'].includes(step.action)) {
            mapped.action = 'use';
            mapped.target = resolve(step.target, 'object');
            if (step.action === 'enter_surface') {
              const target = current.scene?.objects?.find(object => object.id === mapped.target);
              if (
                !usable(target, current.scene) ||
                Object.keys(step).some(key => !['action', 'target', 'repeat'].includes(key))
              )
                throw new TaskPlanError(
                  'enter_surface requires a currently usable movement tile and no control fields. Choose its exact offered surface reference.',
                );
            } else if (typeof step.choice !== 'string') {
              throw new TaskPlanError(
                'operate_control requires the current control choice from inspecting this exact object.',
              );
            }
          }
          if (['approach', 'follow'].includes(step.action))
            mapped.target = resolve(step.target, 'player');
          if (['visit', 'use'].includes(step.action))
            mapped.target = resolve(step.target, 'object');
          if (step.action === 'express') mapped.target = resolve(step.target, 'expression');
          if (step.choice !== undefined) {
            const control =
              controls.get(step.choice) ??
              [...controls.values()].find(
                control => control.choice === step.choice && control.target === mapped.target,
              );
            if (!control || control.target !== mapped.target)
              throw new TaskPlanError(
                'Inspect this exact object and use its current offered control reference. A control from another object or an earlier inspection is not valid.',
              );
            const values = step.values ?? {};
            if (
              !values ||
              typeof values !== 'object' ||
              Array.isArray(values) ||
              Object.keys(values).length !== control.fields.length ||
              control.fields.some(field => !Object.hasOwn(values, field.id))
            )
              throw new TaskPlanError(
                `Supply exactly the inspected control fields: ${control.fields.map(field => field.id).join(', ') || 'none'}. Do not invent missing inputs.`,
              );
            if (control.confirm && step.confirmed !== true)
              throw new TaskPlanError(
                'This offered control requires its explicit confirmation before it can be queued.',
              );
            mapped.choice = control.choice;
          }
          return mapped;
        }),
      };
    },
  };
}

// Route facts describe required effects, while a model review judges broader
// meaning. A private verdict can never waive a missing concrete action.
export function assertNativeTaskRequirements(steps, requirements = [], { complete = false } = {}) {
  const matched = new Set();
  let after = -1;
  for (const requirement of requirements) {
    const index = steps.findIndex(
      (step, index) =>
        index > after &&
        step.action === requirement.action &&
        (requirement.target === undefined || step.target === requirement.target) &&
        (!requirement.control || (step.action === 'use' && typeof step.choice === 'string')) &&
        (requirement.choice === undefined || step.choice === requirement.choice),
    );
    if (index < 0)
      throw Object.assign(
        new TaskPlanError(
          `The complete request requires ${requirement.action}${requirement.target ? ` for the indicated ${['approach', 'follow'].includes(requirement.action) ? 'player' : 'object'}` : ''}${requirement.control ? ' using an inspected control choice' : ''} in the requested order. A visit is not a use. Preserve every required effect; no task has been queued.`,
        ),
        { code: 'task_plan_mismatch' },
      );
    after = index;
    matched.add(index);
  }
  if (complete) {
    const positions = [...matched];
    const visits = new Set();
    const extra = steps.some((step, index) => {
      if (matched.has(index)) return false;
      const use = requirements.findIndex(
        (required, offset) =>
          required.action === 'use' &&
          required.target === step.target &&
          index < positions[offset] &&
          index > (positions[offset - 1] ?? -1),
      );
      if (step.action !== 'visit' || use < 0 || visits.has(use)) return true;
      visits.add(use);
      return false;
    });
    if (extra)
      throw Object.assign(
        new TaskPlanError(
          'The fully resolved request does not authorize additional actions. Preserve only the requested effects and one necessary object visit immediately before its use; no task has been queued.',
        ),
        { code: 'task_plan_mismatch' },
      );
  }
}
