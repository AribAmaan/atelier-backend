const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');
const {
  replaceModules,
  createMemoryStore,
  openChatHarness,
  parseEvents,
} = require('./helpers/chatHarness.cjs');

function t(offsetSeconds) {
  return new Date(Date.UTC(2026, 0, 1, 10, 0, offsetSeconds));
}

function p(offsetSeconds) {
  return new Date(Date.UTC(2026, 0, 1, 9, 0, offsetSeconds));
}

async function openAuthHarness(options = {}) {
  const store = options.store ?? createMemoryStore();
  let currentUserId = options.userId === undefined ? 'owner' : options.userId;
  const authPath = path.resolve(__dirname, '../dist/lib/auth');
  const dbPath = path.resolve(__dirname, '../dist/lib/db');
  const ratePath = path.resolve(__dirname, '../dist/lib/rateLimit');
  const routerPath = require.resolve(path.resolve(__dirname, '../dist/routes/auth'));
  const restore = replaceModules([
    [dbPath, { prisma: store.prisma }],
    [authPath, {
      getCurrentUserId: async () => currentUserId,
      hashPassword: async () => 'hash',
      verifyPassword: async () => false,
      createSessionToken: async () => 'token',
      setSessionCookie: () => {},
      clearSessionCookie: () => {},
    }],
    [ratePath, {
      checkRateLimit: () => ({ limited: false, retryAfterSeconds: 0 }),
      getClientIp: () => '127.0.0.1',
    }],
  ]);
  delete require.cache[routerPath];
  const app = express();
  app.use(express.json());
  app.use('/auth', require(routerPath).default);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    store,
    request: async (routePath, { method = 'GET', body } = {}) => {
      const response = await fetch(`${origin}${routePath}`, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let json;
      try { json = JSON.parse(text); } catch { /* non-json */ }
      return { status: response.status, text, json };
    },
    setUserId: id => { currentUserId = id; },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      delete require.cache[routerPath];
      restore();
    },
  };
}

const characterBase = {
  name: 'Asha',
  personality: 'Warm and observant.',
  backstory: 'Keeps a small bookshop.',
  greeting: '*She looks up from a novel.* Hello.',
};

async function openCharactersHarness(options = {}) {
  const store = options.store ?? createMemoryStore();
  let currentUserId = options.userId === undefined ? 'owner' : options.userId;
  let rateLimitResult = options.rateLimitResult ?? { limited: false, retryAfterSeconds: 0 };
  let availableProviders = options.availableProviders ?? [{ id: 'groq', label: 'Groq' }];
  let draftHandler = options.draftHandler ?? (async () => ({ name: 'Draft' }));

  const routerPath = require.resolve(path.resolve(__dirname, '../dist/routes/characters'));
  const restore = replaceModules([
    [path.resolve(__dirname, '../dist/lib/db'), { prisma: store.prisma }],
    [path.resolve(__dirname, '../dist/lib/auth'), { getCurrentUserId: async () => currentUserId }],
    [path.resolve(__dirname, '../dist/lib/rateLimit'), {
      checkRateLimit: () => (typeof rateLimitResult === 'function' ? rateLimitResult() : rateLimitResult),
      getClientIp: () => '127.0.0.1',
    }],
    [path.resolve(__dirname, '../dist/lib/providers'), {
      listAvailableProviders: async () => availableProviders,
      draftCharacterWithFallback: async (idea, allowExplicit) => draftHandler(idea, allowExplicit),
    }],
  ]);
  delete require.cache[routerPath];
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/characters', require(routerPath).default);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err?.message ?? String(err) }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;

  return {
    store,
    request: async (routePath, { method = 'GET', body } = {}) => {
      const response = await fetch(`${origin}${routePath}`, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let json;
      try { json = JSON.parse(text); } catch { /* non-json */ }
      return { status: response.status, headers: response.headers, text, json };
    },
    setUserId: id => { currentUserId = id; },
    setRateLimit: next => { rateLimitResult = next; },
    setAvailableProviders: list => { availableProviders = list; },
    setDraftHandler: handler => { draftHandler = handler; },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      delete require.cache[routerPath];
      restore();
    },
  };
}

// ---------------------------------------------------------------------------
// Auth personaBio alias
// ---------------------------------------------------------------------------

test('personaBio alias mirrors personaDetails and maps onto it on update', async () => {
  const store = createMemoryStore({
    user: {
      personaName: 'Aarav',
      personaDetails: 'Loves old films.',
    },
  });
  const harness = await openAuthHarness({ store });
  try {
    const fetched = await harness.request('/auth/me');
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json.user.personaDetails, 'Loves old films.');
    assert.equal(fetched.json.user.personaBio, 'Loves old films.');

    const updated = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaBio: '  Short bio.  ' },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.user.personaBio, 'Short bio.');
    assert.equal(updated.json.user.personaDetails, 'Short bio.');
    assert.equal(store.user.personaDetails, 'Short bio.');

    // Partial update preserves the stored bio.
    const partial = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaName: '  Dev  ' },
    });
    assert.equal(partial.status, 200);
    assert.equal(partial.json.user.personaName, 'Dev');
    assert.equal(partial.json.user.personaBio, 'Short bio.');
    assert.equal(partial.json.user.personaDetails, 'Short bio.');

    // personaDetails wins when both are supplied.
    const both = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaBio: 'Short alias', personaDetails: '  Longer details  ' },
    });
    assert.equal(both.status, 200);
    assert.equal(both.json.user.personaDetails, 'Longer details');
    assert.equal(both.json.user.personaBio, 'Longer details');

    // Blank strings and null clear the bio for GET and PUT alike.
    const clearedBlank = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaBio: '   ' },
    });
    assert.equal(clearedBlank.status, 200);
    assert.equal(clearedBlank.json.user.personaDetails, null);
    assert.equal(clearedBlank.json.user.personaBio, null);
    assert.equal(store.user.personaDetails, null);

    await harness.request('/auth/me', { method: 'PUT', body: { personaBio: 'Again' } });
    const clearedNull = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaBio: null },
    });
    assert.equal(clearedNull.status, 200);
    assert.equal(clearedNull.json.user.personaBio, null);
    assert.equal(clearedNull.json.user.personaDetails, null);

    store.user.personaDetails = null;
    const nullBio = await harness.request('/auth/me');
    assert.equal(nullBio.status, 200);
    assert.equal(nullBio.json.user.personaBio, null);
  } finally {
    await harness.close();
  }
});

