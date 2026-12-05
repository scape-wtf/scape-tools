import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewOwnerRequest } from './world-work-review.mjs';

// Synthetic work/creator labels exercise scope transport, not musical authenticity.
const reference = {
  work: 'River Study',
  creator: 'Ada Vale',
  adaptation: 'A playable opening adaptation, not the complete original score.',
};
const cases = [
  {
    name: 'delegated faithful adaptation',
    request: 'Build a long playable arrangement from Ada Vale; choose the work.',
    verdict: 'complete',
  },
  {
    name: 'explicit whole work remains required',
    request: 'Build the entire River Study by Ada Vale, without omissions.',
    verdict: 'missing_edits',
  },
  {
    name: 'exact count remains required',
    request: 'Place exactly 96 notes from River Study by Ada Vale.',
    verdict: 'constraint_violation',
  },
  {
    name: 'protected configuration remains required',
    request: 'Build an adaptation from Ada Vale, preserving the existing electric piano.',
    verdict: 'constraint_violation',
    alterProtected: true,
  },
  {
    name: 'contrary creator claim remains rejected',
    request: 'Build an adaptation from a work by Mira Lane.',
    verdict: 'constraint_violation',
  },
  {
    name: 'title alone cannot establish sufficient extent',
    request: 'Build a long playable arrangement from Ada Vale; choose the work.',
    verdict: 'insufficient_evidence',
    noteCount: 1,
  },
];

for (const fixture of cases) {
  test(`owner review scope contract: ${fixture.name}`, async () => {
    const view = {
      job: 'scope-contract',
      step: 0,
      revision: 3,
      floor: 0,
      area: { minX: 0, minY: 0, maxX: 20, maxY: 10 },
      items: [
        {
          id: '1,1,🎹',
          x: 1,
          y: 1,
          emoji: '🎹',
          configuration: { pitch: 'D', range: '4', sound: 'electric' },
        },
      ],
      palette: [
        {
          emoji: '🎹',
          walkable: true,
          configuration: { pitch: 'C', range: '4', sound: 'piano' },
        },
      ],
    };
    const operations = [
      {
        op: 'place',
        items: Array.from({ length: fixture.noteCount ?? 8 }, (_, i) => ({
          x: i + 2,
          y: 3,
          emoji: '🎹',
          values: { pitch: ['C', 'E', 'G', 'E'][i % 4], range: '4' },
        })),
      },
      ...(fixture.alterProtected
        ? [{ op: 'configure', id: '1,1,🎹', values: { sound: 'piano' } }]
        : []),
    ];
    const proposalReference = {
      source: 'planner_proposal',
      job: view.job,
      step: view.step,
      revision: view.revision,
      request: fixture.request,
      reference,
    };
    const budget = { calls: 0 };
    let observed;
    const reviewed = reviewOwnerRequest({
      view,
      request: fixture.request,
      operations,
      proposalReference,
      afterBuild: null,
      committedGroups: [],
      historyComplete: true,
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { maxModelCalls: 1, maxOutputTokens: 2048 },
      },
      budget,
      signal: new AbortController().signal,
      async fetchImpl(_url, init) {
        const wire = JSON.parse(init.body);
        const prompt = wire.messages[0].content;
        observed = JSON.parse(wire.messages.at(-1).content);
        assert.match(prompt, /An open-ended creator brief delegates work selection/);
        assert.match(prompt, /does not itself require the complete original score/);
        assert.match(prompt, /Repetition can belong to the source/);
        assert.match(prompt, /Unfamiliarity alone is not contrary evidence/);
        assert.match(
          prompt,
          /Explicit whole-work, exact sequence, count and preservation requirements remain binding/,
        );
        assert.match(prompt, /A title alone cannot establish fidelity or sufficient extent/);
        assert.match(prompt, /Naming a work does not prove attribution/);
        // Scripted verdicts check protocol enforcement, not model semantic judgement.
        return Response.json({
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'scope-review',
                    function: {
                      name: 'review_owner_request',
                      arguments: JSON.stringify({ verdict: fixture.verdict }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        });
      },
    });
    if (fixture.verdict === 'complete') await reviewed;
    else await assert.rejects(reviewed, error => error.code === 'invalid_edit');
    assert.equal(budget.calls, 1);
    assert.equal(observed.request, fixture.request);
    assert.deepEqual(observed.proposalReference, proposalReference);
    assert.equal(observed.proposedOperations[0].items.length, fixture.noteCount ?? 8);
    assert.equal(observed.projectedMechanics.sourceRevision, 3);
    assert.equal(observed.participantAfterBuild, null);
    if (fixture.alterProtected) {
      assert.deepEqual(observed.proposedOperations[1].values, { sound: 'piano' });
      assert.ok(JSON.stringify(observed.currentScene).includes('electric'));
    }
  });
}
