import { createHash } from 'node:crypto';
import { AGENT_BUILDING_ENABLED } from './contracts.mjs';
import { isConveyor } from './world-goals.mjs';
import { compileTask, invalidPlan, MAX_TASK_STEPS, taskStepSchema } from './task-plans.mjs';

const noteCount = {
  type: 'integer',
  minimum: 1,
  maximum: MAX_TASK_STEPS,
  description:
    'When the player specifies the total number of notes, copy that number here before composing. Count every key entry including repeated motifs and the ending. Rests are silent.',
};

// Use the same task contract, with only the pitches and rests a score can use.
// The task queue still resolves every note against the current observed floor.
export function pianoTaskTool(pitches, request) {
  const total = compositionLength(request);
  return {
    name: 'agent_task',
    description: 'Submit the entire ordered performance, including repeated notes and rests.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: total ? ['steps', 'noteCount'] : ['steps'],
      properties: {
        noteCount: total ? { ...noteCount, enum: [total] } : noteCount,
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 512,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['action'],
            properties: {
              action: { type: 'string', enum: ['melody', 'wait'] },
              notes: {
                type: 'array',
                minItems: 1,
                maxItems: Math.min(total ?? 128, 128),
                items: { type: 'string', enum: pitches },
              },
              milliseconds: { type: 'integer', minimum: 100, maximum: 60000 },
            },
          },
        },
      },
    },
  };
}
const creativeTaskTool = {
  name: 'agent_task',
  description:
    'Queue a complete creative or physical plan requested by the current speaker. For mazes, prefer action maze with odd width/height and an emoji (default 🧱); omit x/y to find nearby empty space automatically. It generates connected paths and entrance/exit. Build other large structures with compact tile-map rows and a palette; palette entries can configure piano notes or other objects. place adds one configured tile; use/visit/approach/follow/stop/express perform observed actions; wait adds a rest. Follow reaches the player, then keeps following after its step completes. Stop waits for movement cancellation before the next step. Queue all work, not just one sample object. Up to 4096 expanded steps run over time without further model calls, paced to current limits. Progress is retained in this connection; cancellation, departure and reconnect cancel unfinished work. Acceptance is not completion.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['steps'],
    properties: {
      noteCount,
      steps: { type: 'array', minItems: 1, maxItems: 512, items: taskStepSchema },
    },
  },
};
// Retain the experiment for later; only physical actions are advertised today.
export const taskTool = AGENT_BUILDING_ENABLED
  ? creativeTaskTool
  : {
      name: 'agent_task',
      description:
        'Queue a whole performance or sequence. For songs submit action melody with an ordered notes array using observed piano pitches; compose the notes yourself for an original tune. To add a rest between phrases insert a wait step. Other steps visit or use objects, approach or follow players, stop movement or express. Follow reaches the player, then keeps following after its step completes. Stop waits for movement cancellation before the next step. Acceptance is not completion. Use the owner chat editing tool for scenery changes.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['steps'],
        properties: {
          noteCount,
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: 512,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['action'],
              properties: {
                action: {
                  type: 'string',
                  enum: ['visit', 'use', 'approach', 'follow', 'stop', 'express', 'wait', 'melody'],
                },
                notes: taskStepSchema.properties.notes,
                target: taskStepSchema.properties.target,
                choice: taskStepSchema.properties.choice,
                values: taskStepSchema.properties.values,
                confirmed: taskStepSchema.properties.confirmed,
                repeat: taskStepSchema.properties.repeat,
                milliseconds: taskStepSchema.properties.milliseconds,
              },
            },
          },
        },
      },
    };
const invalid = invalidPlan;
const countWords =
  'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen'.split(
    ' ',
  );
// Bind a plainly stated composition length even if a provider omits the optional
// score field. More complex requests (multiple pieces or performances) stay with the planner.
const compositionLength = text => {
  const match =
    /\b(?:compose|write|improvise|make up)\s+(?:and (?:perform|play)\s+)?(?:an?\s+)?(\d{1,3}|[a-z]+)[ -]notes?\b/gi;
  const lengths = [...text.matchAll(match)];
  if (lengths.length !== 1 || /\b(?:twice|thrice|times|encore|another)\b/i.test(text)) return;
  const word = lengths[0][1].toLowerCase();
  return Number(word) || countWords.indexOf(word) + 1 || undefined;
};

