import assert from 'node:assert/strict';
import test from 'node:test';
import { providerJSON } from './provider-http.mjs';

// Emulate headers arriving before the remainder of a fetch body. The stream
// uses the actual bounded signal supplied by providerJSON.
function slowResponse(status, onRead = () => {}) {
  return (_, { signal }) =>
    new Response(
      new ReadableStream(
        {
          pull(controller) {
            controller.enqueue(new TextEncoder().encode('{"partial":'));
            return new Promise(resolve => {
              const finish = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', finish);
                if (signal.aborted) controller.error(signal.reason);
                else controller.close();
                resolve();
              };
              const timer = setTimeout(finish, 1000);
              signal.addEventListener('abort', finish, { once: true });
              onRead();
              if (signal.aborted) finish();
            });
          },
        },
        { highWaterMark: 0 },
      ),
      { status },
    );
}

test('caller cancellation during a provider body read preserves the original cancellation', async () => {
  for (const status of [200, 400]) {
    const controller = new AbortController();
    const reason = new DOMException('Turn superseded', 'AbortError');
    await assert.rejects(
      providerJSON('https://example.invalid', {
        fetchImpl: slowResponse(status, () => queueMicrotask(() => controller.abort(reason))),
        signal: controller.signal,
      }),
      error => error === reason,
    );
  }
});

test('request expiry during a provider body read remains a retryable timeout', async () => {
  for (const status of [200, 422]) {
    await assert.rejects(
      providerJSON('https://example.invalid', {
        fetchImpl: slowResponse(status),
        timeout: 20,
      }),
      error => error.code === 'provider_unavailable' && error.reason === 'request_timeout',
    );
  }
  assert.deepEqual(
    await providerJSON('https://example.invalid', {
      fetchImpl: () => Response.json({ recovered: true }),
    }),
    { recovered: true },
  );
});

test('malformed JSON and genuine body read errors remain distinguishable', async () => {
  const failed = new ReadableStream({
    start(controller) {
      controller.error(new Error('private'));
    },
  });
  for (const [body, reason] of [
    ['{', 'invalid_json'],
    [failed, 'unreadable_response'],
  ]) {
    await assert.rejects(
      providerJSON('https://example.invalid', {
        fetchImpl: () => new Response(body),
      }),
      error => error.reason === reason && !error.message.includes('private'),
    );
  }
});
