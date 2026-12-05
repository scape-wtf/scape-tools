import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runAgentSession } from './runtime.mjs';
import { createWorldBehavior, createBehaviorMemory } from './world-behavior.mjs';
import { createNativeReferenceContext } from './native-reference-context.mjs';
import { ownerWorkHandler } from './world-work.mjs';
import { parseAgentConfig } from './runner-config.mjs';

const until = async predicate => {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Lifecycle fixture timed out');
    await delay(5);
  }
};
for (const subsequent of [
  'cleared',
  'thanks',
  'owner-out-of-view',
  'owner-other-floor',
  'job-aged',
  'stop',
  'replacement',
  'admission-pending',
  'admission-trimmed',
  'admission-late-error',
  'admission-stop',
])
  test(`BUG629: actual session promotes reference evidence to accepted job across ${subsequent}`, async () => {
    const controller = new AbortController();
    const first = 'Place one blue square at (3, 2).',
      second =
        subsequent === 'admission-trimmed'
          ? '  Move the blue square to (4, 2).  '
          : 'Move the blue square to (4, 2).';
    let player = {
      id: 'owner',
      name: 'Owner',
      text: '',
      textRevision: 0,
      floor: 0,
      x: 1,
      y: 1,
      settled: true,
    };
    let state = {
      protocol: 1,
      sessionId: 'session',
      revision: 1,
      status: 'connected',
      room: 'room',
      worldEditor: true,
      worldWorkPending: false,
      self: { id: 'agent', name: 'Scout', x: 0, y: 0, floor: 0, text: '' },
      players: [player],
      roster: [player],
      objects: [],
      blocked: [],
      scene: {
        floor: 0,
        sceneRevision: 1,
        objects: [{ id: 'old', emoji: '🟦', x: 5, y: 2, floor: 0 }],
      },
      limits: {
        agentActivity: true,
        heartbeatMs: 1000,
        idleTimeoutMs: 15000,
        maxSpeechLength: 320,
      },
    };
    let social,
      sessionContext,
      activeJob,
      finishedTurn = 0,
      observed = 0,
      clock = 1000;
    const turnSignals = [],
      submissions = [];
    let work,
      automaticWork,
      releaseAdmission,
      admissionStarted = false;
    const config = parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'offline' },
      behavior: { explore: false },
      limits: { maxModelCalls: 5, maxOutputTokens: 512, turnTimeoutMs: 1000 },
    });
    const decision = {
      semanticScope: true,
      async evaluate({ questions }) {
        return Object.fromEntries(
          Object.entries(questions).map(([key, value]) => [
            key,
            {
              choice: key.endsWith('_action')
                ? 'edit'
                : key.endsWith('_scope')
                  ? 'single'
                  : key.endsWith('_scenery')
                    ? 'edit'
                    : key === 'activity'
                      ? 'stay'
                      : Object.keys(value.criteria)[0],
            },
          ]),
        );
      },
    };
    const tools = {
      async call(name, args) {
        if (name === 'scape_observe') {
          await delay(5);
          return structuredClone(state);
        }
        if (name === 'scape_world_work') {
          if (args.action === 'from_chat') {
            activeJob = args.request;
            if (subsequent.startsWith('admission-') && activeJob === 'second') {
              state = { ...state, revision: state.revision + 1, worldWorkPending: true };
              await new Promise(resolve => {
                releaseAdmission = resolve;
              });
              if (subsequent === 'admission-late-error')
                throw new Error('Late admission transport failure');
            }
            return { accepted: true };
          }
          if (args.action === 'inspect')
            return !activeJob
              ? {}
              : {
                  job: activeJob,
                  chat: true,
                  floor: 0,
                  step: 0,
                  revision: 2,
                  instruction: second.trim(),
                  items: [
                    { id: '3,2,🟦', x: 3, y: 2, emoji: '🟦' },
                    { id: '5,2,🟦', x: 5, y: 2, emoji: '🟦' },
                  ],
                  palette: [],
                };
          submissions.push(args);
          activeJob = undefined;
          return { status: 'complete', revision: 3 };
        }
        return { ok: true };
      },
    };
    const makeWork = () =>
      ownerWorkHandler({
        config,
        budget: { calls: 0 },
        tools: sessionContext.tools,
        signal: sessionContext.signal,
        log() {},
        referenceContextForJob: (job, view) => social.referenceContextForJob(job, view),
        onFinished: (...args) => social.buildFinished(...args),
        fetchImpl: async (_url, options) => {
          const body = JSON.parse(options.body),
            name = body.tools[0].function.name,
            input = JSON.parse(body.messages.at(-1).content);
          if (name === 'review_owner_request' && subsequent === 'admission-stop') {
            player = { ...player, cancelledWork: 'second', text: 'Stop.' };
            state = { ...state, revision: state.revision + 1, players: [player], roster: [player] };
            await until(() => observed === state.revision);
          }
          const references =
            name === 'review_owner_request'
              ? input.currentScene.referenceContext
              : input.view.referenceContext;
          assert.equal(references.receipt.instruction, first);
          assert.equal(references.provenance, 'historical_reference_selection');
          const args =
            name === 'review_owner_request'
              ? { verdict: 'complete' }
              : {
                  operations: [{ op: 'move', ids: ['s0'], dx: 1, dy: 0 }],
                  more: false,
                  afterBuild: null,
                };
          return Response.json({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'call',
                      function: {
                        name: name === 'review_owner_request' ? name : 'finish',
                        arguments: JSON.stringify(args),
                      },
                    },
                  ],
                },
              },
            ],
          });
        },
      });
    const running = runAgentSession({
      tools,
      initialObservation: structuredClone(state),
      signal: controller.signal,
      observeWaitMs: 5,
      tickMs: 10,
      createAgent: context => {
        sessionContext = context;
        social = createWorldBehavior({
          config,
          context,
          decision,
          memory: createBehaviorMemory(),
          now: () => clock,
          policy: {
            async onTurn(turn, ctx) {
              const speech = turn.events.find(event => event.type === 'speech');
              if (!speech || ![first, second].includes(speech.player.text)) return;
              turnSignals.push(ctx.signal);
              if (speech.player.text === second) {
                const binding = createNativeReferenceContext(
                  second,
                  ctx.observation,
                  ctx.referenceContext,
                );
                assert.ok(
                  binding,
                  'the actual behavior supplies verified prior completion context',
                );
                const choice = binding.input.objects.find(
                  object => object.x === 3 && object.y === 2,
                ).ref;
                ctx.bindReferenceTargets(
                  binding.select(
                    binding.input.groups.map(group => ({ group: group.id, target: choice })),
                    ctx.observation,
                  ),
                );
              }
              await ctx.tools.call('scape_world_work', {
                action: 'from_chat',
                request: speech.player.editRequest,
              });
            },
          },
        });
        work = makeWork();
        return {
          ...social,
          onObservation(next, events, ctx) {
            social.onObservation(next, events, ctx);
            observed = next.revision;
            if (subsequent.startsWith('admission-') && next.worldWorkPending && !admissionStarted) {
              admissionStarted = true;
              automaticWork = work(true).finally(() => releaseAdmission());
            }
          },
          async onTurn(turn, ctx) {
            await social.onTurn(turn, ctx);
            if (
              turn.events.some(
                event => event.type === 'speech' && [first, second].includes(event.player.text),
              )
            )
              finishedTurn++;
          },
        };
      },
    });
    const publish = (text, request) => {
      player = { ...player, text, textRevision: player.textRevision + 1, editRequest: request };
      state = { ...state, revision: state.revision + 1, players: [player], roster: [player] };
    };
    try {
      await until(() => sessionContext && observed === state.revision);
      publish(first, 'first');
      await until(() => finishedTurn === 1);
      state = {
        ...state,
        revision: state.revision + 1,
        scene: {
          ...state.scene,
          sceneRevision: 2,
          objects: [...state.scene.objects, { id: 'new', emoji: '🟦', x: 3, y: 2, floor: 0 }],
        },
      };
      social.buildFinished('first', 'complete', undefined, 2, {
        detail: 'Placed one blue square.',
      });
      clock += 599000;
      publish(second, 'second');
      await until(() => finishedTurn === 2);
      if (subsequent.startsWith('admission-')) {
        await automaticWork;
        assert.equal(
          submissions.filter(call => call.operations?.length).length,
          subsequent === 'admission-stop' ? 0 : 1,
          'authority observation can start contextual work before admission response',
        );
        assert.equal(
          social.referenceContextForJob('second'),
          undefined,
          'late admission acknowledgement must not revive completed or cancelled context',
        );
        return;
      }
      assert.equal(activeJob, 'second');
      assert.equal(
        turnSignals[1].aborted,
        false,
        'normal runtime completion does not abort the admitted turn',
      );
      clock += subsequent === 'job-aged' ? 600001 : 2000; // The source receipt is now older than the admission window; this job owns its copied evidence.
      state = { ...state, worldWorkPending: true };
      publish(
        subsequent === 'cleared' ? '' : subsequent === 'stop' ? 'Stop.' : 'Thanks!',
        subsequent === 'thanks' ? 'new-bubble-token' : undefined,
      );
      if (subsequent === 'owner-out-of-view') state = { ...state, players: [], roster: [] };
      if (subsequent === 'owner-other-floor') {
        player = { ...player, floor: 1 };
        state = { ...state, players: [player], roster: [player] };
      }
      if (subsequent === 'replacement') {
        state.players[0].cancelledWork = 'second';
        activeJob = undefined;
      }
      await until(() => observed === state.revision);

      await work(true);
      assert.equal(
        submissions.filter(call => call.operations?.length).length,
        ['cleared', 'thanks', 'owner-out-of-view', 'owner-other-floor', 'job-aged'].includes(
          subsequent,
        )
          ? 1
          : 0,
      );
    } finally {
      controller.abort();
      await running;
    }
  });
