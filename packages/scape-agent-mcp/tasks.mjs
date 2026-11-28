import { verifiedChoice } from './verified-skills.mjs';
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
    'Queue a complete creative or physical plan requested by the current speaker. For mazes, prefer action maze with odd width/height and an emoji (default 🧱); omit x/y to find nearby empty space automatically. It generates connected paths and entrance/exit. Build other large structures with compact tile-map rows and a palette; palette entries can configure piano notes or other objects. place adds one configured tile; use/visit/approach/express perform observed actions; wait adds a rest. Queue all work, not just one sample object. Up to 4096 expanded steps run over time without further model calls, paced to current limits. Progress is retained in this connection; stops, departure and reconnect cancel unfinished work. Acceptance is not completion.',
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
        'Queue a whole performance or sequence. For songs submit action melody with an ordered notes array using observed piano pitches; compose the notes yourself for an original tune. To add a rest between phrases insert a wait step. Other steps visit or use objects, approach players or express. Acceptance is not completion. Use the owner chat editing tool for scenery changes.',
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
                  enum: ['visit', 'use', 'approach', 'express', 'wait', 'melody'],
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
  skillForChoice,
  onSkill,
  now = Date.now,
  onChange = () => {},
}) {
  let taskActivity;
  let active,
    serial = 0;
  const history = [];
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
      player: task.player,
      request: task.request,
      status,
      completed: task.index,
      total: task.steps.length,
      steps: (task.steps.length <= 16
        ? task.steps
        : task.steps.slice(Math.max(0, task.index - 8), task.index + 8)
      ).map(({ skill: _skill, ...step }) => step),
      ...(task.steps.length > 16 ? { truncated: true } : {}),
    };
  };
  return {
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
      return !!active && now() >= active.nextAt;
    },
    get player() {
      return active?.player;
    },
    cancel() {
      return finish('cancelled');
    },
    start(steps, player, catalog, requestedNotes) {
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
      active = {
        id: ++serial,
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
                    : step.action === 'wait'
                      ? `Rest ${step.milliseconds}ms`
                      : step.target),
          ).slice(0, 120);
          const skill =
            step.choice &&
            !step.confirmed &&
            !Object.keys(step.values ?? {}).length &&
            skillForChoice?.(step.choice);
          return {
            ...step,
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
      const task = active;
      if (!task || now() < task.nextAt) return;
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
          } else if (step.action === 'approach')
            await call('scape_approach', { player: step.target }, tools);
          else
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
        if (active !== task) return;
        const state = context.observation;
        if (step.action === 'approach') {
          const target = (state.roster ?? state.players).find(p => p.id === step.target);
          if (!target) throw Object.assign(new Error(), { code: 'target_unavailable' });
          if (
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
        if (active !== task) return;
        if (step.choice) {
          const { target, values, confirmed } = step;
          let choice = step.choice;
          if (step.skill) {
            const current = await call('scape_inspect_gizmo', { target }, tools);
            if (active !== task || context.signal.aborted) return;
            if (
              !(context.observation.roster ?? context.observation.players).some(
                p => p.id === task.player,
              )
            )
              return finish('cancelled');
            const offer = verifiedChoice(current, step.skill.label);
            if (
              !offer ||
              (step.skill.binding ? offer.binding !== step.skill.binding : offer.choice !== choice)
            )
              throw Object.assign(new Error(), { code: 'stale_target' });
            choice = offer.choice;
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
        step.status = 'complete';
        task.index++;
        publish();
        if (task.index === task.steps.length) return finish('complete');
        context.requestTurn();
      } catch (error) {
        if (active !== task || context.signal.aborted) return;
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
        if (step.action === 'approach' && context.observation.pursuit?.player === step.target)
          await call('scape_stop', {}, tools);
        return result;
      }
    },
  };
}
