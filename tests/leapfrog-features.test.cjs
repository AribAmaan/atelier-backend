const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');

const { selectActiveLoreEntries, buildLorebookBlock, parseLoreKeywords } = require('../dist/lib/lorebook');
const { planReply, replyProfile, parseReplyLengthPreference } = require('../dist/lib/providers/replyPolicy');
const { getOpenRouterKeys, isOpenRouterConfigured, resolveOpenRouterModel } = require('../dist/lib/providers/openrouter');
const { buildSceneImagePrompt } = require('../dist/routes/avatar');

test('lorebook matches English/Hinglish keywords with word boundaries, priority, alwaysActive, and char budget', () => {
  const entries = [
    { id: '1', title: 'Lake Cabin', keywords: 'lake, cabin, jheel', content: 'A quiet wooden cabin by the mist-covered lake.', enabled: true, alwaysActive: false, priority: 20 },
    { id: '2', title: 'Art Club', keywords: 'art', content: 'She paints watercolors on Sundays.', enabled: true, alwaysActive: false, priority: 10 },
    { id: '3', title: 'Core Secret', keywords: '', content: 'She keeps an old brass key under her collar.', enabled: true, alwaysActive: true, priority: 5 },
    { id: '4', title: 'Disabled Entry', keywords: 'lake', content: 'Should never trigger.', enabled: false, alwaysActive: false, priority: 99 },
  ];

  assert.deepEqual(parseLoreKeywords('lake, cabin; jheel\nmoon'), ['lake', 'cabin', 'jheel', 'moon']);

  // "heart" must NOT false-trigger "art", while "jheel" triggers Lake Cabin + alwaysActive Core Secret.
  const matched = selectActiveLoreEntries(
    entries,
    [{ role: 'user', content: 'My heart races as we walk toward the jheel.' }],
    ''
  );
  assert.deepEqual(matched.map(e => e.id), ['1', '3']);

  const block = buildLorebookBlock(matched);
  assert.match(block, /WORLD INFO \/ LOREBOOK/);
  assert.match(block, /Lake Cabin/);
  assert.match(block, /Core Secret/);
  assert.doesNotMatch(block, /Art Club|Disabled Entry/);
  assert.equal(buildLorebookBlock([]), '');
});

test('replyLength preference supports Short, Balanced (default), and Detailed (Novella) modes cleanly', () => {
  assert.equal(parseReplyLengthPreference(undefined), 'balanced');
  assert.equal(parseReplyLengthPreference('short'), 'short');
  assert.equal(parseReplyLengthPreference('detailed'), 'detailed');
  assert.equal(parseReplyLengthPreference('invalid'), 'balanced');

  const shortPlan = planReply(10, 'Tell me what happened last night in detail', '', { replyLength: 'short' });
  assert.equal(shortPlan.minWords, 55);
  assert.equal(shortPlan.maxWords, 85);

  const balancedPlan = planReply(10, 'Tell me what happened last night in detail', '', { replyLength: 'balanced' });
  assert.equal(balancedPlan.minWords, 105);
  assert.equal(balancedPlan.maxWords, 130);

  // Detailed (Novella) mode overrides short-beat shrinking so players get rich long-form prose.
  const novellaPlan = planReply(10, 'hey', '', { replyLength: 'detailed' });
  assert.equal(novellaPlan.beat, 'normal');
  assert.equal(novellaPlan.minWords, 190);
  assert.equal(novellaPlan.maxWords, 280);
  assert.equal(novellaPlan.maxTokens, 512);

  assert.equal(replyProfile(6, 'detailed').maxWords, 165);
  assert.equal(replyProfile(6, 'short').maxWords, 50);
});

