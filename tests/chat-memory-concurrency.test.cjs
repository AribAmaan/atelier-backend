// Route-level memory editing, summary-fold reliability, and per-conversation
// concurrency locks. In-memory Prisma-shaped store; no database or paid API.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openChatHarness, createMemoryStore, parseEvents } = require('./helpers/chatHarness.cjs');

// Seeded rows sit before the harness store's auto-incrementing clock
// (2026-01-01T12:00:00Z), so messages created during requests sort after them.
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

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 5));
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

function summaryHistory() {
  // 15 alternating messages (first user, last user) + a new user message gives
  // 16 total in manual mode, so the pre-reply fold covers the first 8 and
  // leaves the recent window of 8 verbatim.
  return Array.from({ length: 15 }, (_, i) => ({
    id: `m${i + 1}`,
    conversationId: 'conv1',
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `Seed message ${i}.`,
    createdAt: t(10 + i),
  }));
}

test('editing after forget succeeds, repositions the summary cursor, keeps the recall cutoff, and reaches the prompt', async () => {
  const store = createMemoryStore({
    conversations: [{
      id: 'conv1',
      title: 'Story',
      memorySummary: 'Old remembered facts.',
      summarizedThrough: 4,
      createdAt: t(1),
      updatedAt: t(2),
    }],
    history: [
      { id: 'u1', conversationId: 'conv1', role: 'user', content: 'First old line.', createdAt: t(10) },
      { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'First reply.', createdAt: t(11) },
      { id: 'u2', conversationId: 'conv1', role: 'user', content: 'Second old line.', createdAt: t(12) },
      { id: 'a2', conversationId: 'conv1', role: 'assistant', content: 'Second reply.', createdAt: t(13) },
    ],
  });
  const harness = await openChatHarness({ store });
  try {
    const forget = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { conversationId: 'conv1', forget: true },
    });
    assert.equal(forget.status, 200);
    // Even if summarizedThrough was equal to totalMessages, forget keeps at
    // least the last exchange (u2, a2) visible to the model while cutting off u1/a1.
    assert.deepEqual(forget.json, { memorySummary: '', summarizedThrough: 2 });
    const conversation = store.conversations.find(c => c.id === 'conv1');
    assert.equal(conversation.recallAfterId, 'a1');
    assert.equal(conversation.recallAfterCreatedAt.getTime(), t(11).getTime());

    const { value: edited } = await withCapturedConsole(() =>
      harness.chat('char', {
        conversationId: 'conv1',
        editMessageId: 'u2',
        editContent: 'Edited second line.',
      })
    );
    assert.equal(edited.status, 200, edited.text);

    // Editing deletes everything after the target and saves the edit.
    assert.equal(store.messages.some(m => m.id === 'a2'), false);
    assert.equal(store.messages.find(m => m.id === 'u2').content, 'Edited second line.');
    const savedReply = store.messages
      .filter(m => m.role === 'assistant' && m.conversationId === 'conv1')
      .at(-1);
    assert.equal(savedReply.content, 'A quiet reply.');

    // Forgotten prefix (u1, a1) stays excluded while the edited message u2 reaches the prompt.
    assert.equal(conversation.summarizedThrough, 2);
    assert.equal(conversation.memorySummary, '');
    assert.equal(conversation.recallAfterId, 'a1');
    assert.equal(conversation.recallAfterCreatedAt.getTime(), t(11).getTime());

    const captured = harness.captured[0].messages;
    assert.ok(captured.some(m => m.role === 'user' && m.content.includes('Edited second line.')));
    assert.equal(captured.some(m => m.content.includes('Second reply.')), false);
    assert.equal(captured.some(m => m.content.includes('Second old line.')), false);
    const final = parseEvents(edited.text).find(event => event.type === 'reply_final');
    assert.ok(final);
    assert.equal(final.text, savedReply.content);
  } finally {
    await harness.close();
  }

  // Without a forget cutoff, editing inside the summarized prefix invalidates
  // the stale summary and re-opens the transcript from the start.
  {
    const store2 = createMemoryStore({
      conversations: [{
        id: 'conv1',
        title: 'Story',
        memorySummary: 'Old summary.',
        summarizedThrough: 4,
        createdAt: t(1),
        updatedAt: t(2),
      }],
      history: [
        { id: 'u1', conversationId: 'conv1', role: 'user', content: 'First old line.', createdAt: t(10) },
        { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'First reply.', createdAt: t(11) },
        { id: 'u2', conversationId: 'conv1', role: 'user', content: 'Second old line.', createdAt: t(12) },
        { id: 'a2', conversationId: 'conv1', role: 'assistant', content: 'Second reply.', createdAt: t(13) },
      ],
    });
    const harness2 = await openChatHarness({ store: store2 });
    try {
      const { value: edited } = await withCapturedConsole(() =>
        harness2.chat('char', {
          conversationId: 'conv1',
          editMessageId: 'u2',
          editContent: 'Edited without forget.',
        })
      );
      assert.equal(edited.status, 200, edited.text);
      const conversation = store2.conversations.find(c => c.id === 'conv1');
      assert.equal(conversation.summarizedThrough, 0);
      assert.equal(conversation.memorySummary, '');
      assert.equal(conversation.recallAfterId, '');
      assert.equal(conversation.recallAfterCreatedAt, null);
      const captured = harness2.captured[0].messages.map(m => m.content).join('\n');
      assert.match(captured, /Edited without forget\./);
      assert.match(captured, /First old line\./);
      assert.doesNotMatch(captured, /Old summary\./);
    } finally {
      await harness2.close();
    }
  }
});

