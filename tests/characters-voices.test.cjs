const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');
const { replaceModules, createMemoryStore } = require('./helpers/chatHarness.cjs');
const { USER_FACING_ERRORS } = require('../dist/lib/userFacingErrors');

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
  const draftCalls = [];
  let draftHandler = options.draftHandler ?? (async () => ({
    name: 'Draft Name',
    tagline: 'Draft tagline',
    personality: 'Draft personality',
    backstory: 'Draft backstory',
    greeting: 'Draft greeting',
  }));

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
      draftCharacterWithFallback: async (idea, allowExplicit) => {
        draftCalls.push({ idea, allowExplicit });
        return draftHandler(idea, allowExplicit);
      },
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
    draftCalls,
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

test('GET /characters/voices serves the catalog before /:id and requires auth', async () => {
  const harness = await openCharactersHarness();
  try {
    const voices = await harness.request('/characters/voices');
    assert.equal(voices.status, 200);
    assert.ok(Array.isArray(voices.json.voices));
    assert.ok(voices.json.voices.length >= 18);
    const ids = new Set(voices.json.voices.map(voice => voice.id));
    assert.ok(ids.has('groq-hannah'));
    assert.ok(ids.has('elevenlabs-sarah'));
    assert.ok(ids.has('openai-nova'));
    for (const voice of voices.json.voices) {
      assert.equal(typeof voice.id, 'string');
      assert.ok(['groq', 'elevenlabs', 'openai'].includes(voice.provider));
      assert.equal(typeof voice.providerVoiceId, 'string');
      assert.equal(typeof voice.label, 'string');
      assert.equal(typeof voice.description, 'string');
      assert.equal(typeof voice.multilingual, 'boolean');
      assert.equal(voice.multilingual, voice.provider !== 'groq');
    }

    harness.setUserId(null);
    const signedOut = await harness.request('/characters/voices');
    assert.equal(signedOut.status, 401);
    assert.equal(signedOut.json.error, 'Not signed in.');
  } finally {
    await harness.close();
  }
});