/** Session-local plans: no replay across a reconnect, no claiming acceptance as completion. */
export function createTaskQueue({
  context,
  goals,
  call,
  controlForChoice,
  skillForChoice,
  onSkill,
  now = Date.now,
  onChange = () => {},
  captureAuthority,
}) {
  let taskActivity;
  let active,
    serial = 0;
  const history = [];
  let evidenceClosed = false;
  // This queue owns both execution and its session-local receipts. The display
  // projection and conversation history are not sources of completion evidence.
  const scopeFor = (player, state = context.observation) => {
    const person = (state.roster ?? state.players)?.find(p => p.id === player);
    if (
      evidenceClosed ||
      context.signal.aborted ||
      (state.status !== undefined && state.status !== 'connected') ||
      (state.room !== undefined &&
        (typeof state.room !== 'string' || !state.room || state.room.length > 256)) ||
      (person?.encounterKey !== undefined &&
        (typeof person.encounterKey !== 'string' ||
          !person.encounterKey ||
          person.encounterKey.length > 256)) ||
      typeof state.sessionId !== 'string' ||
      state.sessionId.length > 256 ||
      !state.sessionId ||
      typeof state.self?.id !== 'string' ||
      state.self.id.length > 256 ||
      !state.self.id ||
      !Number.isSafeInteger(state.self.floor) ||
      !person ||
      !Number.isSafeInteger(person.floor) ||
      typeof player !== 'string' ||
      player.length > 256
    )
      return;
    return {
      session: state.sessionId,
      ...(state.room !== undefined ? { room: state.room } : {}),
      agent: state.self.id,
      floor: state.self.floor,
      player,
      participantFloor: person.floor,
      encounter: person.encounterKey ?? null,
    };
  };
  const sameScope = (a, b) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b);
  const retireEvidence = (state = context.observation) => {
    for (const task of history)
      if (!sameScope(task.evidenceScope, scopeFor(task.player, state))) task.evidenceRetired = true;
  };

  const publish = () => {
    try {
      onChange(
        history.map(task => {
          const start = task.steps.length <= 16 ? 0 : Math.max(0, task.index - 4);
          return {
            id: task.id,
            player: task.player,
            request: task.request,
            status: task.status,
            completed: task.index,
            total: task.steps.length,
            steps: task.steps.slice(start, start + 16).map((step, offset) => ({
              action: step.action,
              target: step.target,
              label: step.label,
              status: step.status,
              ...(step.error ? { error: step.error } : {}),
              index: start + offset,
            })),
          };
        }),
      );
    } catch {
      // A local display failure must not change execution or cancellation.
    }
  };
  const finish = (status, error) => {
    const task = active;
    if (!task) return;
    task.status = status;
    for (const step of task.steps)
      if (step.status !== 'complete') {
        step.status = step.status === 'running' && status === 'failed' ? 'failed' : 'cancelled';
        if (error) step.error = error;
      }
    active = undefined;
    void taskActivity?.close();
    taskActivity = undefined;
    goals.clear();
    publish();
    return {
      type: 'task_result',
      task: task.id,
      player: task.player,
      request: task.request,
      status,
      completed: task.index,
      total: task.steps.length,
      steps: (task.steps.length <= 16
        ? task.steps
        : task.steps.slice(Math.max(0, task.index - 8), task.index + 8)
      ).map(({ skill: _skill, control: _control, ...step }) => step),
      ...(task.steps.length > 16 ? { truncated: true } : {}),
    };
  };
  return {
    dispose() {
      evidenceClosed = true;
      for (const task of history) task.evidenceRetired = true;
    },
    observe(state) {
      if (evidenceClosed) return;
      retireEvidence(state);
    },
    executionFacts(player, currentTask) {
      if (evidenceClosed) return;
      retireEvidence();
      const scope = scopeFor(player);
      if (!scope) return;
      const eligible = history.filter(
        task =>
          !task.evidenceRetired &&
          sameScope(task.evidenceScope, scope) &&
          ['complete', 'failed', 'cancelled'].includes(task.status) &&
          task.steps.some(step => step.status === 'complete'),
      );
      const current = eligible.find(task => task.id === currentTask);
      const selected = [
        ...(current ? [current] : []),
        ...eligible.filter(task => task !== current).slice(0, 2),
      ];
      const facts = {
        version: 1,
        scope: {
          session: scope.session,
          ...(scope.room !== undefined ? { room: scope.room } : {}),
          agent: scope.agent,
          floor: scope.floor,
          player,
        },
        tasks: [],
        omittedTasks: eligible.length,
      };
      for (const task of selected) {
        const completed = task.steps.flatMap((step, index) =>
          step.status === 'complete'
            ? [
                {
                  index,
                  action: step.action,
                  ...(step.target ? { target: step.target } : {}),
                  ...(step.effect ? { effect: structuredClone(step.effect) } : {}),
                },
              ]
            : [],
        );
        const receipt = {
          task: task.id,
          requestDigest: createHash('sha256').update(task.request).digest('hex'),
          status: task.status,
          completed: task.index,
          total: task.steps.length,
          steps: completed.slice(0, 16),
          omittedCompletedSteps: Math.max(0, completed.length - 16),
        };
        facts.tasks.push(receipt);
        if (Buffer.byteLength(JSON.stringify(facts), 'utf8') > 8192) {
          facts.tasks.pop();
          continue;
        }
        facts.omittedTasks--;
      }
      return facts;
    },
    get progress() {
      return active
        ? {
            task: active.id,
            completed: active.index,
            total: active.steps.length,
            status: active.status,
            next: active.steps[active.index]?.label,
          }
        : undefined;
    },
    get busy() {
      return !!active;
    },
    due() {
      return (
        !!active &&
        (now() >= active.nextAt ||
          (!!active.authority &&
            context.observation.ownerNotes?.generation !== active.authority.notesGeneration))
      );
    },
    get player() {
      return active?.player;
    },
    cancel() {
      return finish('cancelled');
    },
    start(steps, player, catalog, requestedNotes) {
      retireEvidence();
      const state = context.observation;
      const speaker = state.players.find(p => p.id === player);
      if (!player || !speaker) throw invalid();
      const request = String(speaker.text ?? '').slice(0, 1024);
      if (Array.isArray(steps) && steps.some(step => step?.action === 'melody'))
        requestedNotes = compositionLength(request) ?? requestedNotes;
      steps = compileTask(steps, state, catalog);
      // Approaching and waiting beside a belt cannot satisfy a boarding request.
      if (
        /^(?:please\s+)?(?:ride|board)\b[^.!?]*\b(?:conveyors?|belts?)\b/i.test(request) &&
        !/\b(?:if|unless|instead|pretend|imagine)\b/i.test(request) &&
        !steps.some(
          s =>
            s.action === 'use' &&
            !s.choice &&
            state.scene?.objects.some(o => o.id === s.target && isConveyor(o)),
        )
      ) {
        throw invalidPlan(
          'To board the requested conveyor, use its observed starting tile. Visiting only stands beside it. One entry carries the rider through connected belts.',
        );
      }
      if (requestedNotes !== undefined) {
        const keys = new Set(state.scene?.objects.filter(o => o.emoji === '🎹').map(o => o.id));
        const count = steps.filter(
          step => step.action === 'use' && !step.choice && keys.has(step.target),
        ).length;
        if (
          !Number.isInteger(requestedNotes) ||
          requestedNotes < 1 ||
          requestedNotes > MAX_TASK_STEPS ||
          count !== requestedNotes
        )
          throw invalidPlan(
            `The requested total is ${requestedNotes} notes. This score contains ${count}. Fit the entire phrase, including its returning motif, within that total before playing.`,
          );
      }
      if (active)
        throw Object.assign(
          new Error('A task is already active. Wait for its result or cancel it.'),
          { code: 'task_pending' },
        );
      goals.clear();
      const authority = captureAuthority?.();
      active = {
        authority: authority && structuredClone(authority),
        id: ++serial,
        evidenceScope: scopeFor(player),
        player,
        request,
        status: 'running',
        steps: steps.map(step => {
          const object = state.scene?.objects.find(object => object.id === step.target);
          const person = (state.roster ?? state.players).find(person => person.id === step.target);
          const label = String(
            object
              ? `${object.emoji || 'Object'} at ${object.x},${object.y}`
              : person?.name ||
                  (step.action === 'place'
                    ? `${step.emoji} at ${step.x},${step.y}`
                    : step.action === 'stop'
                      ? 'Stop moving'
                      : step.action === 'wait'
                        ? `Rest ${step.milliseconds}ms`
                        : step.target),
          ).slice(0, 120);
          const skill =
            step.choice &&
            !step.confirmed &&
            !Object.keys(step.values ?? {}).length &&
            skillForChoice?.(step.choice);
          const control = step.choice && controlForChoice?.(step.choice);
          return {
            ...step,
            ...(control &&
            control.target === step.target &&
            control.bindingVersion === 2 &&
            /^[a-f0-9]{64}$/u.test(control.binding ?? '')
              ? { control: { ...control } }
              : {}),
            ...(skill && skill.target === step.target ? { skill } : {}),
            label,
            status: 'pending',
          };
        }),
        index: 0,
        nextAt: 0,
      };
      const pianoTargets = new Set(
        state.scene?.objects.filter(o => o.emoji === '🎹').map(o => o.id),
      );
      active.musical = steps.every(
        s => s.action === 'use' && !s.choice && pianoTargets.has(s.target),
      );
      taskActivity = context.openActivity?.('task');
      void taskActivity?.update(active.musical ? `note:1/${steps.length}` : 'acting');
      history.unshift(active);
      history.length = Math.min(history.length, 20);
      publish();
      context.requestTurn();
      return { accepted: true, task: active.id, status: 'queued', steps: steps.length };
    },
    async advance(tools) {
      retireEvidence();
      const task = active;
      if (!task) return;
      if (
        task.authority &&
        context.observation.ownerNotes?.generation !== task.authority.notesGeneration
      )
        return finish('cancelled', 'notes_generation');
      if (now() < task.nextAt) return;
      if (task.authority) {
        const base = tools;
        tools = {
          call: (name, args, options = {}) =>
            base.call(name, args, { ...options, requestContext: task.authority }),
        };
      }
      if (
        !(context.observation.roster ?? context.observation.players).some(p => p.id === task.player)
      )
        return finish('cancelled');
      const step = task.steps[task.index];
      try {
        if (step.status === 'pending') {
          step.status = 'running';
          if (task.musical)
            void taskActivity?.update(`note:${task.index + 1}/${task.steps.length}`);
          step.expiresAt = now() + 45000;
          publish();
          if (step.action === 'wait') {
            task.nextAt = now() + step.milliseconds;
            return;
          }
          if (step.action === 'place') {
            const observed = await call('scape_observe', {}, tools);
            if (active !== task || context.signal.aborted) return;
            if (!observed.scene?.editCapabilities?.canPlace)
              throw Object.assign(new Error(), { code: 'editing_not_granted' });
            if (observed.self?.floor !== step.floor) throw invalid();
            const placement = {
              x: step.x,
              y: step.y,
              floor: step.floor,
              emoji: step.emoji,
              ...(step.objectConfig ? { objectConfig: step.objectConfig } : {}),
            };
            const result = await call(
              'scape_place_object',
              { ...placement, sceneRevision: observed.scene.sceneRevision },
              tools,
            );
            if (!result?.ok) throw Object.assign(new Error(), { code: 'invalid_edit' });
            step.result = { operationId: result.operationId, sceneRevision: result.sceneRevision };
            // Leave room for conversation/other actions within the gateway's 120/min allowance.
            const perMinute = Math.min(90, observed.scene.editCapabilities.maxEditsPerMinute || 30);
            task.nextAt = now() + Math.ceil(60000 / perMinute);
          } else if (step.action === 'express') {
            await call('scape_expression', { expression: step.target }, tools);
            task.nextAt = now() + 1100;
          } else if (['approach', 'follow'].includes(step.action)) {
            step.previousPursuit = context.observation.pursuit?.id;
            const result = await call(`scape_${step.action}`, { player: step.target }, tools);
            step.operationId = result?.operationId;
            if (step.action === 'follow' && !step.operationId)
              throw Object.assign(new Error(), { code: 'target_unreachable' });
          } else if (step.action === 'stop') {
            // The authority retires movement and pursuit before returning this receipt.
            const result = await call('scape_stop', {}, tools);
            if (result?.ok !== true)
              throw Object.assign(new Error(), { code: 'target_unreachable' });
          } else
            await goals.start(
              step.target,
              step.action === 'use' && !step.choice,
              task.player,
              tools,
            );
        } else if (['visit', 'use'].includes(step.action)) {
          if (!goals.current || !(await goals.advance(tools)))
            throw Object.assign(new Error(), { code: 'target_unreachable' });
        }
        // Cancellation can arrive while a tool is pending. Never advance its old plan.
        if (active !== task || context.signal.aborted) return;
        const state = context.observation;
        if (step.action === 'follow') {
          const target = (state.roster ?? state.players).find(p => p.id === step.target);
          if (!target) throw Object.assign(new Error(), { code: 'target_unavailable' });
          const pursuit = state.pursuit;
          const ownPursuit = pursuit?.id === step.operationId;
          if (ownPursuit) step.previousPursuit = undefined;
          if (
            now() >= step.expiresAt ||
            (pursuit && !ownPursuit && pursuit.id !== step.previousPursuit) ||
            (ownPursuit &&
              (pursuit.player !== step.target ||
                pursuit.mode !== 'follow' ||
                ['blocked', 'lost', 'stopped', 'timed_out'].includes(pursuit.status)))
          )
            throw Object.assign(new Error(), {
              code:
                ownPursuit && pursuit.status === 'lost'
                  ? 'target_unavailable'
                  : 'target_unreachable',
            });
          if (
            !ownPursuit ||
            pursuit.status !== 'holding' ||
            state.self?.floor !== target.floor ||
            Math.abs(state.self.x - target.x) + Math.abs(state.self.y - target.y) > 2
          )
            return;
          // Holding completes this step, while server-owned following stays active.
        } else if (step.action === 'approach') {
          const target = (state.roster ?? state.players).find(p => p.id === step.target);
          if (!target) throw Object.assign(new Error(), { code: 'target_unavailable' });
          const pursuit = state.pursuit;
          const ownPursuit = !!step.operationId && pursuit?.id === step.operationId;
          if (ownPursuit) step.previousPursuit = undefined;
          if (
            step.operationId &&
            ((pursuit && !ownPursuit && pursuit.id !== step.previousPursuit) ||
              (ownPursuit && (pursuit.player !== step.target || pursuit.mode !== 'approach')))
          )
            throw Object.assign(new Error(), { code: 'target_unreachable' });
          if (
            pursuit?.player === step.target &&
            pursuit.id === step.operationId &&
            ['blocked', 'lost', 'stopped', 'timed_out'].includes(pursuit.status)
          )
            throw Object.assign(new Error(), {
              code: pursuit.status === 'lost' ? 'target_unavailable' : 'target_unreachable',
            });
          if (
            (step.operationId && (!ownPursuit || pursuit.status !== 'arrived')) ||
            state.self?.floor !== target.floor ||
            Math.abs(state.self.x - target.x) + Math.abs(state.self.y - target.y) > 2 ||
            state.pursuit?.status === 'moving'
          ) {
            if (now() >= step.expiresAt)
              throw Object.assign(new Error(), { code: 'target_unreachable' });
            return;
          }
          await call('scape_stop', {}, tools);
        } else if (goals.current) return;
        if (active !== task || context.signal.aborted) return;
        if (step.choice) {
          const { target, values, confirmed } = step;
          let choice = step.choice;
          if (step.control) {
            const current = await call('scape_inspect_gizmo', { target }, tools);
            if (active !== task || context.signal.aborted) return;
            if (
              !(context.observation.roster ?? context.observation.players).some(
                p => p.id === task.player,
              )
            )
              return finish('cancelled');
            const offers =
              current?.choices?.filter(
                offer =>
                  offer.bindingVersion === 2 &&
                  offer.binding === step.control.binding &&
                  typeof offer.choice === 'string',
              ) ?? [];
            if (offers.length !== 1) throw Object.assign(new Error(), { code: 'stale_target' });
            choice = offers[0].choice;
          }
          const result = await call(
            'scape_use_gizmo',
            { target, choice, values, confirmed },
            tools,
          );
          if (active !== task || context.signal.aborted) return;
          if (!result?.ok) throw Object.assign(new Error(), { code: 'interaction_unavailable' });
          step.result = { sceneRevision: result.sceneRevision };
          if (step.skill) onSkill?.('operate_control');
        }
        if (step.action === 'wait')
          step.effect = { kind: 'wait_elapsed', milliseconds: step.milliseconds };
        else if (step.action === 'use' && !step.choice) {
          const receipt = goals.completion;
          if (receipt?.requestedTarget === step.target) step.effect = receipt;
        }
        step.status = 'complete';
        task.index++;
        publish();
        if (task.index === task.steps.length) return finish('complete');
        context.requestTurn();
      } catch (error) {
        if (active !== task || context.signal.aborted) return;
        if (error.code === 'notes_generation') return finish('cancelled', 'notes_generation');
        if (
          error.code === 'rate_limited' ||
          (step.action === 'place' && error.code === 'stale_scene')
        ) {
          step.status = 'pending';
          task.nextAt = now() + (error.code === 'rate_limited' ? 60000 : 1000);
          publish();
          return;
        }
        // Access and transport failures still reach the runtime's existing recovery boundary.
        if (
          ![
            'editing_not_granted',
            'edit_forbidden',
            'edit_conflict',
            'invalid_edit',
            'edit_receipt_unavailable',
            'interaction_unavailable',
            'confirmation_required',
            'invalid_fields',
            'target_unavailable',
            'stale_target',
            'target_unreachable',
            'invalid_target',
            'movement_pending',
            'invalid_expression',
            'rate_limited',
          ].includes(error.code)
        )
          throw error;
        const result = finish('failed', error.code);
        if (
          ['approach', 'follow'].includes(step.action) &&
          step.operationId &&
          context.observation.pursuit?.id === step.operationId &&
          context.observation.pursuit.player === step.target &&
          context.observation.pursuit.mode === step.action &&
          ['moving', 'holding'].includes(context.observation.pursuit.status)
        )
          await call('scape_stop', {}, tools);
        return result;
      }
    },
  };
}