test('deleting a message inside the summarized prefix invalidates the stale summary and rewinds the cursor', async () => {
  const store = createMemoryStore({
    conversations: [{
      id: 'conv1',
      title: 'Story',
      memorySummary: 'Some memory referencing u1.',
      summarizedThrough: 3,
      createdAt: t(1),
      updatedAt: t(2),
    }],
    history: [
      { id: 'u1', conversationId: 'conv1', role: 'user', content: 'Line one.', createdAt: t(10) },
      { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'Reply one.', createdAt: t(11) },
      { id: 'u2', conversationId: 'conv1', role: 'user', content: 'Line two.', createdAt: t(12) },
      { id: 'a2', conversationId: 'conv1', role: 'assistant', content: 'Reply two.', createdAt: t(13) },
    ],
  });
  const harness = await openChatHarness({ store });
  try {
    const removed = await harness.request('/chat/char/messages/u1', { method: 'DELETE' });
    assert.equal(removed.status, 200, removed.text);
    assert.equal(removed.json.ok, true);
    assert.equal(store.messages.some(m => m.id === 'u1'), false);
    const conversation = store.conversations.find(c => c.id === 'conv1');
    // Deleting inside the summarized prefix clears the stale summary and rewinds to 0.
    assert.equal(conversation.summarizedThrough, 0);
    assert.equal(conversation.memorySummary, '');

    // Deleting outside the summarized prefix leaves a fresh summary untouched.
    conversation.memorySummary = 'Fresh summary.';
    conversation.summarizedThrough = 1;
    const removedLater = await harness.request('/chat/char/messages/a2', { method: 'DELETE' });
    assert.equal(removedLater.status, 200, removedLater.text);
    assert.equal(conversation.summarizedThrough, 1);
    assert.equal(conversation.memorySummary, 'Fresh summary.');
  } finally {
    await harness.close();
  }

  // Deleting an already-forgotten message (at/before recallAfter) only decrements
  // the cursor and preserves the newer post-forget summary.
  {
    const forgetStore = createMemoryStore({
      conversations: [{
        id: 'conv1',
        title: 'Story',
        memorySummary: 'Post-forget summary.',
        summarizedThrough: 3,
        recallAfterCreatedAt: t(10),
        recallAfterId: 'u1',
        createdAt: t(1),
        updatedAt: t(2),
      }],
      history: [
        { id: 'u1', conversationId: 'conv1', role: 'user', content: 'Forgotten line.', createdAt: t(10) },
        { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'Kept reply.', createdAt: t(11) },
        { id: 'u2', conversationId: 'conv1', role: 'user', content: 'Post-forget line.', createdAt: t(12) },
        { id: 'a2', conversationId: 'conv1', role: 'assistant', content: 'Post-forget reply.', createdAt: t(13) },
      ],
    });
    const harness2 = await openChatHarness({ store: forgetStore });
    try {
      const removed = await harness2.request('/chat/char/messages/u1', { method: 'DELETE' });
      assert.equal(removed.status, 200, removed.text);
      const conv = forgetStore.conversations.find(c => c.id === 'conv1');
      assert.equal(conv.summarizedThrough, 2);
      assert.equal(conv.memorySummary, 'Post-forget summary.');
    } finally {
      await harness2.close();
    }
  }
});

