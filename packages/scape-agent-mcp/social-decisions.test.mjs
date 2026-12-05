import test from 'node:test';
import assert from 'node:assert/strict';
import {
  asksAboutCurrentActivity,
  asksForIdeas,
  perceiveSocialTurn,
  mixedEditSubjects,
  requestsConnection,
  requestInterpretation,
  requestInterpretationInstructions,
  sceneryIntent,
} from './social-decisions.mjs';

test('BUG-613: preservation-list nouns do not become requested edits', () => {
  for (const ending of [
    'unchanged',
    'untouched',
    'intact',
    'as-is',
    'exactly as it is',
    'unchanged and intact',
    'in its original condition',
    'exactly where it was',
    'connected to the lamp',
    'unchanged from its current state',
    'in place with the same endpoints',
    'the same distance from the lamp',
    'a safe distance from the entrance',
    'its original distance from the lamp',
  ]) {
    assert.equal(
      mixedEditSubjects(`Place a blue tile. Keep every setting and wire ${ending}.`),
      undefined,
    );
    assert.equal(
      mixedEditSubjects(`Place a blue tile; leave its setting and wire ${ending}. All-or-nothing.`),
      undefined,
    );
  }
  assert.deepEqual(
    mixedEditSubjects('Place a tile. Keep its setting fixed and then wire it to the receiver.'),
    {
      create: ['Place a tile'],
      existing: ['wire it to the receiver'],
    },
  );
  assert.deepEqual(mixedEditSubjects('Place a tile and disconnect the receiver. All-or-nothing.'), {
    create: ['Place a tile'],
    existing: ['disconnect the receiver'],
  });
});

test('BUG-613: a preservation clause does not erase a separate positive connection request', () => {
  for (const verb of ['wire', 'connect', 'link']) {
    for (const text of [
      `Place a switch and ${verb} it to the receiver.`,
      `Place a switch. Keep the receiver fixed and then ${verb} switch to receiver.`,
      `Place a switch. Keep X fixed; ${verb} A to B.`,
      `Place a switch. Keep every setting and wire unchanged. Then ${verb} the new switch to the receiver.`,
      `Place a switch; please ${verb} it to the receiver.`,
      `Place a switch and ${verb} Unchanged to the receiver.`,
      `Place a switch and ${verb} it to the receiver, then explain what changed.`,
      `The visitor said to leave. Place a switch and ${verb} it to the receiver.`,
    ])
      assert.equal(requestsConnection(text), true, text);
  }
  for (const text of [
    'Place a switch. Keep every setting and wire unchanged.',
    'Place a switch. Preserve every setting and link intact.',
    'Place a switch. Keep every setting and wire unchanged and intact.',
    'Place a switch. Leave its setting and link in their original condition.',
    'Place a switch. Keep every setting and wire connected to the lamp.',
    'Place a switch. Keep every setting and wire unchanged from its current state.',
    'Place a switch. Keep every setting and wire in place with the same endpoints.',
    'Place a switch. Keep every setting and wire the same distance from the lamp.',
    'Place a switch. Keep every setting and wire a safe distance from the entrance.',
    'Place a switch. Keep every setting and wire its original distance from the lamp.',
    // Bare conjunctions after preservation, even when plausibly imperative,
    // stay with the reviewer rather than becoming deterministic requirements.
    'Place a switch. Keep X fixed and wire A to B.',
    'Place a switch. Keep the receiver fixed and link the switch to it.',
    'Place a switch and disconnect the receiver.',
    'If the receiver is available, place a switch and wire it to the receiver.',
    'Place a switch without wiring it. Never connect it.',
    'Place a sign saying “wire the switch to the receiver”.',
    'Place a switch and connect "Beacon" to "Receiver".',
    'The visitor said place a switch and wire it to the receiver.',
    'Explain how to place a switch and wire it to the receiver.',
    undefined,
  ])
    assert.equal(requestsConnection(text), false, text);
});

test('BUG-559: only standalone invitations to suggest ideas take the speech-only path', () => {
  for (const text of ['Give me some ideas', 'Any ideas?', 'Please give us a few ideas!'])
    assert.equal(asksForIdeas(text), true, text);
  for (const text of [
    'Give me some ideas and build the first one.',
    'Give me some ideas for this piano.',
    'If you have any ideas, place a flower.',
    'Put up a sign saying “Any ideas?”',
    undefined,
  ])
    assert.equal(asksForIdeas(text), false, text);
});

