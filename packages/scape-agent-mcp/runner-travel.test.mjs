import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Execute the real runner and its lifecycle wrapper without a provider or world.
// Only the runtime transport/session boundary is replaced; hooks are per case.
for (const fixture of [
  { name: 'hosted accepted', result: { accepted: true, requiresReassignment: true } },
  { name: 'CLI accepted', result: { accepted: true, requiresReassignment: false } },
  { name: 'rejected', result: { accepted: false, requiresReassignment: true } },
  { name: 'malformed', result: { accepted: true } },
  {
    name: 'unrelated tool',
    tool: 'scape_use_gizmo',
    result: { accepted: true, requiresReassignment: true },
  },
  { name: 'transport failure', error: true },
])
  test(`runner reports travel only after actual acceptance: ${fixture.name}`, async () => {
    const module =
      'data:text/javascript,' +
      encodeURIComponent(`
      export function mcpTools(){ return { async call(name,args,options) {
        if(name==='scape_enter') {
          if(options.requestContext?.version!==1) throw Error('shared runner did not negotiate private context');
          return {entered:true,observation:{status:'connected',self:{id:'agent'},room:'room',players:[],limits:{}}};
        }
        if(name===${JSON.stringify(fixture.tool ?? 'scape_travel')}) {
          ${fixture.error ? "throw Object.assign(new Error('rejected travel'),{code:'travel_rejected'});" : `return ${JSON.stringify(fixture.result)};`}
        }
        return {ok:true};
      }}; }
      export async function runAgentSession({tools}) { await tools.call(${JSON.stringify(fixture.tool ?? 'scape_travel')},{world:'destination'}); }
    `);
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === './runtime.mjs' && context.parentURL?.includes('/runner.mjs'))
          return { url: module, shortCircuit: true };
        return next(specifier, context);
      },
    });
    const events = [];
    try {
      const { runAgent } = await import(
        `./runner.mjs?travel-fixture=${encodeURIComponent(fixture.name)}`
      );
      const running = runAgent({
        origin: 'https://example.invalid',
        token: 'fixture',
        embeddedMcp: true,
        signal: new AbortController().signal,
        log() {},
        onEvent: event => events.push(event),
        config: {
          name: 'Fern',
          provider: { type: 'ollama', model: 'fixture' },
          memory: { enabled: false, conversationNotes: false },
        },
      });
      if (fixture.error) await assert.rejects(running, { code: 'travel_rejected' });
      else await running;
    } finally {
      hooks.deregister();
    }
    const expected =
      !fixture.error &&
      !fixture.tool &&
      fixture.result.accepted === true &&
      typeof fixture.result.requiresReassignment === 'boolean'
        ? [{ type: 'travel', requiresReassignment: fixture.result.requiresReassignment }]
        : [];
    assert.deepEqual(
      events.filter(event => event.type === 'travel'),
      expected,
    );
  });