test('character create, update, and import validate and persist catalog voiceId values', async () => {
  const store = createMemoryStore();
  const harness = await openCharactersHarness({ store });
  try {
    const created = await harness.request('/characters', {
      method: 'POST',
      body: { ...characterBase, voiceId: '  elevenlabs-sarah  ' },
    });
    assert.equal(created.status, 200);
    assert.equal(created.json.character.voiceId, 'elevenlabs-sarah');
    const createdId = created.json.character.id;

    const noVoice = await harness.request('/characters', {
      method: 'POST',
      body: { ...characterBase, name: 'No Voice' },
    });
    assert.equal(noVoice.status, 200);
    assert.equal(noVoice.json.character.voiceId, null);

    const blankVoice = await harness.request('/characters', {
      method: 'POST',
      body: { ...characterBase, name: 'Blank Voice', voiceId: '   ' },
    });
    assert.equal(blankVoice.status, 200);
    assert.equal(blankVoice.json.character.voiceId, null);

    for (const invalid of ['not-a-real-voice', 'hannah', 'openai-bogus']) {
      const before = store.characters.length;
      const rejected = await harness.request('/characters', {
        method: 'POST',
        body: { ...characterBase, name: 'Bad Voice', voiceId: invalid },
      });
      assert.equal(rejected.status, 400, `${invalid} rejected`);
      assert.equal(rejected.json.error, "That voice isn't available. Choose one from GET /api/characters/voices.");
      assert.equal(store.characters.length, before, 'rejected create must not persist');
    }

    const nonString = await harness.request('/characters', {
      method: 'POST',
      body: { ...characterBase, name: 'Typed Voice', voiceId: 42 },
    });
    assert.equal(nonString.status, 400);
    assert.equal(nonString.json.error, 'voiceId must be a catalog voice id or null.');

    // Update: set, preserve when omitted, clear with null or empty string.
    const setVoice = await harness.request(`/characters/${createdId}`, {
      method: 'PUT',
      body: { voiceId: 'openai-onyx' },
    });
    assert.equal(setVoice.status, 200);
    assert.equal(setVoice.json.character.voiceId, 'openai-onyx');
    assert.equal(setVoice.json.character.name, 'Asha');

    const preserved = await harness.request(`/characters/${createdId}`, {
      method: 'PUT',
      body: { tagline: 'Updated tagline' },
    });
    assert.equal(preserved.status, 200);
    assert.equal(preserved.json.character.voiceId, 'openai-onyx');
    assert.equal(preserved.json.character.tagline, 'Updated tagline');

    const invalidUpdate = await harness.request(`/characters/${createdId}`, {
      method: 'PUT',
      body: { voiceId: 'bogus' },
    });
    assert.equal(invalidUpdate.status, 400);
    assert.equal(invalidUpdate.json.error, "That voice isn't available. Choose one from GET /api/characters/voices.");
    assert.equal(store.characters.find(c => c.id === createdId).voiceId, 'openai-onyx', 'failed update must not mutate');

    const nonStringUpdate = await harness.request(`/characters/${createdId}`, {
      method: 'PUT',
      body: { voiceId: true },
    });
    assert.equal(nonStringUpdate.status, 400);
    assert.equal(nonStringUpdate.json.error, 'voiceId must be a catalog voice id or null.');

    const clearNull = await harness.request(`/characters/${createdId}`, {
      method: 'PUT',
      body: { voiceId: null },
    });
    assert.equal(clearNull.status, 200);
    assert.equal(clearNull.json.character.voiceId, null);

    await harness.request(`/characters/${createdId}`, { method: 'PUT', body: { voiceId: 'elevenlabs-laura' } });
    const clearBlank = await harness.request(`/characters/${createdId}`, {
      method: 'PUT',
      body: { voiceId: '   ' },
    });
    assert.equal(clearBlank.status, 200);
    assert.equal(clearBlank.json.character.voiceId, null);

    const missing = await harness.request('/characters/missing', {
      method: 'PUT',
      body: { voiceId: 'openai-nova' },
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, 'Character not found.');

    // Bulk import reports per-entry voice errors and stores valid voices.
    const imported = await harness.request('/characters/import', {
      method: 'POST',
      body: {
        characters: [
          { ...characterBase, name: 'Imported Valid', voiceId: 'openai-nova' },
          { ...characterBase, name: 'Imported Bad', voiceId: 'groq-nope' },
          { ...characterBase, name: 'Imported Silent' },
        ],
      },
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.json.imported, 2);
    assert.equal(imported.json.characters.length, 2);
    assert.deepEqual(
      imported.json.characters.map(c => ({ name: c.name, voiceId: c.voiceId })),
      [
        { name: 'Imported Valid', voiceId: 'openai-nova' },
        { name: 'Imported Silent', voiceId: null },
      ]
    );
    assert.equal(imported.json.errors.length, 1);
    assert.equal(imported.json.errors[0].index, 1);
    assert.equal(imported.json.errors[0].name, 'Imported Bad');
    assert.equal(imported.json.errors[0].error, "That voice isn't available. Choose one from GET /api/characters/voices.");
    assert.equal(store.characters.some(c => c.name === 'Imported Bad'), false);
  } finally {
    await harness.close();
  }
});

test('discover projects voiceId without private fields, and remix copies only valid voices', async () => {
  const baseTime = Date.UTC(2026, 0, 1, 8, 0, 0);
  const store = createMemoryStore({
    characters: [
      {
        id: 'pubA', name: 'Public A', ownerId: 'other', isPublic: true, isHidden: false, isExplicit: false,
        voiceId: 'elevenlabs-sarah', memorySummary: 'private memory', roleplayNotes: 'private notes',
        createdAt: new Date(baseTime + 4000),
      },
      {
        id: 'pubB', name: 'Explicit B', ownerId: 'other', isPublic: true, isHidden: false, isExplicit: true,
        voiceId: 'openai-nova', memorySummary: 'private explicit memory', createdAt: new Date(baseTime + 3000),
      },
      {
        id: 'pubC', name: 'Hidden C', ownerId: 'other', isPublic: true, isHidden: true, isExplicit: false,
        voiceId: 'elevenlabs-laura', createdAt: new Date(baseTime + 2000),
      },
      {
        id: 'pubD', name: 'Bad Voice Public', ownerId: 'other', isPublic: true, isHidden: false, isExplicit: false,
        voiceId: 'legacy-bogus-id', createdAt: new Date(baseTime + 1000),
      },
      {
        id: 'remixA', name: 'Public A', ownerId: 'other', isPublic: false, isHidden: false, isExplicit: false,
        remixOfId: 'pubA', createdAt: new Date(baseTime + 500),
      },
    ],
  });
  const harness = await openCharactersHarness({ store });
  try {
    const sfw = await harness.request('/characters/discover');
    assert.equal(sfw.status, 200);
    assert.deepEqual(sfw.json.characters.map(c => c.id).sort(), ['pubA', 'pubD']);
    const pubA = sfw.json.characters.find(c => c.id === 'pubA');
    assert.equal(pubA.voiceId, 'elevenlabs-sarah');
    assert.equal(pubA.remixCount, 1);
    assert.equal(typeof pubA.trendScore, 'number');
    assert.equal(Object.prototype.hasOwnProperty.call(pubA, 'memorySummary'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(pubA, 'roleplayNotes'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(pubA, 'explicitEverUsed'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(pubA, 'summarizedThrough'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(pubA, '_count'), false);
    const pubD = sfw.json.characters.find(c => c.id === 'pubD');
    assert.equal(pubD.voiceId, 'legacy-bogus-id');

    const nsfw = await harness.request('/characters/discover?nsfw=1');
    assert.equal(nsfw.status, 200);
    assert.deepEqual(nsfw.json.characters.map(c => c.id), ['pubB']);
    assert.equal(nsfw.json.characters[0].voiceId, 'openai-nova');

    // Remix copies a valid catalog voice and downgrades an invalid legacy id.
    harness.setUserId('new-owner');
    const remix = await harness.request('/characters/pubA/remix', { method: 'POST' });
    assert.equal(remix.status, 200);
    assert.equal(remix.json.character.ownerId, 'new-owner');
    assert.equal(remix.json.character.name, 'Public A');
    assert.equal(remix.json.character.voiceId, 'elevenlabs-sarah');
    assert.equal(remix.json.character.isPublic, false);
    assert.equal(remix.json.character.remixOfId, 'pubA');

    const remixBadVoice = await harness.request('/characters/pubD/remix', { method: 'POST' });
    assert.equal(remixBadVoice.status, 200);
    assert.equal(remixBadVoice.json.character.voiceId, null);
    assert.equal(remixBadVoice.json.character.remixOfId, 'pubD');

    const remixPrivate = await harness.request('/characters/remixA/remix', { method: 'POST' });
    assert.equal(remixPrivate.status, 404);
    assert.equal(remixPrivate.json.error, "That character isn't available to remix.");
    const remixMissing = await harness.request('/characters/missing/remix', { method: 'POST' });
    assert.equal(remixMissing.status, 404);

    harness.setUserId(null);
    const remixSignedOut = await harness.request('/characters/pubA/remix', { method: 'POST' });
    assert.equal(remixSignedOut.status, 401);
    const discoverSignedOut = await harness.request('/characters/discover');
    assert.equal(discoverSignedOut.status, 401);
  } finally {
    await harness.close();
  }
});

test('draft route keeps errors immersive and rate limits without leaking provider details', async () => {
  const harness = await openCharactersHarness({ availableProviders: [] });
  try {
    harness.setUserId(null);
    const signedOut = await harness.request('/characters/draft', { method: 'POST', body: { idea: 'a pirate' } });
    assert.equal(signedOut.status, 401);
    harness.setUserId('owner');

    const missingIdea = await harness.request('/characters/draft', { method: 'POST', body: { idea: '   ' } });
    assert.equal(missingIdea.status, 400);
    assert.equal(missingIdea.json.error, 'Describe your character idea in a sentence first.');
    assert.equal(harness.draftCalls.length, 0);

    // No providers configured -> draftUnavailable, no technical copy.
    const unavailable = await harness.request('/characters/draft', {
      method: 'POST',
      body: { idea: '  a pirate captain  ', allowExplicit: true },
    });
    assert.equal(unavailable.status, 502);
    assert.equal(unavailable.json.error, USER_FACING_ERRORS.draftUnavailable);
    assert.doesNotMatch(unavailable.text, /groq|openai|elevenlabs|provider|api[\s_-]*key|environment|model/i);
    assert.equal(harness.draftCalls.length, 0);

    // Provider failure -> generic draftFailed in response, details only in logs.
    harness.setAvailableProviders([{ id: 'groq', label: 'Groq' }]);
    harness.setDraftHandler(async () => {
      throw new Error('Groq provider rejected API key sk-live-secret while drafting');
    });
    const { value: failed, logs } = await silenceConsole(() => harness.request('/characters/draft', {
      method: 'POST',
      body: { idea: 'a pirate captain', allowExplicit: true },
    }));
    assert.equal(failed.status, 502);
    assert.equal(failed.json.error, USER_FACING_ERRORS.draftFailed);
    assert.doesNotMatch(failed.text, /groq|openai|elevenlabs|provider|api[\s_-]*key|sk-live-secret|environment|model/i);
    assert.ok(logs.some(line => line.includes('sk-live-secret') && line.includes('Groq')));
    assert.deepEqual(harness.draftCalls[0], { idea: 'a pirate captain', allowExplicit: true });

    // Success returns the draft and trims/caps the idea.
    harness.setDraftHandler(async () => ({ name: 'Captain', tagline: 'Sea dog' }));
    const longIdea = `  ${'x'.repeat(400)}  `;
    const success = await harness.request('/characters/draft', {
      method: 'POST',
      body: { idea: longIdea, allowExplicit: false },
    });
    assert.equal(success.status, 200);
    assert.deepEqual(success.json.draft, { name: 'Captain', tagline: 'Sea dog' });
    assert.equal(harness.draftCalls[1].idea.length, 300);
    assert.equal(harness.draftCalls[1].allowExplicit, false);

    // Draft rate limit is a friendly 429 with Retry-After and no provider call.
    harness.setRateLimit({ limited: true, retryAfterSeconds: 12 });
    const before = harness.draftCalls.length;
    const throttled = await harness.request('/characters/draft', {
      method: 'POST',
      body: { idea: 'a pirate' },
    });
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get('retry-after'), '12');
    assert.equal(throttled.json.error, 'Too many draft requests. Please slow down a bit.');
    assert.equal(harness.draftCalls.length, before);
  } finally {
    await harness.close();
  }
});