test('an explicit request for ideas stays conversational even if the decision model votes to edit', async () => {
  const player = {
    id: 'owner',
    text: 'What would a garden look like here? Just brainstorming.',
    editRequest: 'private-owner-request',
  };
  const result = await perceiveSocialTurn({
    config: { name: 'Vert' },
    turn: { events: [{ type: 'speech', player }] },
    observation: { self: { x: 0, y: 0, floor: 0 }, players: [player] },
    client: {
      async evaluate({ state, questions }) {
        assert.ok(questions.p0_scenery);
        assert.equal(state.speakers[0].worldEditing, true);
        assert.equal(state.speakers[0].editRequest, undefined);
        return {
          activity: { choice: 'stay' },
          mood: { choice: 'neutral' },
          p0_action: { choice: 'edit' },
          p0_scenery: { choice: 'edit' },
        };
      },
    },
  });
  assert.equal(result.people[0].action, 'reply');
  assert.equal(result.people[0].sceneryIntent, 'other');
  assert.equal(result.people[0].classifiedAction, 'edit');
  assert.equal(result.people[0].classifiedSceneryIntent, 'edit');
  assert.equal(result.people[0].classifiedScope, undefined);
});

test('owner conditionals keep the editing choice available for scene evaluation in either room', async () => {
  const requests = [
    [
      'If a cactus is here, place one red tile north of it. Otherwise tell me which plant you see.',
      'reply',
    ],
    ['Place a red tile north of the sunflower only if it is already here.', 'edit'],
    ['Unless the flower is here, build a lamp.', 'clarify'],
    ['If the sunflower is here, place a red tile. Otherwise, don’t build anything.', 'reply'],
  ];
  for (const [text, action] of requests) {
    for (const plant of ['🌻', '🌵']) {
      const player = { id: 'owner', text, editRequest: 'owner-request' };
      const {
        people: [reading],
      } = await perceiveSocialTurn({
        config: { name: 'Scout' },
        turn: { events: [{ type: 'speech', player }] },
        observation: {
          self: { x: 0, y: 0, floor: 0 },
          players: [player],
          scene: { objects: [{ id: 'plant', emoji: plant, x: 1, y: 1 }] },
        },
        client: {
          evaluate: async () => ({
            activity: { choice: 'stay' },
            mood: { choice: 'neutral' },
            p0_action: { choice: action },
            p0_scenery: { choice: 'other', probabilities: { other: 0.95 } },
          }),
        },
      });
      assert.equal(reading.action, 'conditional', text);
      assert.equal(reading.sceneryIntent, undefined, text);
    }
  }
});

test('discussion and quotations keep their ordinary routing when they mention conditional builds', async () => {
  const { hasSceneryCondition } = await import('./social-decisions.mjs');
  for (const text of [
    'What if I put a cactus here? Would the lamp light up?',
    'If a cactus were here, what would you build?',
    'If we had a cactus, place a lamp; otherwise use a sign. Just brainstorming.',
    'Read the sign saying “If a cactus is here, build a lamp.”',
    'Could you tell me if you can build a lamp?',
  ])
    assert.equal(hasSceneryCondition(text), false, text);
  for (const text of [
    'If a fern is here, could you please place a square next to it?',
    'Connect these only when both lamps are present.',
    'Add a pad as long as the tile is empty.',
    'Provided that there is a fern here, make a light beside it.',
    'Place a sign in case the stairs are missing.',
  ])
    assert.equal(hasSceneryCondition(text), true, text);
});

