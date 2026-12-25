const test = require('node:test');
const assert = require('node:assert/strict');
const { openChatHarness, createMemoryStore } = require('./helpers/chatHarness.cjs');

// All manually seeded rows sit before the harness store's auto-incrementing
// clock (2026-01-01T12:00:00Z), so messages created during a request sort
// after seeded history.
function t(offsetSeconds) {
  return new Date(Date.UTC(2026, 0, 1, 10, 0, offsetSeconds));
}

test('conversation creation, legacy adoption, and per-thread message isolation', async () => {
  // Fresh character: the first story the user creates becomes the first/default
  // conversation without creating a hidden empty default ahead of it.
  {
    const store = createMemoryStore();
    const harness = await openChatHarness({ store });
    try {
      const created = await harness.request('/chat/char/conversations', {
        method: 'POST',
        body: { title: '  Rainy night  ' },
      });
      assert.equal(created.status, 200);
      assert.equal(created.json.conversation.title, 'Rainy night');
      assert.equal(created.json.conversations.length, 1);
      assert.equal(created.json.conversations[0].id, created.json.conversation.id);
      assert.equal(store.conversations.length, 1);

      const untitled = await harness.request('/chat/char/conversations', { method: 'POST', body: {} });
      assert.equal(untitled.status, 200);
      assert.equal(untitled.json.conversation.title, 'New story');
      assert.equal(untitled.json.conversations.length, 2);

      const longTitle = await harness.request('/chat/char/conversations', {
        method: 'POST',
        body: { title: `  ${'A'.repeat(150)}  ` },
      });
      assert.equal(longTitle.status, 200);
      assert.equal(longTitle.json.conversation.title.length, 120);
    } finally {
      await harness.close();
    }
  }

  // Legacy single-thread data is migrated into a default conversation on first
  // access, then legacy character memory fields are cleared while the
  // character-wide relationship marker survives.
  {
    const store = createMemoryStore({
      character: {
        memorySummary: 'Legacy summary.',
        summarizedThrough: 2,
        recallAfterCreatedAt: t(10),
        recallAfterId: 'm2',
        explicitEverUsed: true,
      },
      history: [
        { id: 'm1', role: 'user', content: 'Legacy hello', createdAt: t(20) },
        { id: 'm2', role: 'assistant', content: 'Legacy reply', createdAt: t(21) },
      ],
    });
    const harness = await openChatHarness({ store });
    try {
      const response = await harness.request('/chat/char');
      assert.equal(response.status, 200);
      assert.equal(response.json.conversation.id.length > 0, true);
      assert.equal(response.json.conversation.memorySummary, 'Legacy summary.');
      assert.equal(response.json.conversation.summarizedThrough, 2);
      assert.equal(response.json.conversation.explicitEverUsed, true);
      assert.equal(response.json.messages.length, 2);
      assert.ok(response.json.messages.every(message => message.conversationId === response.json.conversation.id));
      assert.ok(store.messages.every(message => message.conversationId === response.json.conversation.id));
      assert.equal(store.character.memorySummary, '');
      assert.equal(store.character.summarizedThrough, 0);
      assert.equal(store.character.recallAfterCreatedAt, null);
      assert.equal(store.character.recallAfterId, '');
      assert.equal(store.character.explicitEverUsed, true);
    } finally {
      await harness.close();
    }
  }

  // Two existing threads stay isolated when messages are sent and read.
  {
    const store = createMemoryStore({
      conversations: [
        { id: 'convA', title: 'Story A', createdAt: t(1), updatedAt: t(2) },
        { id: 'convB', title: 'Story B', createdAt: t(3), updatedAt: t(4) },
      ],
      history: [
        { id: 'a1', conversationId: 'convA', role: 'user', content: 'A old user', createdAt: t(10) },
        { id: 'a2', conversationId: 'convA', role: 'assistant', content: 'A old reply', createdAt: t(11) },
        { id: 'b1', conversationId: 'convB', role: 'user', content: 'B old user', createdAt: t(12) },
        { id: 'b2', conversationId: 'convB', role: 'assistant', content: 'B old reply', createdAt: t(13) },
      ],
    });
    const harness = await openChatHarness({ store });
    try {
      const replyA = await harness.chat('char', { message: 'New in A', conversationId: 'convA' });
      assert.equal(replyA.status, 200);
      const replyB = await harness.chat('char', { message: 'New in B', conversationId: 'convB' });
      assert.equal(replyB.status, 200);

      const getA = await harness.request('/chat/char?conversationId=convA');
      assert.equal(getA.status, 200);
      assert.equal(getA.json.conversation.id, 'convA');
      assert.deepEqual(getA.json.messages.map(m => m.content), [
        'A old user', 'A old reply', 'New in A', 'A quiet reply.',
      ]);
      assert.ok(getA.json.messages.every(m => m.conversationId === 'convA'));

      const getB = await harness.request('/chat/char?conversationId=convB');
      assert.equal(getB.status, 200);
      assert.equal(getB.json.conversation.id, 'convB');
      assert.deepEqual(getB.json.messages.map(m => m.content), [
        'B old user', 'B old reply', 'New in B', 'A quiet reply.',
      ]);
      assert.ok(getB.json.messages.every(m => m.conversationId === 'convB'));

      const missing = await harness.request('/chat/char?conversationId=nope');
      assert.equal(missing.status, 404);
      assert.equal(missing.json.error, 'Conversation not found.');
      const badChat = await harness.chat('char', { message: 'hi', conversationId: 'nope' });
      assert.equal(badChat.status, 404);
      assert.equal(badChat.json.error, 'Conversation not found.');
    } finally {
      await harness.close();
    }
  }
});