test('summarization runs in the background after streaming instead of blocking the reply', async () => {
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
    history: summaryHistory(),
  });
  const harness = await openChatHarness({ store });
  const summarizeCalls = [];
  let releaseSummary;
  const summaryGate = new Promise(resolve => { releaseSummary = resolve; });
  harness.providers.summarizeConversation = async (_character, _previous, messages) => {
    summarizeCalls.push(messages);
    await summaryGate;
    return 'Fresh folded memory.';
  };
  try {
    // Reply finishes immediately without waiting for summarization.
    const { value: response } = await withCapturedConsole(() =>
      waitWithTimeout(
        harness.chat('char', { conversationId: 'conv1', message: 'Newest user line.' }),
        2000,
        'streaming reply was blocked by summarization'
      )
    );
    assert.equal(response.status, 200, response.text);
    // All 16 unsummarized messages reached the prompt verbatim while summary was not folded yet.
    const captured = harness.captured[0].messages;
    assert.equal(captured.some(m => m.role === 'user' && m.content === 'Seed message 0.'), true);
    assert.equal(captured.at(-1).content, 'Newest user line.');

    releaseSummary();
    await waitFor(() => store.conversations.find(c => c.id === 'conv1').memorySummary === 'Fresh folded memory.');
    assert.equal(summarizeCalls.length, 1);
    const conversation = store.conversations.find(c => c.id === 'conv1');
    assert.equal(conversation.summarizedThrough, 8);
    assert.equal(conversation.memorySummary, 'Fresh folded memory.');
  } finally {
    releaseSummary();
    await harness.close();
  }
});

test('background post-reply summary retries once after a transient failure without blocking the reply', async () => {
  const savedNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
    history: summaryHistory(),
  });
  const harness = await openChatHarness({ store });
  let attempts = 0;
  harness.providers.summarizeConversation = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('temporary summary outage');
    return 'Recovered memory.';
  };
  try {
    const { value: response, lines } = await withCapturedConsole(async () => {
      const res = await harness.chat('char', { conversationId: 'conv1', message: 'Newest user line.' });
      await waitFor(() => store.conversations.find(c => c.id === 'conv1').memorySummary === 'Recovered memory.');
      return res;
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(attempts, 2);
    assert.ok(lines.error.some(line => line.includes('summarize failed')));
    const conversation = store.conversations.find(c => c.id === 'conv1');
    assert.equal(conversation.summarizedThrough, 8);
    assert.equal(conversation.memorySummary, 'Recovered memory.');
    assert.ok(parseEvents(response.text).some(event => event.type === 'reply_final'));
  } finally {
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    await harness.close();
  }
});

test('repeated background summary failures are logged, keep the cursor unchanged, and still save the reply', async () => {
  const savedNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
    history: summaryHistory(),
  });
  const harness = await openChatHarness({ store });
  let attempts = 0;
  harness.providers.summarizeConversation = async () => {
    attempts += 1;
    throw new Error('summary provider down');
  };
  try {
    const { value: response, lines } = await withCapturedConsole(async (capturedLines) => {
      const res = await harness.chat('char', { conversationId: 'conv1', message: 'Newest user line.' });
      await waitFor(() => capturedLines.error.some(line => line.includes('summarize retry failed')));
      return res;
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(attempts, 2);
    assert.ok(lines.error.some(line => line.includes('summarize failed')));
    assert.ok(lines.error.some(line => line.includes('summarize retry failed')));

    const conversation = store.conversations.find(c => c.id === 'conv1');
    assert.equal(conversation.summarizedThrough, 0);
    assert.equal(conversation.memorySummary, '');

    const joined = harness.captured[0].messages.map(m => m.content).join('\n');
    assert.match(joined, /Seed message 0\./);
    assert.match(joined, /Seed message 14\./);
    assert.match(joined, /Newest user line\./);

    const final = parseEvents(response.text).find(event => event.type === 'reply_final');
    assert.ok(final, 'reply still streamed despite summary failure');
    const saved = store.messages
      .filter(m => m.role === 'assistant' && m.conversationId === 'conv1')
      .at(-1);
    assert.equal(saved.content, final.text);
  } finally {
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    await harness.close();
  }
});