test('BUG-177: decision object references preserve piano notes so a clarified request can identify its target', async () => {
  const player = { id: 'visitor', text: 'play the B4 key please' };
  const result = await perceiveSocialTurn({
    config: { name: 'Bot', instructions: '' },
    turn: { events: [{ type: 'speech', player }] },
    observation: {
      self: { x: 1, y: 1, floor: 0 },
      players: [player],
      scene: {
        objects: [
          { id: 'e3', x: 1, y: 2, emoji: '🎹', pianoNote: 'E3' },
          { id: 'b4', x: 2, y: 1, emoji: '🎹', pianoNote: 'B4' },
        ],
      },
    },
    client: {
      async evaluate({ state, questions }) {
        const object = state.objects.find(object => object.pianoNote === 'B4');
        assert.ok(object, 'the decision model must receive the note label');
        assert.match(questions.p0_object.criteria[object.ref], /B4/);
        return {
          activity: { choice: 'stay' },
          mood: { choice: 'neutral' },
          p0_action: { choice: 'interact' },
          p0_tone: { choice: 'neutral' },
          p0_object: { choice: object.ref },
        };
      },
    },
  });
  assert.equal(result.people[0].action, 'interact');
  assert.equal(result.people[0].object.id, 'b4');
});

test('BUG-179: social perception receives capability limits before selecting physical actions', async () => {
  const player = { id: 'visitor', text: 'Break that piano.' };
  const result = await perceiveSocialTurn({
    config: { name: 'Bot', instructions: '' },
    turn: { events: [{ type: 'speech', player }] },
    observation: {
      self: { x: 1, y: 1, floor: 0 },
      players: [player],
      scene: { objects: [{ id: 'piano', emoji: '🎹', x: 2, y: 1 }] },
    },
    client: {
      async evaluate({ state }) {
        assert.equal(state.capabilities?.worldEditing, false);
        return {
          activity: { choice: 'stay' },
          mood: { choice: 'neutral' },
          p0_action: { choice: 'reply' },
          p0_tone: { choice: 'neutral' },
          p0_object: { choice: 'none' },
        };
      },
    },
  });
  assert.equal(result.people[0].action, 'reply');
  assert.equal(result.people[0].object, undefined);
});

test('scenery intent and observed effective editing permission are reported independently', async () => {
  for (const canPlace of [false, true]) {
    const player = { id: 'visitor', text: 'Place a tree please' };
    const result = await perceiveSocialTurn({
      config: { name: 'Bot', instructions: '' },
      turn: { events: [{ type: 'speech', player }] },
      observation: {
        self: { x: 1, y: 1, floor: 0 },
        players: [player],
        scene: { objects: [], editCapabilities: { enabled: true, canPlace } },
      },
      client: {
        async evaluate({ state, questions }) {
          assert.equal(state.capabilities.worldEditing, canPlace);
          assert.equal(
            questions.p0_scenery,
            undefined,
            'the private owner question requires a current owner bubble',
          );
          return {
            activity: { choice: 'stay' },
            mood: { choice: 'neutral' },
            p0_action: { choice: 'edit' },
            p0_tone: { choice: 'neutral' },
          };
        },
      },
    });
    assert.equal(result.people[0].action, 'edit');
  }
});

test('plain musical designs distinguish the requested material from scenery text and discussion', async () => {
  const { requestsPianoScore } = await import('./social-decisions.mjs');
  for (const text of [
    'Place the piano keys as a Mozart tune',
    'Create a tune with some piano keys',
    'Place some piano keys and create a tune',
  ])
    assert.equal(requestsPianoScore(text), true, text);
  for (const text of [
    'Create a sign with a tune about piano keys',
    'If I had piano keys, could you create a tune?',
    'Create a tune with the existing piano keys only',
    'Place some piano keys but don’t play the tune',
    'Mozart!',
    'Jamie, place some piano keys and create a tune',
    'Place a sign that reads “create a tune with piano keys”.',
  ])
    assert.equal(requestsPianoScore(text), false, text);
});

test('literal piano instructions keep repeats and delegate unresolved language', async () => {
  const { literalPianoNotes } = await import('./social-decisions.mjs');
  assert.deepEqual(
    literalPianoNotes('Now play C4 twice, then E4, then G4 on the keyboard you built.'),
    ['C4', 'C4', 'E4', 'G4'],
  );
  assert.deepEqual(literalPianoNotes('Please play F#5 and C4.'), ['F#5', 'C4']);
  for (const text of [
    'Don’t play C4.',
    'Play C4 if I nod.',
    'Play C4 with a two-second rest.',
    'Play C4?',
    'Jamie, play C4.',
    'Play C9.',
  ])
    assert.equal(literalPianoNotes(text), undefined);
});