test('conversation list, rename, ownership, and deletion cleanup', async () => {
  const store = createMemoryStore({
    conversations: [
      { id: 'convA', title: 'Alpha', createdAt: t(1), updatedAt: t(2) },
      { id: 'convB', title: 'Beta', createdAt: t(3), updatedAt: t(4) },
      { id: 'convOther', title: 'Other user', userId: 'other', createdAt: t(5), updatedAt: t(6) },
    ],
    history: [
      { id: 'a1', conversationId: 'convA', role: 'user', content: 'A message', createdAt: t(10) },
      { id: 'b1', conversationId: 'convB', role: 'user', content: 'B message', createdAt: t(11) },
    ],
    pins: [
      { id: 'pinGlobal', conversationId: null, content: 'Global pin' },
      { id: 'pinA', conversationId: 'convA', content: 'A pin' },
      { id: 'pinB', conversationId: 'convB', content: 'B pin' },
    ],
  });
  const harness = await openChatHarness({ store });
  try {
    const list = await harness.request('/chat/char/conversations');
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.conversations.map(c => c.id).sort(), ['convA', 'convB']);

    const patched = await harness.request('/chat/char/conversations/convA', {
      method: 'PATCH',
      body: { title: '  Renamed Alpha  ' },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.conversation.title, 'Renamed Alpha');

    const put = await harness.request('/chat/char/conversations/convA', {
      method: 'PUT',
      body: { memorySummary: '  Curated thread memory  ' },
    });
    assert.equal(put.status, 200);
    assert.equal(put.json.conversation.memorySummary, 'Curated thread memory');

    const emptyTitle = await harness.request('/chat/char/conversations/convA', {
      method: 'PATCH',
      body: { title: '   ' },
    });
    assert.equal(emptyTitle.status, 400);
    assert.equal(emptyTitle.json.error, "Title can't be empty.");
    const badSummary = await harness.request('/chat/char/conversations/convA', {
      method: 'PATCH',
      body: { memorySummary: 42 },
    });
    assert.equal(badSummary.status, 400);
    assert.equal(badSummary.json.error, 'memorySummary must be a string.');
    const nothing = await harness.request('/chat/char/conversations/convA', {
      method: 'PATCH',
      body: {},
    });
    assert.equal(nothing.status, 400);
    assert.equal(nothing.json.error, 'Nothing to update.');

    // Another user's conversation looks missing, not forbidden.
    const foreign = await harness.request('/chat/char/conversations/convOther', {
      method: 'PATCH',
      body: { title: 'Hijack' },
    });
    assert.equal(foreign.status, 404);
    assert.equal(foreign.json.error, 'Conversation not found.');

    // Deleting convA removes only its messages and scoped pins.
    const deleted = await harness.request('/chat/char/conversations/convA', { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.ok, true);
    assert.equal(deleted.json.deletedConversationId, 'convA');
    assert.deepEqual(deleted.json.conversations.map(c => c.id), ['convB']);
    assert.equal(store.messages.some(m => m.conversationId === 'convA'), false);
    assert.equal(store.messages.some(m => m.conversationId === 'convB'), true);
    assert.equal(store.pins.some(p => p.id === 'pinA'), false);
    assert.equal(store.pins.some(p => p.id === 'pinGlobal'), true);
    assert.equal(store.pins.some(p => p.id === 'pinB'), true);
    assert.equal(store.conversations.some(c => c.id === 'convA'), false);

    const missingDelete = await harness.request('/chat/char/conversations/convA', { method: 'DELETE' });
    assert.equal(missingDelete.status, 404);
    assert.equal(missingDelete.json.error, 'Conversation not found.');

    harness.setUserId(null);
    const signedOut = await harness.request('/chat/char/conversations');
    assert.equal(signedOut.status, 401);
    const signedOutDelete = await harness.request('/chat/char/conversations/convB', { method: 'DELETE' });
    assert.equal(signedOutDelete.status, 401);
  } finally {
    await harness.close();
  }
});

test('conversation-scoped memory get, edit, forget, and reset', async () => {
  const store = createMemoryStore({
    character: {
      memorySummary: 'Legacy character memory should not leak',
      summarizedThrough: 7,
    },
    conversations: [
      { id: 'convA', title: 'Alpha', memorySummary: 'A memory', summarizedThrough: 1, createdAt: t(1), updatedAt: t(5) },
      { id: 'convB', title: 'Beta', memorySummary: 'B memory', summarizedThrough: 0, createdAt: t(2), updatedAt: t(4) },
    ],
    history: [
      { id: 'a1', conversationId: 'convA', role: 'user', content: 'A first', createdAt: t(10) },
      { id: 'a2', conversationId: 'convA', role: 'assistant', content: 'A second', createdAt: t(11) },
      { id: 'b1', conversationId: 'convB', role: 'user', content: 'B first', createdAt: t(12) },
      { id: 'b2', conversationId: 'convB', role: 'assistant', content: 'B second', createdAt: t(13) },
    ],
    pins: [
      { id: 'pinGlobal', conversationId: null, content: 'Global', createdAt: t(1) },
      { id: 'pinA', conversationId: 'convA', content: 'A-only', createdAt: t(2) },
      { id: 'pinB', conversationId: 'convB', content: 'B-only', createdAt: t(3) },
    ],
  });
  const harness = await openChatHarness({ store });
  try {
    const memoryA = await harness.request('/chat/char/memory?conversationId=convA');
    assert.equal(memoryA.status, 200);
    assert.equal(memoryA.json.memorySummary, 'A memory');
    assert.equal(memoryA.json.summarizedThrough, 1);
    assert.equal(memoryA.json.totalMessages, 2);
    assert.equal(memoryA.json.conversationId, 'convA');
    assert.deepEqual(memoryA.json.pins.map(p => p.id).sort(), ['pinA', 'pinGlobal']);

    const memoryB = await harness.request('/chat/char/memory?conversationId=convB');
    assert.equal(memoryB.status, 200);
    assert.equal(memoryB.json.memorySummary, 'B memory');
    assert.deepEqual(memoryB.json.pins.map(p => p.id).sort(), ['pinB', 'pinGlobal']);

    // Without an explicit id the most recently active conversation is default.
    const defaultMemory = await harness.request('/chat/char/memory');
    assert.equal(defaultMemory.status, 200);
    assert.equal(defaultMemory.json.conversationId, 'convA');
    assert.equal(defaultMemory.json.memorySummary, 'A memory');

    const edited = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { conversationId: 'convA', memorySummary: '  Updated A  ' },
    });
    assert.equal(edited.status, 200);
    assert.deepEqual(edited.json, { memorySummary: 'Updated A', summarizedThrough: 1 });
    assert.equal(store.conversations.find(c => c.id === 'convA').memorySummary, 'Updated A');
    assert.equal(store.conversations.find(c => c.id === 'convB').memorySummary, 'B memory');
    assert.equal(store.character.memorySummary, 'Legacy character memory should not leak');

    const badMemory = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { conversationId: 'convA', memorySummary: 123 },
    });
    assert.equal(badMemory.status, 400);
    assert.equal(badMemory.json.error, 'memorySummary must be a string.');

    const forget = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { conversationId: 'convA', forget: true },
    });
    assert.equal(forget.status, 200);
    // Forget clears the saved summary and keeps the already-summarized cutoff (1),
    // leaving the unsummarized last reply (a2) visible to the model.
    assert.deepEqual(forget.json, { memorySummary: '', summarizedThrough: 1 });
    const convA = store.conversations.find(c => c.id === 'convA');
    assert.equal(convA.memorySummary, '');
    assert.equal(convA.summarizedThrough, 1);
    assert.equal(convA.recallAfterId, 'a1');
    assert.equal(convA.recallAfterCreatedAt.getTime(), t(10).getTime());
    assert.equal(store.conversations.find(c => c.id === 'convB').memorySummary, 'B memory');

    // Reset one conversation: its messages and scoped pins disappear, its
    // memory resets, but global pins and the other thread survive.
    store.conversations.find(c => c.id === 'convA').memorySummary = 'Reset me';
    const resetA = await harness.request('/chat/char?conversationId=convA', { method: 'DELETE' });
    assert.equal(resetA.status, 200);
    assert.equal(resetA.json.ok, true);
    assert.equal(typeof resetA.json.relationshipLevel, 'number');
    assert.equal(store.messages.some(m => m.conversationId === 'convA'), false);
    assert.equal(store.messages.some(m => m.conversationId === 'convB'), true);
    assert.equal(store.pins.some(p => p.id === 'pinA'), false);
    assert.equal(store.pins.some(p => p.id === 'pinB'), true);
    assert.equal(store.pins.some(p => p.id === 'pinGlobal'), true);
    assert.equal(store.conversations.find(c => c.id === 'convA').memorySummary, '');
    assert.equal(store.conversations.find(c => c.id === 'convA').summarizedThrough, 0);
    assert.equal(store.conversations.find(c => c.id === 'convA').explicitEverUsed, false);
    assert.equal(store.conversations.find(c => c.id === 'convB').memorySummary, 'B memory');

    const missingReset = await harness.request('/chat/char?conversationId=nope', { method: 'DELETE' });
    assert.equal(missingReset.status, 404);
    assert.equal(missingReset.json.error, 'Conversation not found.');

    // Reset with no conversation id wipes every thread, message, pin, and the
    // legacy character fields (original single-chat behavior).
    store.character.memorySummary = 'Legacy should clear';
    const resetAll = await harness.request('/chat/char', { method: 'DELETE' });
    assert.equal(resetAll.status, 200);
    assert.deepEqual(resetAll.json, { ok: true, relationshipLevel: 0 });
    assert.equal(store.messages.length, 0);
    assert.equal(store.pins.length, 0);
    assert.ok(store.conversations.every(c => c.memorySummary === '' && c.summarizedThrough === 0));
    assert.equal(store.character.memorySummary, '');
    assert.equal(store.character.summarizedThrough, 0);
  } finally {
    await harness.close();
  }
});