test('personaBio validation guards type and length without saving invalid updates', async () => {
  const store = createMemoryStore();
  const harness = await openAuthHarness({ store });
  try {
    for (const bad of [123, true, {}, ['x']]) {
      const response = await harness.request('/auth/me', {
        method: 'PUT',
        body: { personaName: 'ShouldNotSave', personaBio: bad },
      });
      assert.equal(response.status, 400, `personaBio rejects ${JSON.stringify(bad)}`);
      assert.equal(response.json.error, 'Persona profile fields must be text.');
    }
    assert.equal(store.user.personaName, null);

    const tooLong = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaBio: 'x'.repeat(601) },
    });
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.json.error, 'That persona field must be 600 characters or fewer.');
    assert.equal(store.user.personaDetails, null);

    const atLimit = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaBio: ` ${'b'.repeat(600)} ` },
    });
    assert.equal(atLimit.status, 200);
    assert.equal(atLimit.json.user.personaBio.length, 600);
    assert.equal(atLimit.json.user.personaDetails, atLimit.json.user.personaBio);
    assert.equal(store.user.personaDetails.length, 600);

    const detailsTooLong = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaDetails: 'd'.repeat(2001) },
    });
    assert.equal(detailsTooLong.status, 400);
    assert.equal(detailsTooLong.json.error, 'That persona field must be 2000 characters or fewer.');
    assert.equal(store.user.personaDetails, atLimit.json.user.personaDetails);

    const detailsAtLimit = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaDetails: 'd'.repeat(2000) },
    });
    assert.equal(detailsAtLimit.status, 200);
    assert.equal(detailsAtLimit.json.user.personaDetails.length, 2000);
    assert.equal(detailsAtLimit.json.user.personaBio.length, 2000);

    harness.setUserId(null);
    const signedOut = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaBio: 'Nope' },
    });
    assert.equal(signedOut.status, 401);
    assert.equal(signedOut.json.error, 'Not signed in.');
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// Character `voice` alias
// ---------------------------------------------------------------------------

