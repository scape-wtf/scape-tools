import test from 'node:test';
import assert from 'node:assert/strict';
import { asksAboutCurrentActivity, asksForIdeas, perceiveSocialTurn } from './social-decisions.mjs';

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