test('regenerate preserves previous replies as variants and reuses exact matches', async () => {
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
    history: [
      { id: 'u1', conversationId: 'conv1', role: 'user', content: 'Tell me a story.', createdAt: t(10) },
      { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'First reply.', createdAt: t(11) },
    ],
  });
  const replies = ['Second reply.', 'Third reply.', 'First reply.'];
  let replyIndex = 0;
  const harness = await openChatHarness({
    store,
    replyHandler: async (_messages, onChunk) => {
      const text = replies[replyIndex++];
      onChunk?.(text);
      return { text, provider: 'test', finishReason: 'stop' };
    },
  });
  try {
    const second = await harness.chat('char', { regenerate: true, conversationId: 'conv1' });
    assert.equal(second.status, 200);
    let saved = store.messages.find(m => m.id === 'a1');
    assert.equal(saved.content, 'Second reply.');
    assert.deepEqual(JSON.parse(saved.variantsJson), ['First reply.', 'Second reply.']);
    assert.equal(saved.activeVariant, 1);
    // Regeneration must not condition the new reply on the old assistant text.
    const capturedTexts = harness.captured[0].messages.map(m => m.content);
    assert.equal(capturedTexts.includes('First reply.'), false);

    const third = await harness.chat('char', { regenerate: true, conversationId: 'conv1' });
    assert.equal(third.status, 200);
    saved = store.messages.find(m => m.id === 'a1');
    assert.equal(saved.content, 'Third reply.');
    assert.deepEqual(JSON.parse(saved.variantsJson), ['First reply.', 'Second reply.', 'Third reply.']);
    assert.equal(saved.activeVariant, 2);

    // Exact duplicate reuses its existing slot rather than appending.
    const duplicate = await harness.chat('char', { regenerate: true, conversationId: 'conv1' });
    assert.equal(duplicate.status, 200);
    saved = store.messages.find(m => m.id === 'a1');
    assert.equal(saved.content, 'First reply.');
    assert.deepEqual(JSON.parse(saved.variantsJson), ['First reply.', 'Second reply.', 'Third reply.']);
    assert.equal(saved.activeVariant, 0);

    const shown = await harness.request('/chat/char?conversationId=conv1');
    const assistant = shown.json.messages.find(m => m.id === 'a1');
    assert.equal(assistant.content, 'First reply.');
    assert.equal(assistant.activeVariant, 0);
    assert.deepEqual(assistant.variants, ['First reply.', 'Second reply.', 'Third reply.']);
  } finally {
    await harness.close();
  }

  // Retrying a turn whose last message is still the user's creates a reply
  // without duplicating the user message.
  {
    const retryStore = createMemoryStore({
      conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
      history: [
        { id: 'u1', conversationId: 'conv1', role: 'user', content: 'Are you there?', createdAt: t(10) },
      ],
    });
    const harness = await openChatHarness({
      store: retryStore,
      replyHandler: async (_messages, onChunk) => {
        const text = 'Recovered reply.';
        onChunk?.(text);
        return { text, provider: 'test', finishReason: 'stop' };
      },
    });
    try {
      const response = await harness.chat('char', { regenerate: true, conversationId: 'conv1' });
      assert.equal(response.status, 200);
      assert.equal(retryStore.messages.filter(m => m.role === 'user').length, 1);
      const assistant = retryStore.messages.find(m => m.role === 'assistant');
      assert.equal(assistant.content, 'Recovered reply.');
      assert.equal(assistant.conversationId, 'conv1');
    } finally {
      await harness.close();
    }
  }

  // Regenerating an empty conversation is a clear 400.
  {
    const emptyStore = createMemoryStore();
    const harness = await openChatHarness({ store: emptyStore });
    try {
      const response = await harness.chat('char', { regenerate: true });
      assert.equal(response.status, 400);
      assert.equal(response.json.error, 'Nothing to regenerate yet.');
    } finally {
      await harness.close();
    }
  }
});