test('voice alias maps Groq names, catalog ids, and keeps strict voiceId validation', async () => {
  const store = createMemoryStore();
  const harness = await openCharactersHarness({ store });
  try {
    const byName = await harness.request('/characters', {
      method: 'POST',
      body: { ...characterBase, name: 'By Name', voice: '  HaNnAh  ' },
    });
    assert.equal(byName.status, 200);
    assert.equal(byName.json.character.voiceId, 'groq-hannah');
    assert.equal(byName.json.character.voice, 'hannah');
    const characterId = byName.json.character.id;

    const byCatalog = await harness.request('/characters', {
      method: 'POST',
      body: { ...characterBase, name: 'By Catalog', voice: 'elevenlabs-sarah' },
    });
    assert.equal(byCatalog.status, 200);
    assert.equal(byCatalog.json.character.voiceId, 'elevenlabs-sarah');
    assert.equal(byCatalog.json.character.voice, '');

    const voiceIdWins = await harness.request('/characters', {
      method: 'POST',
      body: { ...characterBase, name: 'Voice Id Wins', voiceId: 'openai-nova', voice: 'hannah' },
    });
    assert.equal(voiceIdWins.status, 200);
    assert.equal(voiceIdWins.json.character.voiceId, 'openai-nova');
    assert.equal(voiceIdWins.json.character.voice, '');

    const blankVoice = await harness.request('/characters', {
      method: 'POST',
      body: { ...characterBase, name: 'Blank Voice', voice: '   ' },
    });
    assert.equal(blankVoice.status, 200);
    assert.equal(blankVoice.json.character.voiceId, null);
    assert.equal(blankVoice.json.character.voice, '');

    const nullVoice = await harness.request('/characters', {
      method: 'POST',
      body: { ...characterBase, name: 'Null Voice', voice: null },
    });
    assert.equal(nullVoice.status, 200);
    assert.equal(nullVoice.json.character.voiceId, null);
    assert.equal(nullVoice.json.character.voice, '');

    const beforeInvalid = store.characters.length;
    for (const invalid of ['not-a-real-voice', 'openai-bogus', 'groq-nope']) {
      const rejected = await harness.request('/characters', {
        method: 'POST',
        body: { ...characterBase, name: 'Bad Voice', voice: invalid },
      });
      assert.equal(rejected.status, 400, invalid);
      assert.equal(rejected.json.error, "That voice isn't available. Choose one from GET /api/characters/voices.");
    }
    assert.equal(store.characters.length, beforeInvalid, 'rejected creates must not persist');

    const strictHannah = await harness.request('/characters', {
      method: 'POST',
      body: { ...characterBase, name: 'Strict Voice', voiceId: 'hannah' },
    });
    assert.equal(strictHannah.status, 400);
    assert.equal(strictHannah.json.error, "That voice isn't available. Choose one from GET /api/characters/voices.");

    for (const bad of [42, true, {}, ['hannah']]) {
      const rejected = await harness.request('/characters', {
        method: 'POST',
        body: { ...characterBase, name: 'Typed Voice', voice: bad },
      });
      assert.equal(rejected.status, 400, `voice rejects ${JSON.stringify(bad)}`);
      assert.equal(rejected.json.error, 'voice must be a catalog voice id or Groq voice name, or null.');
    }

    const setTroy = await harness.request(`/characters/${characterId}`, {
      method: 'PUT',
      body: { voice: 'Troy' },
    });
    assert.equal(setTroy.status, 200);
    assert.equal(setTroy.json.character.voiceId, 'groq-troy');
    assert.equal(setTroy.json.character.voice, 'troy');

    const setCatalog = await harness.request(`/characters/${characterId}`, {
      method: 'PUT',
      body: { voice: 'elevenlabs-sarah' },
    });
    assert.equal(setCatalog.status, 200);
    assert.equal(setCatalog.json.character.voiceId, 'elevenlabs-sarah');
    assert.equal(setCatalog.json.character.voice, '');

    const clearNull = await harness.request(`/characters/${characterId}`, {
      method: 'PUT',
      body: { voice: null },
    });
    assert.equal(clearNull.status, 200);
    assert.equal(clearNull.json.character.voiceId, null);
    assert.equal(clearNull.json.character.voice, '');

    await harness.request(`/characters/${characterId}`, { method: 'PUT', body: { voice: 'hannah' } });
    const clearBlank = await harness.request(`/characters/${characterId}`, {
      method: 'PUT',
      body: { voice: '   ' },
    });
    assert.equal(clearBlank.status, 200);
    assert.equal(clearBlank.json.character.voiceId, null);
    assert.equal(clearBlank.json.character.voice, '');

    const invalidUpdate = await harness.request(`/characters/${characterId}`, {
      method: 'PUT',
      body: { voice: 'bogus' },
    });
    assert.equal(invalidUpdate.status, 400);
    assert.equal(invalidUpdate.json.error, "That voice isn't available. Choose one from GET /api/characters/voices.");
    assert.equal(store.characters.find(c => c.id === characterId).voiceId, null);

    const nonStringUpdate = await harness.request(`/characters/${characterId}`, {
      method: 'PUT',
      body: { voice: 42 },
    });
    assert.equal(nonStringUpdate.status, 400);
    assert.equal(nonStringUpdate.json.error, 'voice must be a catalog voice id or Groq voice name, or null.');

    const strictUpdate = await harness.request(`/characters/${characterId}`, {
      method: 'PUT',
      body: { voiceId: 'hannah', voice: 'troy' },
    });
    assert.equal(strictUpdate.status, 400);
    assert.equal(strictUpdate.json.error, "That voice isn't available. Choose one from GET /api/characters/voices.");
    assert.equal(store.characters.find(c => c.id === characterId).voiceId, null);

    const setDiana = await harness.request(`/characters/${characterId}`, {
      method: 'PUT',
      body: { voice: 'diana' },
    });
    assert.equal(setDiana.status, 200);
    assert.equal(setDiana.json.character.voiceId, 'groq-diana');
    assert.equal(setDiana.json.character.voice, 'diana');

    const preserved = await harness.request(`/characters/${characterId}`, {
      method: 'PUT',
      body: { tagline: 'Updated tagline' },
    });
    assert.equal(preserved.status, 200);
    assert.equal(preserved.json.character.tagline, 'Updated tagline');
    assert.equal(preserved.json.character.voiceId, 'groq-diana');
    assert.equal(preserved.json.character.voice, 'diana');

    const imported = await harness.request('/characters/import', {
      method: 'POST',
      body: {
        characters: [
          { ...characterBase, name: 'Imported Troy', voice: 'troy' },
          { ...characterBase, name: 'Imported Bad', voice: 'bogus' },
          { ...characterBase, name: 'Imported Catalog', voice: 'elevenlabs-sarah' },
        ],
      },
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.json.imported, 2);
    assert.deepEqual(
      imported.json.characters.map(c => ({ name: c.name, voiceId: c.voiceId, voice: c.voice })),
      [
        { name: 'Imported Troy', voiceId: 'groq-troy', voice: 'troy' },
        { name: 'Imported Catalog', voiceId: 'elevenlabs-sarah', voice: '' },
      ]
    );
    assert.equal(imported.json.errors.length, 1);
    assert.equal(imported.json.errors[0].index, 1);
    assert.equal(imported.json.errors[0].name, 'Imported Bad');
    assert.equal(imported.json.errors[0].error, "That voice isn't available. Choose one from GET /api/characters/voices.");
  } finally {
    await harness.close();
  }
});

test('voice alias is exposed on list, get, discover, and remix responses', async () => {
  const baseTime = Date.UTC(2026, 0, 1, 8, 0, 0);
  const store = createMemoryStore({
    character: { voiceId: 'groq-hannah' },
    characters: [
      {
        id: 'pubGroq', name: 'Public Groq', ownerId: 'other', isPublic: true, isHidden: false, isExplicit: false,
        voiceId: 'groq-austin', createdAt: new Date(baseTime + 3000),
      },
      {
        id: 'pubCatalog', name: 'Public Catalog', ownerId: 'other', isPublic: true, isHidden: false, isExplicit: false,
        voiceId: 'elevenlabs-sarah', createdAt: new Date(baseTime + 2000),
      },
    ],
  });
  const harness = await openCharactersHarness({ store });
  try {
    const list = await harness.request('/characters');
    assert.equal(list.status, 200);
    const owned = list.json.characters.find(c => c.id === 'char');
    assert.equal(owned.voiceId, 'groq-hannah');
    assert.equal(owned.voice, 'hannah');

    const single = await harness.request('/characters/char');
    assert.equal(single.status, 200);
    assert.equal(single.json.character.voiceId, 'groq-hannah');
    assert.equal(single.json.character.voice, 'hannah');

    const discover = await harness.request('/characters/discover');
    assert.equal(discover.status, 200);
    assert.deepEqual(
      discover.json.characters.map(c => ({ id: c.id, voice: c.voice })).sort((a, b) => a.id.localeCompare(b.id)),
      [
        { id: 'pubCatalog', voice: '' },
        { id: 'pubGroq', voice: 'austin' },
      ]
    );

    const remix = await harness.request('/characters/pubGroq/remix', { method: 'POST' });
    assert.equal(remix.status, 200);
    assert.equal(remix.json.character.voiceId, 'groq-austin');
    assert.equal(remix.json.character.voice, 'austin');
    assert.equal(remix.json.character.remixOfId, 'pubGroq');
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// Saved chats aliases over conversation threads
// ---------------------------------------------------------------------------

test('saved chats aliases create a fresh active thread without stacking empty chats', async () => {
  const store = createMemoryStore();
  const harness = await openChatHarness({ store });
  try {
    const empty = await harness.request('/chat/char/chats');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json, { chats: [] });

    const first = await harness.request('/chat/char/chats', { method: 'POST' });
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, { ok: true });
    assert.equal(store.conversations.length, 1);
    const firstId = store.conversations[0].id;

    // Creating again while the active chat is still empty does not stack another.
    const repeat = await harness.request('/chat/char/chats', { method: 'POST' });
    assert.equal(repeat.status, 200);
    assert.deepEqual(repeat.json, { ok: true });
    assert.equal(store.conversations.length, 1);

    const reply = await harness.chat('char', { message: '  Hello   there\nfriend  ' });
    assert.equal(reply.status, 200);
    const activeAfterMessage = await harness.request('/chat/char');
    assert.equal(activeAfterMessage.status, 200);
    assert.equal(activeAfterMessage.json.conversation.id, firstId);
    assert.equal(activeAfterMessage.json.messages.length, 2);
    assert.equal(activeAfterMessage.json.messages[0].content, 'Hello   there\nfriend');

    const second = await harness.request('/chat/char/chats', { method: 'POST' });
    assert.equal(second.status, 200);
    assert.deepEqual(second.json, { ok: true });
    assert.equal(store.conversations.length, 2);
    const secondId = store.conversations.find(c => c.id !== firstId).id;

    const listed = await harness.request('/chat/char/chats');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json.chats.map(c => c.id), [firstId]);
    assert.deepEqual(listed.json.chats[0], {
      id: firstId,
      title: 'Hello there friend',
      messageCount: 2,
      createdAt: new Date(store.conversations.find(c => c.id === firstId).createdAt).toISOString(),
    });

    const active = await harness.request('/chat/char');
    assert.equal(active.status, 200);
    assert.equal(active.json.conversation.id, secondId);
    assert.equal(active.json.conversation.title, 'New story');
    assert.deepEqual(active.json.messages, []);
  } finally {
    await harness.close();
  }
});

test('saved chats list parked threads, derive titles, open, delete, and stay scoped', async () => {
  const longTitleSource = `  ${'Long   title\nword '.repeat(8)}  `;
  const store = createMemoryStore({
    characters: [
      { id: 'char2', name: 'Second', ownerId: 'owner' },
    ],
    conversations: [
      { id: 'convActive', title: 'Active story', createdAt: t(1), updatedAt: t(10) },
      { id: 'convParked1', title: 'Custom Title', createdAt: t(2), updatedAt: t(9) },
      { id: 'convParked2', title: 'New story', createdAt: t(3), updatedAt: t(8) },
      { id: 'convNoUser', title: 'New story', createdAt: t(4), updatedAt: t(7) },
      { id: 'convEmpty', title: 'Empty', createdAt: t(5), updatedAt: t(6) },
      { id: 'convOtherUser', title: 'Other user', userId: 'other', createdAt: t(6), updatedAt: t(11) },
      { id: 'convOtherChar', title: 'Other character', characterId: 'char2', createdAt: t(7), updatedAt: t(12) },
    ],
    history: [
      { id: 'act1', conversationId: 'convActive', role: 'user', content: 'Active user', createdAt: t(20) },
      { id: 'act2', conversationId: 'convActive', role: 'assistant', content: 'Active reply', createdAt: t(21) },
      { id: 'p1u1', conversationId: 'convParked1', role: 'user', content: 'Title from first user', createdAt: t(22) },
      { id: 'p1a1', conversationId: 'convParked1', role: 'assistant', content: 'Reply', createdAt: t(23) },
      { id: 'p1u2', conversationId: 'convParked1', role: 'user', content: 'Later message', createdAt: t(24) },
      { id: 'p2a0', conversationId: 'convParked2', role: 'assistant', content: 'Assistant first', createdAt: t(25) },
      { id: 'p2u1', conversationId: 'convParked2', role: 'user', content: longTitleSource, createdAt: t(26) },
      { id: 'p2a1', conversationId: 'convParked2', role: 'assistant', content: 'Long reply', createdAt: t(27) },
      { id: 'nu1', conversationId: 'convNoUser', role: 'assistant', content: 'Only assistant', createdAt: t(28) },
      { id: 'ou1', conversationId: 'convOtherUser', userId: 'other', role: 'user', content: 'Other user message', createdAt: t(29) },
      { id: 'oc1', conversationId: 'convOtherChar', characterId: 'char2', role: 'user', content: 'Other char message', createdAt: t(30) },
    ],
    pins: [
      { id: 'pinGlobal', conversationId: null, content: 'Global pin' },
      { id: 'pinParked2', conversationId: 'convParked2', content: 'Parked 2 pin' },
      { id: 'pinOtherUser', conversationId: 'convParked2', userId: 'other', content: 'Other user pin' },
      { id: 'pinOtherChar', conversationId: 'convParked2', characterId: 'char2', content: 'Other char pin' },
      { id: 'pinActive', conversationId: 'convActive', content: 'Active pin' },
    ],
  });
  const expectedTitle = longTitleSource.replace(/\s+/g, ' ').trim().slice(0, 60);
  assert.equal(expectedTitle.length, 60);
  const harness = await openChatHarness({ store });
  try {
    const listed = await harness.request('/chat/char/chats');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json.chats.map(c => c.id), ['convParked1', 'convParked2', 'convNoUser']);
    const [parked1, parked2, noUser] = listed.json.chats;
    assert.equal(parked1.title, 'Custom Title');
    assert.equal(parked1.messageCount, 3);
    assert.equal(parked1.createdAt, t(2).toISOString());
    assert.equal(parked2.title, expectedTitle);
    assert.equal(parked2.messageCount, 3);
    assert.equal(parked2.createdAt, t(3).toISOString());
    assert.equal(noUser.title, 'New story');
    assert.equal(noUser.messageCount, 1);
    assert.equal(noUser.createdAt, t(4).toISOString());
    // The most recently updated thread is active, so it is not listed as parked.
    assert.equal(listed.json.chats.some(c => c.id === 'convActive'), false);

    const beforeOpen = store.conversations.find(c => c.id === 'convParked1').updatedAt.getTime();
    const opened = await harness.request('/chat/char/chats/convParked1/open', { method: 'POST' });
    assert.equal(opened.status, 200);
    assert.deepEqual(opened.json, { ok: true });
    assert.ok(store.conversations.find(c => c.id === 'convParked1').updatedAt.getTime() > beforeOpen);

    const activeNow = await harness.request('/chat/char');
    assert.equal(activeNow.status, 200);
    assert.equal(activeNow.json.conversation.id, 'convParked1');

    const listedAfterOpen = await harness.request('/chat/char/chats');
    assert.equal(listedAfterOpen.status, 200);
    assert.deepEqual(listedAfterOpen.json.chats.map(c => c.id), ['convActive', 'convParked2', 'convNoUser']);
    assert.equal(listedAfterOpen.json.chats[0].title, 'Active story');
    assert.equal(listedAfterOpen.json.chats[0].messageCount, 2);

    const missingOpen = await harness.request('/chat/char/chats/missing/open', { method: 'POST' });
    assert.equal(missingOpen.status, 404);
    assert.equal(missingOpen.json.error, 'Saved chat not found.');

    const deleted = await harness.request('/chat/char/chats/convParked2', { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json, { ok: true });
    assert.equal(store.conversations.some(c => c.id === 'convParked2'), false);
    assert.equal(store.messages.some(m => m.conversationId === 'convParked2' && m.characterId === 'char' && m.userId === 'owner'), false);
    assert.equal(store.messages.some(m => m.id === 'p1u1'), true);
    assert.deepEqual(store.pins.map(pin => pin.id).sort(), ['pinActive', 'pinGlobal', 'pinOtherChar', 'pinOtherUser']);
    assert.equal(store.conversations.some(c => c.id === 'convOtherUser'), true);
    assert.equal(store.conversations.some(c => c.id === 'convOtherChar'), true);
    assert.equal(store.messages.some(m => m.id === 'ou1'), true);
    assert.equal(store.messages.some(m => m.id === 'oc1'), true);

    // Deleting the same saved chat again is idempotent and removes nothing else.
    const messagesAfterDelete = store.messages.length;
    const pinsAfterDelete = store.pins.length;
    const conversationsAfterDelete = store.conversations.length;
    const deletedAgain = await harness.request('/chat/char/chats/convParked2', { method: 'DELETE' });
    assert.equal(deletedAgain.status, 200);
    assert.deepEqual(deletedAgain.json, { ok: true });
    assert.equal(store.messages.length, messagesAfterDelete);
    assert.equal(store.pins.length, pinsAfterDelete);
    assert.equal(store.conversations.length, conversationsAfterDelete);

    const listedAfterDelete = await harness.request('/chat/char/chats');
    assert.equal(listedAfterDelete.status, 200);
    assert.deepEqual(listedAfterDelete.json.chats.map(c => c.id), ['convActive', 'convNoUser']);

    harness.setUserId(null);
    for (const [method, routePath] of [
      ['GET', '/chat/char/chats'],
      ['POST', '/chat/char/chats'],
      ['POST', '/chat/char/chats/convActive/open'],
      ['DELETE', '/chat/char/chats/convActive'],
    ]) {
      const response = await harness.request(routePath, { method });
      assert.equal(response.status, 401, `${method} ${routePath}`);
      assert.equal(response.json.error, 'Not signed in.');
    }

    harness.setUserId('other');
    const foreignList = await harness.request('/chat/char/chats');
    assert.equal(foreignList.status, 404);
    assert.equal(foreignList.json.error, 'Character not found.');
    const foreignDelete = await harness.request('/chat/char/chats/convActive', { method: 'DELETE' });
    assert.equal(foreignDelete.status, 404);
    assert.equal(foreignDelete.json.error, 'Character not found.');
    assert.equal(store.conversations.some(c => c.id === 'convActive'), true);

    harness.setUserId('owner');
    const missingCharacter = await harness.request('/chat/nope/chats');
    assert.equal(missingCharacter.status, 404);
    assert.equal(missingCharacter.json.error, 'Character not found.');
  } finally {
    await harness.close();
  }
});

test('saved chats POST migrates legacy history into a parked default thread', async () => {
  const store = createMemoryStore({
    character: {
      memorySummary: 'Legacy summary.',
      summarizedThrough: 2,
      recallAfterCreatedAt: t(10),
      recallAfterId: 'm2',
      explicitEverUsed: true,
    },
    history: [
      { id: 'm1', role: 'user', content: '  Legacy   hello\nthere  ', createdAt: t(20) },
      { id: 'm2', role: 'assistant', content: 'Legacy reply', createdAt: t(21) },
    ],
  });
  const harness = await openChatHarness({ store });
  try {
    const created = await harness.request('/chat/char/chats', { method: 'POST' });
    assert.equal(created.status, 200);
    assert.deepEqual(created.json, { ok: true });
    assert.equal(store.conversations.length, 2);

    const active = await harness.request('/chat/char');
    assert.equal(active.status, 200);
    assert.deepEqual(active.json.messages, []);
    const freshId = active.json.conversation.id;

    const legacy = store.conversations.find(c => c.id !== freshId);
    assert.ok(legacy, 'legacy thread preserved');
    assert.equal(legacy.memorySummary, 'Legacy summary.');
    assert.equal(legacy.summarizedThrough, 2);
    assert.equal(legacy.explicitEverUsed, true);
    assert.ok(store.messages.every(message => message.conversationId === legacy.id));
    assert.equal(store.character.memorySummary, '');
    assert.equal(store.character.summarizedThrough, 0);
    assert.equal(store.character.recallAfterCreatedAt, null);
    assert.equal(store.character.recallAfterId, '');
    assert.equal(store.character.explicitEverUsed, true);

    const listed = await harness.request('/chat/char/chats');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json.chats, [{
      id: legacy.id,
      title: 'Legacy hello there',
      messageCount: 2,
      createdAt: new Date(legacy.createdAt).toISOString(),
    }]);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// Memory pinnedFacts compatibility
// ---------------------------------------------------------------------------

test('memory GET exposes scoped pinnedFacts', async () => {
  const store = createMemoryStore({
    conversations: [
      { id: 'conv1', title: 'One', memorySummary: 'Conv one summary', summarizedThrough: 1, createdAt: t(1), updatedAt: t(5) },
      { id: 'conv2', title: 'Two', memorySummary: 'Conv two summary', summarizedThrough: 0, createdAt: t(2), updatedAt: t(3) },
    ],
    history: [
      { id: 'u1', conversationId: 'conv1', role: 'user', content: 'hi', createdAt: t(10) },
      { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'hello', createdAt: t(11) },
    ],
    pins: [
      { id: 'pinGlobal', conversationId: null, content: 'Global fact', createdAt: p(1) },
      { id: 'pinConv1', conversationId: 'conv1', content: 'Conv one fact', createdAt: p(2) },
      { id: 'pinConv2', conversationId: 'conv2', content: 'Conv two fact', createdAt: p(3) },
    ],
  });
  const harness = await openChatHarness({ store });
  try {
    const active = await harness.request('/chat/char/memory');
    assert.equal(active.status, 200);
    assert.equal(active.json.conversationId, 'conv1');
    assert.equal(active.json.memorySummary, 'Conv one summary');
    assert.equal(active.json.summarizedThrough, 1);
    assert.equal(active.json.totalMessages, 2);
    assert.deepEqual(active.json.pins.map(pin => pin.id), ['pinGlobal', 'pinConv1']);
    assert.deepEqual(active.json.pinnedFacts, ['Global fact', 'Conv one fact']);

    const scoped = await harness.request('/chat/char/memory?conversationId=conv2');
    assert.equal(scoped.status, 200);
    assert.equal(scoped.json.conversationId, 'conv2');
    assert.equal(scoped.json.memorySummary, 'Conv two summary');
    assert.equal(scoped.json.totalMessages, 0);
    assert.deepEqual(scoped.json.pins.map(pin => pin.id), ['pinGlobal', 'pinConv2']);
    assert.deepEqual(scoped.json.pinnedFacts, ['Global fact', 'Conv two fact']);
  } finally {
    await harness.close();
  }
});

test('memory PUT preserves character-wide pin scope, allows >15 pins and >200-char pins, and preserves summary behavior', async () => {
  const store = createMemoryStore({
    conversations: [
      { id: 'conv1', title: 'One', memorySummary: 'Existing summary.', summarizedThrough: 1, createdAt: t(1), updatedAt: t(5) },
      { id: 'conv2', title: 'Two', memorySummary: 'Second summary.', summarizedThrough: 0, createdAt: t(2), updatedAt: t(3) },
    ],
    pins: [
      { id: 'pinGlobal', conversationId: null, content: 'Global old', category: 'preference', createdAt: p(1) },
      { id: 'pinConv1', conversationId: 'conv1', content: 'Conv1 old', createdAt: p(2) },
      { id: 'pinConv2', conversationId: 'conv2', content: 'Conv2 keep', createdAt: p(3) },
    ],
  });
  const harness = await openChatHarness({ store });
  try {
    const longFact = 'L'.repeat(450);
    const rawFacts = [
      'Global old',
      '  Likes chai and rain  ',
      42,
      '   ',
      longFact,
      ...Array.from({ length: 20 }, (_, i) => `Fact ${i + 1}`),
    ];
    const expectedFacts = [
      'Global old',
      'Likes chai and rain',
      longFact,
      ...Array.from({ length: 20 }, (_, i) => `Fact ${i + 1}`),
    ];

    const pinsOnlyUpdate = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { pinnedFacts: rawFacts },
    });
    assert.equal(pinsOnlyUpdate.status, 200);
    assert.deepEqual(pinsOnlyUpdate.json, {
      memorySummary: 'Existing summary.',
      summarizedThrough: 1,
      pinnedFacts: expectedFacts,
    });

    // Existing character-wide pin stays character-wide (conversationId: null) and keeps its category!
    const keptGlobal = store.pins.find(pin => pin.id === 'pinGlobal');
    assert.ok(keptGlobal, 'character-wide pin preserved');
    assert.equal(keptGlobal.conversationId, null);
    assert.equal(keptGlobal.category, 'preference');
    assert.equal(store.pins.some(pin => pin.id === 'pinConv1'), false);
    assert.equal(store.pins.some(pin => pin.id === 'pinConv2'), true);

    // All 23 pins (including the 450-char pin) are retained without 15-pin / 200-char truncation.
    const afterPins = await harness.request('/chat/char/memory');
    assert.equal(afterPins.status, 200);
    assert.equal(afterPins.json.pins.length, 23);
    assert.deepEqual(afterPins.json.pinnedFacts, expectedFacts);

    // Character-wide pin is still visible in conv2!
    const conv2Memory = await harness.request('/chat/char/memory?conversationId=conv2');
    assert.equal(conv2Memory.status, 200);
    assert.ok(conv2Memory.json.pinnedFacts.includes('Global old'));
    assert.ok(conv2Memory.json.pinnedFacts.includes('Conv2 keep'));

    const combined = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: {
        memorySummary: '  New summary  ',
        pinnedFacts: ['  Fresh one ', 'Fresh two', '', 5],
      },
    });
    assert.equal(combined.status, 200);
    assert.deepEqual(combined.json, {
      memorySummary: 'New summary',
      summarizedThrough: 1,
      pinnedFacts: ['Fresh one', 'Fresh two'],
    });
    assert.equal(store.conversations.find(c => c.id === 'conv1').memorySummary, 'New summary');
    assert.deepEqual(
      store.pins.filter(pin => pin.conversationId === 'conv1').map(pin => pin.content),
      ['Fresh one', 'Fresh two']
    );
    assert.equal(store.pins.some(pin => pin.id === 'pinConv2'), true);

    const pinsOnlyClear = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { pinnedFacts: [] },
    });
    assert.equal(pinsOnlyClear.status, 200);
    assert.deepEqual(pinsOnlyClear.json, {
      memorySummary: 'New summary',
      summarizedThrough: 1,
      pinnedFacts: [],
    });
    assert.equal(store.conversations.find(c => c.id === 'conv1').memorySummary, 'New summary');
    assert.equal(store.pins.filter(pin => pin.conversationId === 'conv1').length, 0);
    assert.equal(store.pins.some(pin => pin.id === 'pinConv2'), true);

    const summaryOnly = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { memorySummary: 'Only summary' },
    });
    assert.equal(summaryOnly.status, 200);
    assert.deepEqual(summaryOnly.json, {
      memorySummary: 'Only summary',
      summarizedThrough: 1,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(summaryOnly.json, 'pinnedFacts'), false);
    assert.equal(store.pins.some(pin => pin.id === 'pinConv2'), true);
  } finally {
    await harness.close();
  }
});

