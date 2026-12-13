import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorFromResponse, transientStreamError } from '../server/net.ts';

// How long the engine waits before asking again is partly up to the endpoint. A relay that is
// down and answers every request with "502, come back in a minute" (seen live) must not hold a
// turn for five minutes; a rate limit that names its wait is taken at its word.

const res = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });

test('a rate limit that names its wait is waited out as asked', async () => {
  const e = await errorFromResponse(res(429, { error: { message: 'Too many requests' } }, { 'retry-after': '60' }));
  assert.deepEqual([e.code, e.retryable, e.retryAfterMs], ['RATE_LIMIT', true, 60_000]);
  const capped = await errorFromResponse(res(429, { error: { message: 'Too many requests' } }, { 'retry-after': '3600' }));
  assert.equal(capped.retryAfterMs, 120_000, 'never more than two minutes at a time');
});

test('a zero, negative or expired Retry-After leaves the normal back-off in place', async () => {
  for (const v of ['0', '-1', '0.0', 'Sun, 06 Nov 1994 08:49:37 GMT']) {
    const err = await errorFromResponse(res(429, 'retry later', { 'retry-after': v }));
    assert.equal(err.retryAfterMs, undefined, v);
  }
});

test('a gateway that is down may ask for a minute; it gets twenty seconds', async () => {
  for (const status of [500, 502, 503, 504]) {
    const e = await errorFromResponse(res(status, '<html><body>Bad Gateway</body></html>', { 'retry-after': '60' }));
    assert.deepEqual([e.code, e.retryable, e.retryAfterMs], ['SERVER', true, 20_000], String(status));
    assert.match(e.message, new RegExp(`HTTP ${status}`), 'a page of HTML is not shown as the reason');
  }
  // A shorter wait is kept as it is; none at all leaves the engine its own back-off.
  assert.equal((await errorFromResponse(res(502, 'x', { 'retry-after': '3' }))).retryAfterMs, 3000);
  assert.equal((await errorFromResponse(res(502, 'x'))).retryAfterMs, undefined);
});

test('what the endpoint says is kept: no credit, wrong key, a model it does not serve', async () => {
  const quota = await errorFromResponse(res(403, { error: { message: 'insufficient balance' } }));
  assert.deepEqual([quota.code, quota.retryable], ['QUOTA', false]);
  const auth = await errorFromResponse(res(401, { error: { message: 'Invalid API key' } }));
  assert.deepEqual([auth.code, auth.retryable], ['AUTH', false]);
  const refused = await errorFromResponse(res(403, { error: { message: 'This group does not allow /v1/messages dispatch' } }));
  assert.deepEqual([refused.code, refused.message], ['AUTH', 'This group does not allow /v1/messages dispatch']);
  const gone = await errorFromResponse(res(404, { error: { message: 'model not found' } }));
  assert.equal(gone.code, 'NOT_FOUND');
});

test('an error inside a stream is asked again for when its words say the cause will pass', () => {
  for (const passing of [
    'Upstream response ended before completion. The client may retry automatically.',
    'stream_error: read tcp 10.0.0.2:443: connection reset by peer',
    'upstream_error do request failed: unexpected EOF',
    'context deadline exceeded (Client.Timeout exceeded while awaiting headers)',
    'The server is overloaded, please try again later',
    'server_error: internal error',
    '上游服务繁忙，请稍后重试',
  ]) assert.equal(transientStreamError(passing), true, passing);
  for (const lasting of [
    'Insufficient balance, please top up and retry',
    '余额不足，请充值后重试',
    'Invalid API key provided, retry with a valid key',
    'The response was blocked by the content policy; retrying will not help',
    'model deepseek-x not found',
    "This model's maximum context length is 128000 tokens",
    'bad parameter: tools[3].name',
  ]) assert.equal(transientStreamError(lasting), false, lasting);
});