test('BUG-560: standalone activity questions exclude quoted, historical, object-specific and compound requests', () => {
  for (const text of ['What you doing', 'What are you up to right now?', 'What’re you doing?'])
    assert.equal(asksAboutCurrentActivity(text), true, text);
  for (const text of [
    'What were you doing?',
    'What are you doing with the piano?',
    'What you doing? Build me a hut.',
    'She said “What you doing?”',
    'What is she doing?',
    undefined,
  ])
    assert.equal(asksAboutCurrentActivity(text), false, text);
});

test('BUG-580: explicit conversation scope defeats a conflicting owner scenery classification', async () => {
  const player = {
    id: 'owner',
    text: 'Chucky, describe how a flower garden would look over here.',
    editRequest: 'current-owner-request',
  };
  const result = await perceiveSocialTurn({
    config: { name: 'Chucky', instructions: '' },
    turn: { events: [{ type: 'speech', player }] },
    observation: {
      self: { x: 1, y: 1, floor: 0 },
      players: [player],
      scene: { objects: [], editCapabilities: { enabled: true, canPlace: true } },
    },
    client: {
      semanticScope: true,
      async evaluate() {
        return {
          activity: { choice: 'stay' },
          mood: { choice: 'neutral' },
          p0_action: { choice: 'edit' },
          p0_scope: { choice: 'conversation' },
          p0_scenery: { choice: 'edit' },
          p0_tone: { choice: 'neutral' },
        };
      },
    },
  });
  assert.equal(result.people[0].action, 'reply');
  assert.equal(result.people[0].sceneryIntent, 'other');
});

test('confident ordered native requests reach planning despite split single-action probabilities', async () => {
  for (const [text, action, probabilities] of [
    [
      'Scout, come here, then roll the die.',
      'approach',
      { approach: 0.56, gizmo: 0.42, clarify: 0.02 },
    ],
    ['Scout, stop, then follow me.', 'follow', { follow: 0.52, wait: 0.42, clarify: 0.06 }],
  ]) {
    const player = { id: 'visitor', text };
    const result = await perceiveSocialTurn({
      config: { name: 'Scout' },
      turn: { events: [{ type: 'speech', player }] },
      observation: { self: { x: 0, y: 0, floor: 0 }, players: [player] },
      client: {
        semanticScope: true,
        evaluate: async () => ({
          activity: { choice: 'stay' },
          mood: { choice: 'neutral' },
          p0_action: { choice: action, probabilities },
          p0_scope: { choice: 'sequence', probabilities: { sequence: 0.99 } },
        }),
      },
    });
    assert.equal(result.people[0].scope, 'sequence');
    assert.equal(result.people[0].action, action, text);
    assert.equal(
      result.people[0].uncertain,
      false,
      'plan the whole request, not one winning action',
    );
  }
});

test('sequence routing retains explicit clarification and single-action confidence guards', async () => {
  for (const [action, scope, scopeProbability, target, expected] of [
    ['approach', 'single', 1, undefined, 'clarify'],
    ['approach', 'sequence', 0.5, undefined, 'clarify'],
    ['gizmo', 'sequence', 1, { choice: 'o0', probabilities: { o0: 0.5 } }, 'gizmo'],
    ['gizmo', 'single', 1, { choice: 'o0', probabilities: { o0: 0.5 } }, 'clarify'],
    ['clarify', 'sequence', 1, undefined, 'clarify'],
    ['ignore', 'sequence', 1, undefined, 'ignore'],
    ['edit', 'sequence', 1, undefined, 'clarify'],
    ['quiet', 'sequence', 1, undefined, 'clarify'],
  ]) {
    const player = { id: 'visitor', text: 'Scout, perform these steps.' };
    const result = await perceiveSocialTurn({
      config: { name: 'Scout' },
      turn: { events: [{ type: 'speech', player }] },
      observation: {
        self: { x: 0, y: 0, floor: 0 },
        players: [player],
        scene: { objects: [{ id: 'die', emoji: '🎲', x: 1, y: 1 }] },
      },
      client: {
        semanticScope: true,
        evaluate: async () => ({
          activity: { choice: 'stay' },
          mood: { choice: 'neutral' },
          p0_action: { choice: action, probabilities: { [action]: 0.52 } },
          p0_scope: { choice: scope, probabilities: { [scope]: scopeProbability } },
          p0_object: target ?? { choice: 'none' },
        }),
      },
    });
    assert.equal(result.people[0].action, expected, JSON.stringify({ action, scope, target }));
  }
});