test('memory PUT rejects invalid pinnedFacts and unavailable pin storage', async () => {
  {
    const store = createMemoryStore({
      conversations: [
        { id: 'conv1', title: 'One', memorySummary: 'Keep me', summarizedThrough: 1, createdAt: t(1), updatedAt: t(2) },
      ],
      pins: [
        { id: 'pinGlobal', conversationId: null, content: 'Keep pin', createdAt: p(1) },
        { id: 'pinConv1', conversationId: 'conv1', content: 'Keep conv pin', createdAt: p(2) },
      ],
    });
    const harness = await openChatHarness({ store });
    try {
      for (const bad of [null, 'not-an-array', 5, {}, true]) {
        const response = await harness.request('/chat/char/memory', {
          method: 'PUT',
          body: { pinnedFacts: bad },
        });
        assert.equal(response.status, 400, `rejects ${JSON.stringify(bad)}`);
        assert.equal(response.json.error, 'pinnedFacts must be an array.');
      }
      assert.equal(store.conversations.find(c => c.id === 'conv1').memorySummary, 'Keep me');
      assert.deepEqual(store.pins.map(pin => pin.id), ['pinGlobal', 'pinConv1']);
    } finally {
      await harness.close();
    }
  }

  {
    const store = createMemoryStore({
      conversations: [
        { id: 'conv1', title: 'One', memorySummary: 'Keep me', summarizedThrough: 1, createdAt: t(1), updatedAt: t(2) },
      ],
      noPinModel: true,
    });
    const harness = await openChatHarness({ store });
    try {
      const response = await harness.request('/chat/char/memory', {
        method: 'PUT',
        body: { pinnedFacts: ['A fact'] },
      });
      assert.equal(response.status, 503);
      assert.equal(response.json.error, "Pinned memories aren't available right now. Please try again shortly.");
      assert.equal(store.conversations.find(c => c.id === 'conv1').memorySummary, 'Keep me');
    } finally {
      await harness.close();
    }
  }
});

