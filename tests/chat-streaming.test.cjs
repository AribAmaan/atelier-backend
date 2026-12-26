// Route-level streaming contract: plain-text deltas written before the
// authoritative reply_final event are already final, and saved replies match
// them exactly. Runs the real HTTP route with in-memory persistence and a
// captured provider boundary; no database or paid API.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openChatHarness, createMemoryStore, parseEvents } = require('./helpers/chatHarness.cjs');

function t(offsetSeconds) {
  return new Date(Date.UTC(2026, 0, 1, 10, 0, offsetSeconds));
}

async function withCapturedConsole(fn) {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const lines = { log: [], warn: [], error: [] };
  console.log = (...args) => lines.log.push(args.map(String).join(' '));
  console.warn = (...args) => lines.warn.push(args.map(String).join(' '));
  console.error = (...args) => lines.error.push(args.map(String).join(' '));
  try {
    const value = await fn(lines);
    return { value, lines };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
}

async function waitWithTimeout(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function splitStream(body) {
  const firstEvent = body.indexOf('\u0000EVT:');
  return {
    streamed: firstEvent < 0 ? body : body.slice(0, firstEvent),
    events: parseEvents(body),
  };
}

test('route cleanup streams exactly the final text and saves the same reply', async () => {
  const cases = [
    {
      name: 'speaker label and stock closer',
      history: [],
      raw: 'Mira: *She smiles.* I missed you. What would you like to do next?',
      expected: '*She smiles.* I missed you.',
      verify(text) {
        assert.doesNotMatch(text, /^Mira:/);
        assert.doesNotMatch(text, /What would you like to do next/);
      },
    },
    {
      name: 'repeated sentence from recent replies',
      history: [
        {
          id: 'u1',
          role: 'user',
          content: 'What happened at the archive?',
          createdAt: t(10),
        },
        {
          id: 'a1',
          role: 'assistant',
          content: 'The archive doors are locked tonight.',
          createdAt: t(11),
        },
      ],
      raw: 'The archive doors are locked tonight. The rain taps on the glass.',
      expected: 'The rain taps on the glass.',
      verify(text) {
        assert.equal(text.includes('The archive doors are locked tonight.'), false);
      },
    },
    {
      name: 'trimmed copy-paste opener from prior reply dropped cleanly during live stream',
      history: [
        {
          id: 'u1',
          role: 'user',
          content: 'Tell me what happened.',
          createdAt: t(10),
        },
        {
          id: 'a1',
          role: 'assistant',
          content: 'Mira steps back from the heavy oak table with a sharp, quiet breath that rattles the brass lamp. "Enough."',
          createdAt: t(11),
        },
      ],
      raw: 'Mira steps back from the heavy oak table with a sharp, quiet breath. "Go ahead then."',
      expected: '"Go ahead then."',
      verify(text) {
        assert.equal(text.includes('heavy oak table'), false);
      },
    },
    {
      name: 'action markup restore on quoted reply',
      history: [],
      raw: '"Come in before the rain starts." She smiles and steps aside.',
      expected: '"Come in before the rain starts." *She smiles and steps aside.*',
      verify(text) {
        assert.match(text, /\*She smiles and steps aside\.\*/);
      },
    },
  ];

  for (const testCase of cases) {
    const store = createMemoryStore({
      conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
      history: testCase.history.map(message => ({ ...message, conversationId: 'conv1' })),
    });
    let replyCalls = 0;
    const harness = await openChatHarness({
      store,
      replyHandler: async (_messages, onChunk) => {
        replyCalls += 1;
        // Emit in small chunks so cleanup has to hold ambiguous prefixes while
        // still streaming only already-final text.
        for (const chunk of [testCase.raw.slice(0, 7), testCase.raw.slice(7)]) {
          if (chunk) onChunk?.(chunk);
        }
        return { text: testCase.raw, provider: 'test', finishReason: 'stop' };
      },
    });
    try {
      const { value: response } = await withCapturedConsole(() =>
        harness.chat('char', { message: 'Hello there.', conversationId: 'conv1' })
      );
      assert.equal(response.status, 200, `${testCase.name}: ${response.text}`);
      assert.equal(replyCalls, 1, `${testCase.name}: provider called once`);

      const { streamed, events } = splitStream(response.text);
      const final = events.find(event => event.type === 'reply_final');
      assert.ok(final, `${testCase.name}: reply_final event emitted`);
      assert.equal(final.text, testCase.expected, `${testCase.name}: final text cleaned`);
      assert.equal(streamed, final.text, `${testCase.name}: streamed deltas concatenate to reply_final`);
      assert.equal(response.text.includes('\u0000EVT:'), true, `${testCase.name}: events follow streamed text`);

      const saved = store.messages
        .filter(message => message.role === 'assistant' && message.conversationId === 'conv1')
        .at(-1);
      assert.ok(saved, `${testCase.name}: assistant reply saved`);
      assert.equal(saved.content, final.text, `${testCase.name}: saved reply equals reply_final`);
      testCase.verify(final.text);
    } finally {
      await harness.close();
    }
  }
});

test('route streams visible text before the provider finishes', async () => {
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
  });
  let releaseProvider;
  const gate = new Promise(resolve => { releaseProvider = resolve; });
  let providerFinished = false;

  const harness = await openChatHarness({
    store,
    replyHandler: async (_messages, onChunk) => {
      onChunk?.('I think ');
      await gate;
      onChunk?.('she is kind.');
      providerFinished = true;
      return { text: 'I think she is kind.', provider: 'test', finishReason: 'stop' };
    },
  });

  try {
    await withCapturedConsole(async () => {
      const response = await fetch(`${harness.origin}/chat/char`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'What do you think of her?', conversationId: 'conv1' }),
      });
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let received = '';
      const readNext = () => waitWithTimeout(
        reader.read(),
        3000,
        'timed out waiting for streamed text before provider completion'
      );

      // The cleaner holds trailing whitespace until the next word, so the
      // first visible chunk ends at "I think" rather than "I think ".
      while (!received.includes('I think')) {
        const { value, done } = await readNext();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }

      assert.equal(received.includes('I think'), true, 'visible text arrived while the provider was still generating');
      assert.equal(providerFinished, false, 'provider has not completed yet');
      assert.equal(received.includes('she is kind.'), false, 'later text is not available yet');
      assert.equal(received.includes('\u0000EVT:'), false, 'no terminal events before the reply finishes');

      releaseProvider();
      for (;;) {
        const { value, done } = await readNext();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }
      received += decoder.decode();

      const { streamed, events } = splitStream(received);
      const final = events.find(event => event.type === 'reply_final');
      assert.ok(final, 'reply_final emitted after the provider completes');
      assert.equal(final.text, 'I think she is kind.');
      assert.equal(streamed, final.text, 'streamed text equals reply_final');
      assert.equal(providerFinished, true);

      const saved = store.messages
        .filter(message => message.role === 'assistant' && message.conversationId === 'conv1')
        .at(-1);
      assert.equal(saved.content, final.text, 'saved reply equals the streamed text');
    });
  } finally {
    releaseProvider();
    await harness.close();
  }
});

