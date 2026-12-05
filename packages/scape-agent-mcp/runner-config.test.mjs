import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAgentConfig } from './runner-config.mjs';

const base = { name: 'Scout', provider: { type: 'ollama', model: 'fixture' } };

test('BUG-638: new runner configurations default to one-second turn pacing', () => {
  for (const config of [base, { ...base, limits: {} }])
    assert.equal(parseAgentConfig(config).limits.minTurnIntervalMs, 1000);
});

test('BUG-638: saved pacing overrides and validation bounds remain unchanged', () => {
  for (const minTurnIntervalMs of [500, 1000, 4321, 5000, 60000]) {
    const saved = { ...base, limits: { minTurnIntervalMs } };
    assert.equal(parseAgentConfig(saved).limits.minTurnIntervalMs, minTurnIntervalMs);
    assert.equal(saved.limits.minTurnIntervalMs, minTurnIntervalMs);
  }
  for (const minTurnIntervalMs of [-1, 0, 499, 1000.5, 60001, '1000', null])
    assert.throws(
      () => parseAgentConfig({ ...base, limits: { minTurnIntervalMs } }),
      /limits.minTurnIntervalMs/,
    );
});