test('memory forget clears the right pin scopes', async () => {
  const store = createMemoryStore({
    conversations: [
      { id: 'conv1', title: 'One', memorySummary: 'Memory one', summarizedThrough: 0, createdAt: t(1), updatedAt: t(5) },
      { id: 'conv2', title: 'Two', memorySummary: 'Memory two', summarizedThrough: 0, createdAt: t(2), updatedAt: t(3) },
      { id: 'conv3', title: 'Three', memorySummary: 'Memory three', summarizedThrough: 0, createdAt: t(3), updatedAt: t(2) },
    ],
    history: [
      { id: 'u1', conversationId: 'conv1', role: 'user', content: 'one', createdAt: t(10) },
      { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'reply one', createdAt: t(11) },
      { id: 'u2', conversationId: 'conv2', role: 'user', content: 'two', createdAt: t(12) },
      { id: 'a2', conversationId: 'conv2', role: 'assistant', content: 'reply two', createdAt: t(13) },
      { id: 'u2b', conversationId: 'conv2', role: 'user', content: 'two again', createdAt: t(14) },
      { id: 'u3', conversationId: 'conv3', role: 'user', content: 'three', createdAt: t(15) },
    ],
    pins: [
      { id: 'pinGlobal', conversationId: null, content: 'Global' },
      { id: 'pinConv1', conversationId: 'conv1', content: 'One' },
      { id: 'pinConv2', conversationId: 'conv2', content: 'Two' },
      { id: 'pinConv3', conversationId: 'conv3', content: 'Three' },
      { id: 'pinOtherUser', conversationId: 'conv1', userId: 'other', content: 'Other' },
    ],
  });
  const harness = await openChatHarness({ store });
  try {
    const forgetTwo = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { forget: true, conversationId: 'conv2' },
    });
    assert.equal(forgetTwo.status, 200);
    assert.deepEqual(forgetTwo.json, { memorySummary: '', summarizedThrough: 0 });
    assert.equal(store.conversations.find(c => c.id === 'conv2').memorySummary, '');
    assert.equal(store.conversations.find(c => c.id === 'conv2').summarizedThrough, 0);
    assert.equal(store.conversations.find(c => c.id === 'conv1').memorySummary, 'Memory one');
    assert.equal(store.conversations.find(c => c.id === 'conv3').memorySummary, 'Memory three');
    assert.equal(store.pins.some(pin => pin.id === 'pinConv2'), false);
    assert.deepEqual(
      store.pins.map(pin => pin.id).sort(),
      ['pinConv1', 'pinConv3', 'pinGlobal', 'pinOtherUser']
    );

    const forgetActive = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { forget: true },
    });
    assert.equal(forgetActive.status, 200);
    assert.deepEqual(forgetActive.json, { memorySummary: '', summarizedThrough: 0 });
    assert.equal(store.conversations.find(c => c.id === 'conv1').memorySummary, '');
    assert.equal(store.conversations.find(c => c.id === 'conv1').summarizedThrough, 0);
    assert.equal(store.conversations.find(c => c.id === 'conv3').memorySummary, 'Memory three');
    assert.deepEqual(store.pins.map(pin => pin.id).sort(), ['pinConv3', 'pinOtherUser']);
  } finally {
    await harness.close();
  }

  // Legacy single-thread (no Conversation model) forget clears only global pins
  // and preserves the unsummarized last reply while keeping the summarized cursor.
  {
    const store = createMemoryStore({
      character: { memorySummary: 'Legacy summary', summarizedThrough: 1 },
      history: [
        { id: 'm1', role: 'user', content: 'hi', createdAt: t(10) },
        { id: 'm2', role: 'assistant', content: 'hello', createdAt: t(11) },
      ],
      pins: [
        { id: 'pinGlobal', conversationId: null, content: 'Global' },
        { id: 'pinThread', conversationId: 'convX', content: 'Thread pin' },
      ],
      noConversationModel: true,
    });
    const harness = await openChatHarness({ store });
    try {
      const forget = await harness.request('/chat/char/memory', {
        method: 'PUT',
        body: { forget: true },
      });
      assert.equal(forget.status, 200);
      assert.deepEqual(forget.json, { memorySummary: '', summarizedThrough: 1 });
      assert.equal(store.character.memorySummary, '');
      assert.equal(store.character.summarizedThrough, 1);
      assert.deepEqual(store.pins.map(pin => pin.id), ['pinThread']);
    } finally {
      await harness.close();
    }
  }
});