test('BUG-639: request interpretation preserves original speech while identifying clear own-name addresses', async () => {
  for (const [text, name, payload] of [
    ['Build some shit chucky', 'Chucky', 'Build some shit'],
    ['Make something nice Chucky!', 'Chucky', 'Make something nice'],
    ['Please create some art, Chucky.', 'Chucky', 'Please create some art'],
    ['Chucky, build a statue of Chucky.', 'Chucky', 'build a statue of Chucky.'],
    ['Hey Chucky: choose a design.', 'Chucky', 'choose a design.'],
    ['@Chucky make a garden', 'Chucky', 'make a garden'],
    ['Do not build anything, Chucky!', 'Chucky', 'Do not build anything'],
    ['Étoile+, make something.', 'Étoile+', 'make something.'],
    ['Make some stuff, 小光.', '小光', 'Make some stuff'],
  ]) {
    const player = { id: 'speaker', text, settled: true };
    await perceiveSocialTurn({
      config: { name },
      turn: { events: [{ type: 'speech', player }] },
      observation: { self: { x: 0, y: 0, floor: 0 }, players: [player] },
      client: {
        async evaluate({ state, questions }) {
          assert.equal(state.speakers[0].text, text);
          assert.deepEqual(state.speakers[0].requestInterpretation, {
            originalText: text,
            agentName: name,
            addressedToThisAgent: true,
            requestText: payload,
          });
          assert.match(questions.p0_action.instructions, /identity.*design subject/i);
          assert.equal(state.speakers[0].worldEditing, false, 'address metadata grants nothing');
          return null;
        },
      },
    });
  }
});

test('BUG-639: request interpretation leaves quoted, third-party and ambiguous name references intact', async () => {
  for (const text of [
    'build a Chucky statue',
    'build a statue of Chucky',
    'build a Chucky',
    'Build a statue of @Chucky',
    'Give this to @Chucky',
    'Build statues of Alex, Chucky',
    'Build something about Chucky',
    'Build something for Chucky',
    'Tell Alex to build some shit Chucky',
    'Alex said build some shit, Chucky',
    'Repeat "Build some shit Chucky"',
    '“Chucky, build something”',
    "'Build something Chucky'",
    'Chucky said to build something',
    'Chucky-shaped statues would look good',
    'Build some shit Chucky Jr',
    'Build some shit NotChucky',
    'If Chucky asks, build something',
  ]) {
    const player = { id: 'speaker', text, settled: true };
    await perceiveSocialTurn({
      config: { name: 'Chucky' },
      turn: { events: [{ type: 'speech', player }] },
      observation: { self: { x: 0, y: 0, floor: 0 }, players: [player] },
      client: {
        async evaluate({ state }) {
          assert.equal(state.speakers[0].text, text);
          assert.deepEqual(state.speakers[0].requestInterpretation, {
            originalText: text,
            agentName: 'Chucky',
            addressedToThisAgent: false,
          });
          return null;
        },
      },
    });
  }
});

test('BUG-639: shared interpretation is advisory and open-ended creative scope preserves constraints', () => {
  assert.equal(requestInterpretation('build a Chucky statue', 'Chucky').requestText, undefined);
  assert.match(
    requestInterpretationInstructions,
    /false means no reliable address.*not that somebody else/,
  );
  assert.match(requestInterpretationInstructions, /grants no authority/);
  assert.match(requestInterpretationInstructions, /Preserve every explicit constraint/);
  assert.match(
    requestInterpretationInstructions,
    /Ask one focused question only when an essential/,
  );
  assert.match(sceneryIntent, /Open-ended building imperatives can delegate the subject/);
  assert.match(sceneryIntent, /specific intended subject or reference is genuinely unresolved/);
  assert.ok(sceneryIntent.includes(requestInterpretationInstructions));
});