test('swipe cycles through variants and edit appends or reuses assistant variants', async () => {
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
    history: [
      { id: 'u1', conversationId: 'conv1', role: 'user', content: 'User line', createdAt: t(10) },
      {
        id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'A',
        variantsJson: JSON.stringify(['A', 'B', 'C']), activeVariant: 0, createdAt: t(11),
      },
      { id: 'single', conversationId: 'conv1', role: 'assistant', content: 'Only one', createdAt: t(12) },
    ],
  });
  const harness = await openChatHarness({ store });
  try {
    const next1 = await harness.request('/chat/char/messages/a1/swipe', { method: 'POST', body: {} });
    assert.equal(next1.status, 200);
    assert.equal(next1.json.activeVariant, 1);
    assert.equal(next1.json.message.content, 'B');
    assert.deepEqual(next1.json.variants, ['A', 'B', 'C']);

    const next2 = await harness.request('/chat/char/messages/a1/swipe', { method: 'POST', body: { direction: 'next' } });
    assert.equal(next2.json.activeVariant, 2);
    assert.equal(next2.json.message.content, 'C');

    const wrap = await harness.request('/chat/char/messages/a1/swipe', { method: 'POST', body: { direction: 'right' } });
    assert.equal(wrap.json.activeVariant, 0);
    assert.equal(wrap.json.message.content, 'A');

    const prevWrap = await harness.request('/chat/char/messages/a1/swipe', { method: 'POST', body: { direction: 'prev' } });
    assert.equal(prevWrap.json.activeVariant, 2);
    assert.equal(prevWrap.json.message.content, 'C');

    const byIndex = await harness.request('/chat/char/messages/a1/swipe', { method: 'POST', body: { index: '1' } });
    assert.equal(byIndex.json.activeVariant, 1);
    assert.equal(byIndex.json.message.content, 'B');

    const byVariantIndex = await harness.request('/chat/char/messages/a1/swipe', { method: 'POST', body: { variantIndex: 0 } });
    assert.equal(byVariantIndex.json.activeVariant, 0);
    assert.equal(byVariantIndex.json.message.content, 'A');
    assert.equal(store.messages.find(m => m.id === 'a1').content, 'A');

    const outOfRange = await harness.request('/chat/char/messages/a1/swipe', { method: 'POST', body: { index: 3 } });
    assert.equal(outOfRange.status, 400);
    assert.equal(outOfRange.json.error, "That version doesn't exist.");
    const negative = await harness.request('/chat/char/messages/a1/swipe', { method: 'POST', body: { index: -1 } });
    assert.equal(negative.status, 400);
    const stringOutOfRange = await harness.request('/chat/char/messages/a1/swipe', { method: 'POST', body: { activeVariant: '9' } });
    assert.equal(stringOutOfRange.status, 400);

    const noVariants = await harness.request('/chat/char/messages/single/swipe', { method: 'POST', body: {} });
    assert.equal(noVariants.status, 400);
    assert.equal(noVariants.json.error, 'There are no other versions to swipe to.');
    const missing = await harness.request('/chat/char/messages/missing/swipe', { method: 'POST', body: {} });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, 'Message not found.');

    // Editing an assistant reply appends a new variant and switches to it.
    const edited = await harness.request('/chat/char/messages/a1', {
      method: 'PATCH',
      body: { content: '  Edited reply  ' },
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.json.message.content, 'Edited reply');
    assert.equal(edited.json.activeVariant, 3);
    assert.deepEqual(edited.json.variants, ['A', 'B', 'C', 'Edited reply']);

    // Saving the same active text is idempotent.
    const same = await harness.request('/chat/char/messages/a1', {
      method: 'PUT',
      body: { content: 'Edited reply' },
    });
    assert.equal(same.status, 200);
    assert.equal(same.json.activeVariant, 3);
    assert.deepEqual(same.json.variants, ['A', 'B', 'C', 'Edited reply']);

    // Editing back to an existing variant reuses its slot.
    const reuse = await harness.request('/chat/char/messages/a1/edit', {
      method: 'POST',
      body: { text: 'B' },
    });
    assert.equal(reuse.status, 200);
    assert.equal(reuse.json.activeVariant, 1);
    assert.equal(reuse.json.message.content, 'B');
    assert.deepEqual(reuse.json.variants, ['A', 'B', 'C', 'Edited reply']);

    // A genuinely new edit appends after the existing list.
    const appended = await harness.request('/chat/char/messages/a1/edit', {
      method: 'POST',
      body: { content: 'Brand new wording' },
    });
    assert.equal(appended.status, 200);
    assert.equal(appended.json.activeVariant, 4);
    assert.deepEqual(appended.json.variants, ['A', 'B', 'C', 'Edited reply', 'Brand new wording']);
    const stored = store.messages.find(m => m.id === 'a1');
    assert.equal(stored.content, 'Brand new wording');
    assert.equal(stored.activeVariant, 4);

    const rejectUser = await harness.request('/chat/char/messages/u1', {
      method: 'PATCH',
      body: { content: 'Rewriting the user' },
    });
    assert.equal(rejectUser.status, 400);
    assert.equal(rejectUser.json.error, 'Only replies can be edited here.');
    const empty = await harness.request('/chat/char/messages/a1', {
      method: 'PATCH',
      body: { content: '   ' },
    });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, "Message can't be empty.");
    const missingEdit = await harness.request('/chat/char/messages/missing', {
      method: 'PATCH',
      body: { content: 'Hi' },
    });
    assert.equal(missingEdit.status, 404);
    assert.equal(missingEdit.json.error, 'Message not found.');

    harness.setUserId(null);
    const signedOut = await harness.request('/chat/char/messages/a1/swipe', { method: 'POST', body: {} });
    assert.equal(signedOut.status, 401);
    const signedOutEdit = await harness.request('/chat/char/messages/a1', { method: 'PATCH', body: { content: 'Hi' } });
    assert.equal(signedOutEdit.status, 401);
  } finally {
    await harness.close();
  }
});