test('OpenRouter paid RP adapter is inert without env keys, discovers rotated slots, and routes strictly by engineId', () => {
  const prev1 = process.env.OPENROUTER_API_KEY;
  const prev2 = process.env.OPENROUTER_API_KEY_2;
  const prev3 = process.env.OPENROUTER_API_KEY_3;
  const prevBase = process.env.OPENROUTER_MODEL;
  const prevPrem = process.env.OPENROUTER_PREMIUM_MODEL;
  try {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY_2;
    delete process.env.OPENROUTER_API_KEY_3;
    assert.equal(isOpenRouterConfigured(), false);
    assert.deepEqual(getOpenRouterKeys(), []);

    process.env.OPENROUTER_API_KEY = 'sk-or-1';
    process.env.OPENROUTER_API_KEY_3 = 'sk-or-3';
    process.env.OPENROUTER_MODEL = 'base-rp-model';
    process.env.OPENROUTER_PREMIUM_MODEL = 'flagship-rp-model';
    assert.equal(isOpenRouterConfigured(), true);
    assert.deepEqual(getOpenRouterKeys(), [
      { key: 'sk-or-1', slot: 1 },
      { key: 'sk-or-3', slot: 3 },
    ]);

    // Choco Hazelnut in Short mode (maxWords 85) MUST still get flagship model;
    // Strawberry in Novella mode (maxWords 165) MUST stay on base model.
    assert.equal(resolveOpenRouterModel({ engineId: 'choco_hazelnut', maxWords: 85 }), 'flagship-rp-model');
    assert.equal(resolveOpenRouterModel({ engineId: 'strawberry', maxWords: 165 }), 'base-rp-model');
    assert.equal(resolveOpenRouterModel({}), 'base-rp-model');
  } finally {
    if (prev1 === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = prev1;
    if (prev2 === undefined) delete process.env.OPENROUTER_API_KEY_2; else process.env.OPENROUTER_API_KEY_2 = prev2;
    if (prev3 === undefined) delete process.env.OPENROUTER_API_KEY_3; else process.env.OPENROUTER_API_KEY_3 = prev3;
    if (prevBase === undefined) delete process.env.OPENROUTER_MODEL; else process.env.OPENROUTER_MODEL = prevBase;
    if (prevPrem === undefined) delete process.env.OPENROUTER_PREMIUM_MODEL; else process.env.OPENROUTER_PREMIUM_MODEL = prevPrem;
  }
});

test('buildSceneImagePrompt anchors character identity, scene DNA, selfie framing, and strips markdown/quotes', () => {
  const prompt = buildSceneImagePrompt(
    {
      name: 'Abigail',
      avatarPrompt: '34yo woman with sharp blue eyes and sun-warmed skin',
      scenePromptTemplate: '35mm film grain, warm morning sunlight',
    },
    '*She leans against the kitchen counter* "holding a chipped coffee mug."',
    { mode: 'selfie' }
  );
  assert.match(prompt, /selfie photograph of Abigail/i);
  assert.match(prompt, /sharp blue eyes/);
  assert.match(prompt, /35mm film grain/);
  assert.match(prompt, /holding a chipped coffee mug/);
  assert.doesNotMatch(prompt, /[\*"]/);
});

test('chat branching (fork) and Lorebook CRUD work end-to-end with scoped data preservation', async () => {
  let idSeq = 1;
  const nextId = (prefix) => `${prefix}-${idSeq++}`;
  const character = {
    id: 'char-1', ownerId: 'user-1', name: 'Mira', personality: 'Sharp archivist',
    backstory: 'Keeps secret maps', greeting: 'Welcome.', tagline: 'Archivist',
    memorySummary: '', examples: '[]', roleplayNotes: '', summarizedThrough: 0,
    recallAfterCreatedAt: null, recallAfterId: '', explicitEverUsed: false,
  };
  const conversations = [{
    id: 'conv-1', characterId: 'char-1', userId: 'user-1', title: 'Main Timeline',
    memorySummary: 'Earlier summary', summarizedThrough: 2, recallAfterCreatedAt: new Date(1000),
    recallAfterId: 'm1', explicitEverUsed: false, personaId: 'pers-1',
    createdAt: new Date(1000), updatedAt: new Date(2000),
  }];
  const messages = [
    { id: 'm1', characterId: 'char-1', userId: 'user-1', conversationId: 'conv-1', role: 'user', content: 'Turn 1', createdAt: new Date(1000) },
    { id: 'm2', characterId: 'char-1', userId: 'user-1', conversationId: 'conv-1', role: 'assistant', content: 'Reply 1', createdAt: new Date(2000) },
    { id: 'm3', characterId: 'char-1', userId: 'user-1', conversationId: 'conv-1', role: 'user', content: 'Turn 2 (after branch)', createdAt: new Date(3000) },
  ];
  const pins = [
    { id: 'pin-1', characterId: 'char-1', userId: 'user-1', conversationId: 'conv-1', content: 'Found brass key', category: 'event' },
  ];
  const lore = [];

  const prisma = {
    character: { findUnique: async ({ where }) => (where.id === character.id ? { ...character } : null) },
    conversation: {
      findMany: async ({ where }) => conversations.filter(c => c.characterId === where.characterId && c.userId === where.userId),
      findFirst: async ({ where }) => conversations.find(c => c.id === where.id && c.characterId === where.characterId && c.userId === where.userId) ?? null,
      create: async ({ data }) => { const row = { id: nextId('conv'), ...data }; conversations.push(row); return row; },
      update: async ({ where, data }) => { const row = conversations.find(c => c.id === where.id); Object.assign(row, data); return row; },
    },
    message: {
      findMany: async ({ where }) => messages.filter(m => m.conversationId === where.conversationId),
      create: async ({ data }) => { const row = { id: nextId('msg'), ...data }; messages.push(row); return row; },
    },
    pinnedMemory: {
      findMany: async ({ where }) => pins.filter(p => p.conversationId === where.conversationId),
      create: async ({ data }) => { const row = { id: nextId('pin'), ...data }; pins.push(row); return row; },
    },
    loreEntry: {
      findMany: async ({ where }) => lore.filter(e => e.characterId === where.characterId && e.userId === where.userId && (
        where.OR ? where.OR.some(cond => cond.conversationId === e.conversationId) : e.conversationId === where.conversationId
      )),
      findUnique: async ({ where }) => lore.find(e => e.id === where.id) ?? null,
      count: async () => lore.length,
      create: async ({ data }) => { const row = { id: nextId('lore'), ...data }; lore.push(row); return row; },
      update: async ({ where, data }) => { const row = lore.find(e => e.id === where.id); Object.assign(row, data); return row; },
      delete: async ({ where }) => { const idx = lore.findIndex(e => e.id === where.id); if (idx >= 0) lore.splice(idx, 1); },
    },
  };
  prisma.$transaction = async fn => fn(prisma);

  const mocks = [
    ['../dist/lib/db', { prisma }],
    ['../dist/lib/auth', { getCurrentUserId: async () => 'user-1' }],
    ['../dist/lib/rateLimit', { checkRateLimit: () => ({ limited: false }) }],
  ];
  const originals = mocks.map(([path, exports]) => {
    const id = require.resolve(path), old = require.cache[id];
    require.cache[id] = { id, filename: id, loaded: true, exports };
    return [id, old];
  });
  const routePath = require.resolve('../dist/routes/chat');
  delete require.cache[routePath];

  const app = express();
  app.use(express.json());
  app.use('/chat', require(routePath).default);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. Lorebook CRUD + validation guards
    const badLoreRes = await fetch(`${base}/chat/char-1/lore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Dead Entry', keywords: '', content: 'Has no keywords and is not alwaysActive.' }),
    });
    assert.equal(badLoreRes.status, 400);

    const badConvLoreRes = await fetch(`${base}/chat/char-1/lore?conversationId=does-not-exist`);
    assert.equal(badConvLoreRes.status, 404);

    const createdLore = await fetch(`${base}/chat/char-1/lore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Vault Door', keywords: 'vault, iron', content: 'Opens only at midnight.', conversationId: 'conv-1' }),
    }).then(r => r.json());
    assert.equal(createdLore.entry.title, 'Vault Door');

    const listedLore = await fetch(`${base}/chat/char-1/lore?conversationId=conv-1`).then(r => r.json());
    assert.equal(listedLore.entries.length, 1);

    const toggled = await fetch(`${base}/chat/char-1/lore/${createdLore.entry.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }).then(r => r.json());
    assert.equal(toggled.entry.enabled, false);

    // 2. Fork from m2 (drops m3, preserves m1 & m2, summary, pins, lore, personaId,
    // AND remaps recallAfterCreatedAt/recallAfterId to the newly cloned m1 row!)
    const forkRes = await fetch(`${base}/chat/char-1/conversations/conv-1/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: 'm2' }),
    });
    assert.equal(forkRes.status, 201);
    const forkJson = await forkRes.json();
    assert.equal(forkJson.conversation.title, 'Branch: Main Timeline');
    assert.equal(forkJson.conversation.personaId, 'pers-1');
    assert.equal(forkJson.conversation.memorySummary, 'Earlier summary');
    assert.equal(forkJson.messages.length, 2);
    assert.deepEqual(forkJson.messages.map(m => m.content), ['Turn 1', 'Reply 1']);
    assert.equal(forkJson.conversation.recallAfterId, forkJson.messages[0].id, 'forget-memory cutoff must remap to cloned message id');
    assert.notEqual(forkJson.conversation.recallAfterId, 'm1');
    assert.equal(pins.filter(p => p.conversationId === forkJson.conversation.id).length, 1);
    assert.equal(lore.filter(l => l.conversationId === forkJson.conversation.id).length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    delete require.cache[routePath];
    for (const [id, old] of originals) { if (old) require.cache[id] = old; else delete require.cache[id]; }
  }
});