// ---------------------------------------------------------------------------
// Message variants compatibility
// ---------------------------------------------------------------------------

test('message variants support variant switching, appending, reuse, swipe fields, and errors', async () => {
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
    const shown = await harness.request('/chat/char?conversationId=conv1');
    assert.equal(shown.status, 200);
    const initialById = Object.fromEntries(shown.json.messages.map(m => [m.id, m]));
    assert.equal(initialById.a1.variantCount, 3);
    assert.equal(initialById.a1.activeVariant, 0);
    assert.deepEqual(initialById.a1.variants, ['A', 'B', 'C']);
    assert.equal(initialById.single.variantCount, 1);
    assert.equal(initialById.u1.variantCount, 1);

    const picked = await harness.request('/chat/char/messages/a1', {
      method: 'PUT',
      body: { variant: 2 },
    });
    assert.equal(picked.status, 200);
    assert.equal(picked.json.ok, true);
    assert.equal(picked.json.id, 'a1');
    assert.equal(picked.json.content, 'C');
    assert.equal(picked.json.activeVariant, 2);
    assert.equal(picked.json.variantCount, 3);
    assert.deepEqual(picked.json.variants, ['A', 'B', 'C']);
    assert.equal(picked.json.message.id, 'a1');
    assert.equal(picked.json.message.content, 'C');
    assert.equal(picked.json.message.activeVariant, 2);
    assert.equal(picked.json.message.variantCount, 3);
    let saved = store.messages.find(m => m.id === 'a1');
    assert.equal(saved.content, 'C');
    assert.equal(saved.activeVariant, 2);
    assert.deepEqual(JSON.parse(saved.variantsJson), ['A', 'B', 'C']);

    const pickedString = await harness.request('/chat/char/messages/a1', {
      method: 'PUT',
      body: { variant: '1' },
    });
    assert.equal(pickedString.status, 200);
    assert.equal(pickedString.json.id, 'a1');
    assert.equal(pickedString.json.content, 'B');
    assert.equal(pickedString.json.activeVariant, 1);
    assert.equal(pickedString.json.variantCount, 3);
    saved = store.messages.find(m => m.id === 'a1');
    assert.equal(saved.content, 'B');
    assert.equal(saved.activeVariant, 1);

    for (const bad of [3, -1, 1.5, 'abc', '  ', null]) {
      const response = await harness.request('/chat/char/messages/a1', {
        method: 'PUT',
        body: { variant: bad },
      });
      assert.equal(response.status, 400, `rejects ${JSON.stringify(bad)}`);
      assert.equal(response.json.error, "That version doesn't exist.");
    }
    saved = store.messages.find(m => m.id === 'a1');
    assert.equal(saved.content, 'B');
    assert.equal(saved.activeVariant, 1);

    const singleOutOfRange = await harness.request('/chat/char/messages/single', {
      method: 'PUT',
      body: { variant: 1 },
    });
    assert.equal(singleOutOfRange.status, 400);
    assert.equal(singleOutOfRange.json.error, "That version doesn't exist.");

    const userEdit = await harness.request('/chat/char/messages/u1', {
      method: 'PUT',
      body: { content: 'Changed' },
    });
    assert.equal(userEdit.status, 400);
    assert.equal(userEdit.json.error, 'Only replies can be edited here.');

    const missing = await harness.request('/chat/char/messages/missing', {
      method: 'PUT',
      body: { content: 'Changed' },
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, 'Message not found.');

    const appended = await harness.request('/chat/char/messages/a1', {
      method: 'PUT',
      body: { content: '  D  ' },
    });
    assert.equal(appended.status, 200);
    assert.equal(appended.json.id, 'a1');
    assert.equal(appended.json.content, 'D');
    assert.equal(appended.json.activeVariant, 3);
    assert.equal(appended.json.variantCount, 4);
    assert.deepEqual(appended.json.variants, ['A', 'B', 'C', 'D']);
    assert.equal(appended.json.message.id, 'a1');
    assert.equal(appended.json.message.content, 'D');
    assert.equal(appended.json.message.variantCount, 4);
    saved = store.messages.find(m => m.id === 'a1');
    assert.equal(saved.content, 'D');
    assert.equal(saved.activeVariant, 3);
    assert.deepEqual(JSON.parse(saved.variantsJson), ['A', 'B', 'C', 'D']);

    const reused = await harness.request('/chat/char/messages/a1', {
      method: 'PUT',
      body: { content: 'A' },
    });
    assert.equal(reused.status, 200);
    assert.equal(reused.json.id, 'a1');
    assert.equal(reused.json.content, 'A');
    assert.equal(reused.json.activeVariant, 0);
    assert.equal(reused.json.variantCount, 4);
    assert.deepEqual(reused.json.variants, ['A', 'B', 'C', 'D']);
    saved = store.messages.find(m => m.id === 'a1');
    assert.equal(saved.content, 'A');
    assert.equal(saved.activeVariant, 0);
    assert.deepEqual(JSON.parse(saved.variantsJson), ['A', 'B', 'C', 'D']);

    const emptyEdit = await harness.request('/chat/char/messages/a1', {
      method: 'PUT',
      body: { content: '   ' },
    });
    assert.equal(emptyEdit.status, 400);
    assert.equal(emptyEdit.json.error, "Message can't be empty.");

    const swiped = await harness.request('/chat/char/messages/a1/swipe', {
      method: 'POST',
      body: {},
    });
    assert.equal(swiped.status, 200);
    assert.equal(swiped.json.id, 'a1');
    assert.equal(swiped.json.content, 'B');
    assert.equal(swiped.json.activeVariant, 1);
    assert.equal(swiped.json.variantCount, 4);
    assert.equal(swiped.json.message.id, 'a1');
    assert.equal(swiped.json.message.content, 'B');
    assert.equal(swiped.json.message.variantCount, 4);
    assert.deepEqual(swiped.json.variants, ['A', 'B', 'C', 'D']);
    saved = store.messages.find(m => m.id === 'a1');
    assert.equal(saved.content, 'B');
    assert.equal(saved.activeVariant, 1);

    const finalShown = await harness.request('/chat/char?conversationId=conv1');
    assert.equal(finalShown.status, 200);
    const finalA1 = finalShown.json.messages.find(m => m.id === 'a1');
    assert.equal(finalA1.content, 'B');
    assert.equal(finalA1.activeVariant, 1);
    assert.equal(finalA1.variantCount, 4);
    assert.deepEqual(finalA1.variants, ['A', 'B', 'C', 'D']);
  } finally {
    await harness.close();
  }
});

