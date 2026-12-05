import assert from 'node:assert/strict';
import test from 'node:test';
import { participantAfterBuild } from './social-decisions.mjs';

for (const [prefix, action] of [
  ['Configure the vessel. Then ', 'dispatch one sample without warming the chamber again.'],
  [
    'Move the vessel. Do not disturb the nearby tiles. Then ',
    'dispatch one sample without changing its stored profile.',
  ],
  [
    'Configure the vessel without moving it. Then ',
    'activate it once, but do not operate the other control.',
  ],
  [
    'Set the heading to "Do not enter". Then ',
    'activate the "North" control without changing the heading.',
  ],
  [
    "Set the heading to 'If ready'. Then ",
    "dispatch a sample at 'North' without warming it again.",
  ],
  [
    "Configure the vessel. Don't move the surrounding tiles. Then ",
    "dispatch a sample, but don't warm it again.",
  ],
])
  test(
    'BUG-625: source-bound continuation retains restrictions and quoted argument data: ' + action,
    () => {
      const instruction = prefix + action;
      assert.equal(participantAfterBuild(instruction, action)?.action, action);
      assert.ok(
        !participantAfterBuild(instruction, action.split(/ without |, but /u)[0])?.action,
        'a shortened action must not lose its restriction',
      );
    },
  );

for (const [instruction, proposed] of [
  ['Configure the vessel. Then do not dispatch a sample.', 'dispatch a sample.'],
  ['Configure the vessel. Then do not dispatch a sample.', 'do not dispatch a sample.'],
  [
    'Configure the vessel without touching the trigger and dispatch a sample.',
    'dispatch a sample.',
  ],
  [
    'Configure the vessel, but never activate the trigger and dispatch a sample.',
    'dispatch a sample.',
  ],
  ['Configure the vessel, then if I ask, dispatch a sample.', 'dispatch a sample.'],
  [
    'Configure the vessel, then unless I stop you, dispatch a sample.',
    'unless I stop you, dispatch a sample.',
  ],
  ['Configure the vessel. Then "dispatch a sample".', 'dispatch a sample'],
  ["Configure the vessel. I said 'dispatch a sample' yesterday.", 'dispatch a sample'],
  [
    'Configure the vessel. Then activate the red control without using the blue control.',
    'using the blue control.',
  ],
  [
    'Configure the vessel. Then activate the red control without using the blue control.',
    'activate the red control',
  ],
  [
    'Configure the vessel. Then "dispatch a sample without warming it".',
    '"dispatch a sample without warming it".',
  ],
  ['Configure the vessel. Then dispatch a sample with "North.', 'dispatch a sample with "North.'],
  [
    'Configure the vessel. Then never dispatch a sample without warming it.',
    'never dispatch a sample without warming it.',
  ],
  ['Configure the vessel instead of moving it and dispatch a sample.', 'dispatch a sample.'],
])
  test(
    'BUG-625: a source suffix cannot strip prohibited/conditional/quoted framing: ' + proposed,
    () => {
      assert.equal(participantAfterBuild(instruction, proposed), undefined);
    },
  );

test('BUG-625: automatic extraction preserves its existing action vocabulary and full restriction', () => {
  const action = 'activate the device without touching the other one.';
  assert.equal(participantAfterBuild('Configure the vessel. Then ' + action)?.action, action);
  assert.equal(
    participantAfterBuild('Configure the vessel. Then dispatch a sample without warming it.'),
    undefined,
    'unfamiliar action selection remains with the reviewed owner planner',
  );
});

test('BUG-625: numeric and dotted data cannot supply a sentence boundary', () => {
  for (const [data, fragment] of [
    ['1.5', '5'],
    ['release.version', 'version'],
  ]) {
    const instruction = `Set the display value to ${data} then pulse the relay.`;
    assert.equal(
      participantAfterBuild(instruction, `${fragment} then pulse the relay.`),
      undefined,
    );
    assert.equal(
      participantAfterBuild(instruction, 'pulse the relay.')?.action,
      'pulse the relay.',
    );
  }
});