test('provider text returned without chunk callbacks is still cleaned and matches reply_final', async () => {
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
  });
  const raw = 'Mira: *She smiles.* I missed you. What would you like to do next?';
  const harness = await openChatHarness({
    store,
    replyHandler: async () => ({ text: raw, provider: 'test', finishReason: 'stop' }),
  });
  try {
    const { value: response } = await withCapturedConsole(() =>
      harness.chat('char', { message: 'Hello there.', conversationId: 'conv1' })
    );
    assert.equal(response.status, 200, response.text);
    const { streamed, events } = splitStream(response.text);
    const final = events.find(event => event.type === 'reply_final');
    assert.ok(final);
    assert.equal(final.text, '*She smiles.* I missed you.');
    assert.equal(streamed, final.text);
    const saved = store.messages
      .filter(message => message.role === 'assistant' && message.conversationId === 'conv1')
      .at(-1);
    assert.equal(saved.content, final.text);
  } finally {
    await harness.close();
  }
});

test('route forwards scheduler telemetry into the content-free reply telemetry log', async () => {
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
  });
  const providerTelemetry = {
    winner: 'NVIDIA #2',
    attempted: ['NVIDIA #1', 'NVIDIA #2'],
    hedged: true,
    ttftMs: 123.4,
    firstVisibleMs: 145.6,
    fallbackCount: 1,
    totalMs: 456.7,
    errors: [],
  };
  const harness = await openChatHarness({
    store,
    replyHandler: async (_messages, onChunk) => {
      onChunk?.('A quiet reply.');
      return {
        text: 'A quiet reply.',
        provider: 'NVIDIA #2',
        finishReason: 'stop',
        telemetry: providerTelemetry,
      };
    },
  });
  const savedTelemetryEnv = process.env.ROLEPLAY_TELEMETRY;
  try {
    delete process.env.ROLEPLAY_TELEMETRY;
    const { value: response, lines } = await withCapturedConsole(() =>
      harness.chat('char', { message: 'Hello there.', conversationId: 'conv1' })
    );
    assert.equal(response.status, 200, response.text);
    const telemetryLine = lines.log.find(line => line.startsWith('[roleplay-telemetry] '));
    assert.ok(telemetryLine, 'reply telemetry logged');
    const record = JSON.parse(telemetryLine.slice('[roleplay-telemetry] '.length));
    assert.equal(record.v, 1);
    assert.equal(record.provider, 'NVIDIA #2');
    assert.deepEqual(record.providerAttempted, ['NVIDIA #1', 'NVIDIA #2']);
    assert.equal(record.providerHedged, true);
    assert.equal(record.providerTtftMs, 123);
    assert.equal(record.providerFirstVisibleMs, 146);
    assert.equal(record.providerFallbackCount, 1);
    assert.equal(record.providerTotalMs, 456);
  } finally {
    if (savedTelemetryEnv === undefined) delete process.env.ROLEPLAY_TELEMETRY;
    else process.env.ROLEPLAY_TELEMETRY = savedTelemetryEnv;
    await harness.close();
  }
});