test('regenerate emits variants SSE events and reuses duplicate slots', async () => {
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
    history: [
      { id: 'u1', conversationId: 'conv1', role: 'user', content: 'Tell me a story.', createdAt: t(10) },
      { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'First reply.', createdAt: t(11) },
    ],
  });
  const replies = ['Second reply.', 'First reply.', 'Normal reply.'];
  let replyIndex = 0;
  const harness = await openChatHarness({
    store,
    replyHandler: async (_messages, onChunk) => {
      const text = replies[replyIndex++] ?? 'Normal reply.';
      onChunk?.(text);
      return { text, provider: 'test', finishReason: 'stop' };
    },
  });
  try {
    const first = await harness.chat('char', { regenerate: true, conversationId: 'conv1' });
    assert.equal(first.status, 200);
    let events = parseEvents(first.text);
    let replyIdx = events.findIndex(event => event.type === 'reply_final');
    let variantsIdx = events.findIndex(event => event.type === 'variants');
    assert.ok(replyIdx >= 0);
    assert.equal(variantsIdx, replyIdx + 1);
    assert.equal(events[replyIdx].text, 'Second reply.');
    assert.deepEqual(events[variantsIdx], {
      type: 'variants',
      count: 2,
      activeVariant: 1,
      messageId: 'a1',
    });
    let saved = store.messages.find(m => m.id === 'a1');
    assert.equal(saved.content, 'Second reply.');
    assert.equal(saved.activeVariant, 1);
    assert.deepEqual(JSON.parse(saved.variantsJson), ['First reply.', 'Second reply.']);

    const duplicate = await harness.chat('char', { regenerate: true, conversationId: 'conv1' });
    assert.equal(duplicate.status, 200);
    events = parseEvents(duplicate.text);
    replyIdx = events.findIndex(event => event.type === 'reply_final');
    variantsIdx = events.findIndex(event => event.type === 'variants');
    assert.ok(replyIdx >= 0);
    assert.equal(variantsIdx, replyIdx + 1);
    assert.equal(events[replyIdx].text, 'First reply.');
    assert.deepEqual(events[variantsIdx], {
      type: 'variants',
      count: 2,
      activeVariant: 0,
      messageId: 'a1',
    });
    saved = store.messages.find(m => m.id === 'a1');
    assert.equal(saved.content, 'First reply.');
    assert.equal(saved.activeVariant, 0);
    assert.deepEqual(JSON.parse(saved.variantsJson), ['First reply.', 'Second reply.']);

    const shown = await harness.request('/chat/char?conversationId=conv1');
    assert.equal(shown.status, 200);
    const assistant = shown.json.messages.find(m => m.id === 'a1');
    assert.equal(assistant.content, 'First reply.');
    assert.equal(assistant.activeVariant, 0);
    assert.equal(assistant.variantCount, 2);
    assert.deepEqual(assistant.variants, ['First reply.', 'Second reply.']);

    const normal = await harness.chat('char', { message: 'Normal message', conversationId: 'conv1' });
    assert.equal(normal.status, 200);
    const normalEvents = parseEvents(normal.text);
    assert.equal(normalEvents.some(event => event.type === 'variants'), false);
    assert.ok(normalEvents.some(event => event.type === 'reply_final'));
  } finally {
    await harness.close();
  }
});
