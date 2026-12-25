const test = require('node:test');
const assert = require('node:assert/strict');
const { USER_FACING_ERRORS } = require('../dist/lib/userFacingErrors');
const { openChatHarness, createMemoryStore, parseEvents } = require('./helpers/chatHarness.cjs');

const leakPattern = /groq|openai|eleven\s*labs|provider|api[\s_-]*key|sk-[a-z0-9-]+|upstream|environment|\bmodel\b|https?:\/\//i;

async function silenceConsole(fn) {
  const originalError = console.error;
  const originalWarn = console.warn;
  const logs = [];
  console.error = (...args) => logs.push(args.map(value => (value instanceof Error ? value.message : String(value))).join(' '));
  console.warn = (...args) => logs.push(args.join(' '));
  try {
    return { value: await fn(), logs };
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
}

test('chat rate limit returns an immersive 429 without calling the provider', async () => {
  const store = createMemoryStore();
  const harness = await openChatHarness({
    store,
    rateLimitResult: { limited: true, retryAfterSeconds: 17 },
  });
  try {
    const throttled = await harness.chat('char', { message: 'Hello?' });
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get('retry-after'), '17');
    assert.equal(throttled.json.error, USER_FACING_ERRORS.chatRateLimit);
    assert.doesNotMatch(throttled.text, leakPattern);
    assert.equal(harness.captured.length, 0, 'rate-limited chat must not invoke provider');
    assert.equal(store.messages.length, 0, 'rate-limited chat must not persist messages');

    harness.setRateLimit({ limited: false, retryAfterSeconds: 0 });
    const allowed = await harness.chat('char', { message: 'Hello again.' });
    assert.equal(allowed.status, 200);
    assert.equal(harness.captured.length, 1);
    assert.equal(store.messages.length, 2);
  } finally {
    await harness.close();
  }
});

test('fatal reply failures stream an immersive fatal event and never leak provider or key details', async () => {
  const store = createMemoryStore();
  const harness = await openChatHarness({ store });
  try {
    harness.setReply(async () => {
      throw new Error('Groq provider failure: invalid API key sk-live-secret-123 at https://api.groq.com');
    });
    const { value: response, logs } = await silenceConsole(() => harness.chat('char', { message: 'Are you there?' }));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/plain|text\/event-stream/);

    const events = parseEvents(response.text);
    const fatal = events.find(event => event.type === 'fatal');
    assert.ok(fatal, 'fatal event is emitted');
    assert.equal(fatal.message, USER_FACING_ERRORS.replyUnavailable);
    assert.equal(events.some(event => event.type === 'reply_final'), false, 'no final reply on fatal failure');
    assert.ok(events.some(event => event.type === 'relationship'), 'relationship event still refreshes the client');

    assert.doesNotMatch(response.text, /sk-live-secret-123/);
    assert.doesNotMatch(response.text, /Groq provider failure/i);
    assert.doesNotMatch(fatal.message, leakPattern);

    // Full technical detail is retained for server-side diagnosis only.
    assert.ok(logs.some(line => line.includes('sk-live-secret-123') && line.includes('Groq provider failure')));
    assert.ok(events.every(event => !leakPattern.test(JSON.stringify(event))));

    // The user's message persists, but no assistant row is written.
    assert.equal(store.messages.filter(message => message.role === 'user').length, 1);
    assert.equal(store.messages.filter(message => message.role === 'assistant').length, 0);
  } finally {
    await harness.close();
  }
});