test('per-conversation locks allow different stories concurrently while the same story returns 409', async () => {
  const store = createMemoryStore({
    conversations: [
      { id: 'convA', title: 'Alpha', createdAt: t(1), updatedAt: t(2) },
      { id: 'convB', title: 'Beta', createdAt: t(3), updatedAt: t(4) },
    ],
  });
  const entered = [];
  let signalBothEntered;
  const bothEntered = new Promise(resolve => { signalBothEntered = resolve; });
  let releaseAll;
  const gate = new Promise(resolve => { releaseAll = resolve; });

  const harness = await openChatHarness({
    store,
    replyHandler: async (messages, onChunk) => {
      const userText = [...messages].reverse().find(m => m.role === 'user')?.content ?? '';
      entered.push(userText);
      if (entered.length >= 2) signalBothEntered();
      await gate;
      const text = userText.startsWith('Story A')
        ? 'Reply for A.'
        : userText.startsWith('Story B')
          ? 'Reply for B.'
          : 'Follow-up reply.';
      onChunk?.(text);
      return { text, provider: 'test', finishReason: 'stop' };
    },
  });

  try {
    const pendingA = harness.chat('char', { conversationId: 'convA', message: 'Story A first question.' });
    const pendingB = harness.chat('char', { conversationId: 'convB', message: 'Story B first question.' });
    await waitWithTimeout(
      bothEntered,
      2000,
      'different conversations did not reach the provider concurrently'
    );
    assert.equal(entered.length, 2);
    assert.deepEqual([...entered].sort(), ['Story A first question.', 'Story B first question.']);

    // The same conversation is still locked while its first reply is in flight.
    const { value: busy } = await withCapturedConsole(() =>
      harness.chat('char', { conversationId: 'convA', message: 'Story A second question.' })
    );
    assert.equal(busy.status, 409);
    assert.equal(busy.json.error, 'A reply is still being saved. Try again in a moment.');
    assert.equal(entered.length, 2, 'rejected turn never reached the provider');

    releaseAll();
    const [resultA, resultB] = await Promise.all([pendingA, pendingB]);
    assert.equal(resultA.status, 200, resultA.text);
    assert.equal(resultB.status, 200, resultB.text);

    const savedA = store.messages
      .filter(m => m.role === 'assistant' && m.conversationId === 'convA')
      .at(-1);
    const savedB = store.messages
      .filter(m => m.role === 'assistant' && m.conversationId === 'convB')
      .at(-1);
    assert.equal(savedA.content, 'Reply for A.');
    assert.equal(savedB.content, 'Reply for B.');

    const promptA = harness.captured
      .map(capture => capture.messages.map(m => m.content).join('\n'))
      .find(text => text.includes('Story A first question.'));
    const promptB = harness.captured
      .map(capture => capture.messages.map(m => m.content).join('\n'))
      .find(text => text.includes('Story B first question.'));
    assert.ok(promptA && promptB);
    assert.equal(promptA.includes('Story B'), false);
    assert.equal(promptB.includes('Story A'), false);

    // Once the first reply finishes, the conversation lock is released.
    const { value: followUp } = await withCapturedConsole(() =>
      harness.chat('char', { conversationId: 'convA', message: 'Follow-up after the first reply.' })
    );
    assert.equal(followUp.status, 200, followUp.text);
    assert.equal(entered.length, 3);
  } finally {
    releaseAll();
    await harness.close();
  }
});