test('pinned memories CRUD is scoped by character, user, and conversation and injected into prompts', async () => {
  const store = createMemoryStore({
    conversations: [
      { id: 'conv1', title: 'One', createdAt: t(1), updatedAt: t(2) },
      { id: 'conv2', title: 'Two', createdAt: t(3), updatedAt: t(4) },
    ],
  });
  const harness = await openChatHarness({ store });
  try {
    const globalPin = await harness.request('/chat/char/memory/pins', {
      method: 'POST',
      body: { content: '  Loves rain  ', category: 'preference' },
    });
    assert.equal(globalPin.status, 200);
    assert.equal(globalPin.json.pin.content, 'Loves rain');
    assert.equal(globalPin.json.pin.category, 'preference');
    assert.equal(globalPin.json.pin.conversationId, null);
    assert.equal(globalPin.json.pin.characterId, 'char');
    assert.equal(globalPin.json.pin.userId, 'owner');

    const conv1Pin = await harness.request('/chat/char/memory/pins', {
      method: 'POST',
      body: { content: 'Only in story one', conversationId: 'conv1' },
    });
    assert.equal(conv1Pin.status, 200);
    assert.equal(conv1Pin.json.pin.conversationId, 'conv1');
    assert.equal(conv1Pin.json.pin.category, 'fact');

    const conv2Pin = await harness.request('/chat/char/memory/pins', {
      method: 'POST',
      body: { content: 'Only in story two', category: '   ', conversationId: 'conv2' },
    });
    assert.equal(conv2Pin.status, 200);
    assert.equal(conv2Pin.json.pin.category, 'fact');

    const secondGlobal = await harness.request('/chat/char/memory/pins', {
      method: 'POST',
      body: { content: 'Global boundary' },
    });
    assert.equal(secondGlobal.status, 200);

    const allPins = await harness.request('/chat/char/memory/pins');
    assert.equal(allPins.status, 200);
    assert.deepEqual(
      allPins.json.pins.map(p => p.content).sort(),
      ['Global boundary', 'Loves rain', 'Only in story one', 'Only in story two']
    );
    const scoped1 = await harness.request('/chat/char/memory/pins?conversationId=conv1');
    assert.deepEqual(scoped1.json.pins.map(p => p.content).sort(), ['Global boundary', 'Loves rain', 'Only in story one']);
    const scoped2 = await harness.request('/chat/char/memory/pins?conversationId=conv2');
    assert.deepEqual(scoped2.json.pins.map(p => p.content).sort(), ['Global boundary', 'Loves rain', 'Only in story two']);

    const memory1 = await harness.request('/chat/char/memory?conversationId=conv1');
    assert.deepEqual(memory1.json.pins.map(p => p.content).sort(), ['Global boundary', 'Loves rain', 'Only in story one']);

    // Validation and scoping failures.
    for (const bad of [{}, { content: '   ' }, { content: 123 }, { content: null }]) {
      const response = await harness.request('/chat/char/memory/pins', { method: 'POST', body: bad });
      assert.equal(response.status, 400);
      assert.equal(response.json.error, "Pin content can't be empty.");
    }
    const badConversation = await harness.request('/chat/char/memory/pins', {
      method: 'POST',
      body: { content: 'Nope', conversationId: 42 },
    });
    assert.equal(badConversation.status, 400);
    assert.equal(badConversation.json.error, 'conversationId must be a string or null.');
    const missingConversation = await harness.request('/chat/char/memory/pins', {
      method: 'POST',
      body: { content: 'Nope', conversationId: 'missing' },
    });
    assert.equal(missingConversation.status, 404);
    assert.equal(missingConversation.json.error, 'Conversation not found.');
    const missingScopedList = await harness.request('/chat/char/memory/pins?conversationId=missing');
    assert.equal(missingScopedList.status, 404);

    const longPin = await harness.request('/chat/char/memory/pins', {
      method: 'POST',
      body: { content: 'p'.repeat(2100) },
    });
    assert.equal(longPin.status, 200);
    assert.equal(longPin.json.pin.content.length, 2000);

    // Update content, category, and scope; then clear scope back to global.
    const pinId = conv1Pin.json.pin.id;
    const updated = await harness.request(`/chat/char/memory/pins/${pinId}`, {
      method: 'PATCH',
      body: { content: '  Updated pin  ', category: '  boundary  ', conversationId: 'conv2' },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.pin.content, 'Updated pin');
    assert.equal(updated.json.pin.category, 'boundary');
    assert.equal(updated.json.pin.conversationId, 'conv2');

    const clearedScope = await harness.request(`/chat/char/memory/pins/${pinId}`, {
      method: 'PUT',
      body: { conversationId: null, category: '  ' },
    });
    assert.equal(clearedScope.status, 200);
    assert.equal(clearedScope.json.pin.conversationId, null);
    assert.equal(clearedScope.json.pin.category, 'fact');

    const emptyUpdateContent = await harness.request(`/chat/char/memory/pins/${pinId}`, {
      method: 'PATCH',
      body: { content: '   ' },
    });
    assert.equal(emptyUpdateContent.status, 400);
    assert.equal(emptyUpdateContent.json.error, "Pin content can't be empty.");
    const badUpdateConversation = await harness.request(`/chat/char/memory/pins/${pinId}`, {
      method: 'PATCH',
      body: { conversationId: 5 },
    });
    assert.equal(badUpdateConversation.status, 400);
    const missingUpdateConversation = await harness.request(`/chat/char/memory/pins/${pinId}`, {
      method: 'PATCH',
      body: { conversationId: 'missing' },
    });
    assert.equal(missingUpdateConversation.status, 404);
    const nothingToUpdate = await harness.request(`/chat/char/memory/pins/${pinId}`, {
      method: 'PATCH',
      body: {},
    });
    assert.equal(nothingToUpdate.status, 400);
    assert.equal(nothingToUpdate.json.error, 'Nothing to update.');
    const missingPin = await harness.request('/chat/char/memory/pins/nope', {
      method: 'PATCH',
      body: { content: 'Nope' },
    });
    assert.equal(missingPin.status, 404);
    assert.equal(missingPin.json.error, 'Memory not found.');

    const deleted = await harness.request(`/chat/char/memory/pins/${pinId}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json, { ok: true });
    assert.equal(store.pins.some(p => p.id === pinId), false);
    const deletedAgain = await harness.request(`/chat/char/memory/pins/${pinId}`, { method: 'DELETE' });
    assert.equal(deletedAgain.status, 404);
    assert.equal(deletedAgain.json.error, 'Memory not found.');

    harness.setUserId(null);
    assert.equal((await harness.request('/chat/char/memory/pins')).status, 401);
    assert.equal((await harness.request('/chat/char/memory/pins', { method: 'POST', body: { content: 'x' } })).status, 401);
    assert.equal((await harness.request(`/chat/char/memory/pins/${globalPin.json.pin.id}`, { method: 'PATCH', body: { content: 'x' } })).status, 401);
    assert.equal((await harness.request(`/chat/char/memory/pins/${globalPin.json.pin.id}`, { method: 'DELETE' })).status, 401);
    harness.setUserId('other');
    const foreignPins = await harness.request('/chat/char/memory/pins');
    assert.equal(foreignPins.status, 404);
    assert.equal(foreignPins.json.error, 'Character not found.');
  } finally {
    await harness.close();
  }

  // Prompt injection scopes pins to the active conversation plus globals.
  {
    const promptStore = createMemoryStore({
      conversations: [
        { id: 'conv1', title: 'One', createdAt: t(1), updatedAt: t(2) },
        { id: 'conv2', title: 'Two', createdAt: t(3), updatedAt: t(4) },
        { id: 'conv3', title: 'Three', createdAt: t(5), updatedAt: t(6) },
      ],
      pins: [
        { id: 'g1', conversationId: null, content: 'Global fact for every story', createdAt: t(1) },
        { id: 'p1', conversationId: 'conv1', content: 'Story one private pin', createdAt: t(2) },
        { id: 'p2', conversationId: 'conv2', content: 'Story two private pin', createdAt: t(3) },
      ],
    });
    const harness = await openChatHarness({ store: promptStore });
    try {
      await harness.chat('char', { message: 'Hello in one.', conversationId: 'conv1' });
      let system = harness.captured[0].messages[0].content;
      assert.match(system, /Global fact for every story/);
      assert.match(system, /Story one private pin/);
      assert.doesNotMatch(system, /Story two private pin/);

      await harness.chat('char', { message: 'Hello in two.', conversationId: 'conv2' });
      system = harness.captured[1].messages[0].content;
      assert.match(system, /Global fact for every story/);
      assert.match(system, /Story two private pin/);
      assert.doesNotMatch(system, /Story one private pin/);

      await harness.chat('char', { message: 'Hello in three.', conversationId: 'conv3' });
      system = harness.captured[2].messages[0].content;
      assert.match(system, /Global fact for every story/);
      assert.doesNotMatch(system, /Story one private pin/);
      assert.doesNotMatch(system, /Story two private pin/);
    } finally {
      await harness.close();
    }
  }
});

test('legacy fallback works when conversation and pinned-memory models are unavailable', async () => {
  const store = createMemoryStore({
    noConversationModel: true,
    noPinModel: true,
    character: {
      memorySummary: 'Legacy memory.',
      summarizedThrough: 1,
      recallAfterCreatedAt: t(5),
      recallAfterId: 'm1',
    },
    history: [
      { id: 'm1', role: 'user', content: 'Old legacy message', createdAt: t(10) },
      { id: 'm2', role: 'assistant', content: 'Old legacy reply', createdAt: t(11) },
    ],
  });
  const harness = await openChatHarness({ store });
  try {
    const chat = await harness.request('/chat/char');
    assert.equal(chat.status, 200);
    assert.equal(chat.json.conversation, null);
    assert.deepEqual(chat.json.conversations, []);
    assert.equal(chat.json.messages.length, 2);
    assert.ok(chat.json.messages.every(m => m.conversationId === null));

    const list = await harness.request('/chat/char/conversations');
    assert.equal(list.status, 200);
    assert.deepEqual(list.json, { conversations: [] });
    const create = await harness.request('/chat/char/conversations', { method: 'POST', body: { title: 'Nope' } });
    assert.equal(create.status, 503);
    assert.match(create.json.error, /Stories aren't available right now/);

    const memory = await harness.request('/chat/char/memory');
    assert.equal(memory.status, 200);
    assert.equal(memory.json.memorySummary, 'Legacy memory.');
    assert.equal(memory.json.summarizedThrough, 1);
    assert.equal(memory.json.totalMessages, 2);
    assert.equal(memory.json.conversationId, null);
    assert.deepEqual(memory.json.pins, []);

    const pins = await harness.request('/chat/char/memory/pins');
    assert.equal(pins.status, 200);
    assert.deepEqual(pins.json, { pins: [] });
    const pinCreate = await harness.request('/chat/char/memory/pins', { method: 'POST', body: { content: 'Nope' } });
    assert.equal(pinCreate.status, 503);
    assert.match(pinCreate.json.error, /Pinned memories aren't available right now/);

    const sent = await harness.chat('char', { message: 'Legacy chat continues.' });
    assert.equal(sent.status, 200);
    const saved = store.messages[store.messages.length - 1];
    assert.equal(saved.conversationId, null);
    assert.match(harness.captured[0].messages[0].content, /Legacy memory\./);

    const edited = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { memorySummary: '  Updated legacy memory  ' },
    });
    assert.equal(edited.status, 200);
    assert.deepEqual(edited.json, { memorySummary: 'Updated legacy memory', summarizedThrough: 1 });
    assert.equal(store.character.memorySummary, 'Updated legacy memory');

    const forget = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { forget: true },
    });
    assert.equal(forget.status, 200);
    assert.deepEqual(forget.json, { memorySummary: '', summarizedThrough: 1 });
    assert.equal(store.character.memorySummary, '');
    assert.equal(store.character.recallAfterId, 'm1');

    const reset = await harness.request('/chat/char', { method: 'DELETE' });
    assert.equal(reset.status, 200);
    assert.deepEqual(reset.json, { ok: true, relationshipLevel: 0 });
    assert.equal(store.messages.length, 0);
  } finally {
    await harness.close();
  }
});
