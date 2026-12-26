const test = require('node:test');
const assert = require('node:assert/strict');
const {
  selectHazelnutContext,
  recallTerms,
  expandRecallSearchTerms,
  hasMemoryCallbackCue,
  hashedTokenCosine,
} = require('../dist/lib/hazelnutContext');
const { maxTokensForSummary } = require('../dist/lib/providers');
const { openChatHarness, createMemoryStore } = require('./helpers/chatHarness.cjs');

function t(offsetSeconds) {
  return new Date(Date.UTC(2026, 0, 1, 10, 0, offsetSeconds));
}

function recallAcrossOld({ role = 'assistant', content, query }) {
  const old = [{ id: 'old', role, content, createdAt: t(1) }];
  const recent = [];
  for (let i = 0; i < 4; i++) {
    recent.push(
      { id: `u${i}`, role: 'user', content: `ordinary chat message number ${i}`, createdAt: t(10 + i * 2) },
      { id: `a${i}`, role: 'assistant', content: `ordinary reply number ${i}`, createdAt: t(11 + i * 2) },
    );
  }
  const result = selectHazelnutContext({
    history: [...old, ...recent],
    query,
    systemTokens: 3000,
    targetTokens: 2800,
  });
  return result;
}

function excerptQuotes(memory) {
  if (!memory) return [];
  const line = memory.trim().split('\n').pop();
  return JSON.parse(line).map(item => item.quote);
}

function withEnv(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  return Promise.resolve().then(fn).finally(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

test('hazelnut recall bridges concepts across English, Hinglish, and Devanagari', () => {
  const cases = [
    { content: 'I am so thirsty, I need water.', query: 'mujhe paani chahiye', expected: 'I am so thirsty, I need water.' },
    { content: 'Mujhe paani chahiye yaar.', query: 'I am thirsty', expected: 'Mujhe paani chahiye yaar.' },
    { content: 'I need water.', query: 'मुझे पानी चाहिए', expected: 'I need water.' },
    { content: 'mujhe paani chahiye', query: 'मुझे पानी चाहिए', expected: 'mujhe paani chahiye' },
    { content: 'Mummy said dinner is on the table.', query: 'mujhe khana chahiye', expected: 'Mummy said dinner is on the table.' },
    { content: 'I am frightened of the dark.', query: 'mujhe darr lagta hai', expected: 'I am frightened of the dark.' },
  ];
  for (const { content, query, expected } of cases) {
    const result = recallAcrossOld({ content, query });
    assert.ok(result.diagnostics.excerpts >= 1, `expected recall for ${query} -> ${content}`);
    assert.match(result.memory, /OLDER TRANSCRIPT EXCERPTS/);
    assert.ok(excerptQuotes(result.memory).includes(expected), `quote preserved for ${query}`);
  }

  // Unrelated older scenery is not pulled in just because excerpts are allowed.
  const unrelated = recallAcrossOld({
    content: 'The curtains are blue and the kettle is cold.',
    query: 'mujhe paani chahiye',
  });
  assert.equal(unrelated.diagnostics.excerpts, 0);
  assert.equal(unrelated.memory, '');

  // The feature-hashed cosine is a secondary paraphrase signal, not noise.
  assert.ok(hashedTokenCosine(['raining', 'storm', 'outside'], ['raining', 'storm', 'outside']) > 0.9);
  assert.ok(hashedTokenCosine(['water', 'thirsty'], ['purple', 'curtain']) < 0.22);
  assert.deepEqual(recallTerms('mujhe paani chahiye'), ['paani', 'chahiye']);
});

test('constraints and commitments in Hinglish and Devanagari remain recall-eligible', () => {
  const hinglishConstraint = recallAcrossOld({
    role: 'user',
    content: 'Mujhe kabhi mat bulana.',
    query: 'what is the weather today',
  });
  assert.ok(excerptQuotes(hinglishConstraint.memory).includes('Mujhe kabhi mat bulana.'));

  const devanagariConstraint = recallAcrossOld({
    role: 'user',
    content: 'मुझे कभी मत बुलाना।',
    query: 'what is the weather today',
  });
  assert.ok(excerptQuotes(devanagariConstraint.memory).includes('मुझे कभी मत बुलाना।'));

  const hinglishPromise = recallAcrossOld({
    role: 'assistant',
    content: 'Maine vaada kiya tha ki main tumhe dhoondh lunga.',
    query: 'what is the weather today',
  });
  assert.ok(excerptQuotes(hinglishPromise.memory).includes('Maine vaada kiya tha ki main tumhe dhoondh lunga.'));

  const devanagariPromise = recallAcrossOld({
    role: 'assistant',
    content: 'मैंने वादा किया था कि मैं तुम्हें ढूंढूंगा।',
    query: 'what is the weather today',
  });
  assert.ok(excerptQuotes(devanagariPromise.memory).includes('मैंने वादा किया था कि मैं तुम्हें ढूंढूंगा।'));

  // The role contract is unchanged: a user's constraint is not treated as an
  // assistant commitment and an assistant line is not treated as a user
  // boundary. Here the unrelated assistant line simply has nothing to match.
  const assistantNotConstraint = recallAcrossOld({
    role: 'assistant',
    content: 'Mujhe kabhi mat bulana.',
    query: 'what is the weather today',
  });
  assert.equal(assistantNotConstraint.memory, '');
});

test('compact chat route recalls older semantic matches scoped to the active conversation and forget cutoff', async () => {
  const store = createMemoryStore({
    conversations: [
      {
        id: 'conv1',
        title: 'Story one',
        memorySummary: 'Earlier continuity.',
        summarizedThrough: 1,
        createdAt: t(1),
        updatedAt: t(2),
      },
      {
        id: 'conv2',
        title: 'Story two',
        memorySummary: '',
        summarizedThrough: 0,
        createdAt: t(3),
        updatedAt: t(4),
      },
    ],
    history: [
      {
        id: 'old1',
        conversationId: 'conv1',
        role: 'assistant',
        content: 'I am so thirsty, I need water. Rainforest clue.',
        createdAt: t(10),
      },
      {
        id: 'old2',
        conversationId: 'conv2',
        role: 'assistant',
        content: 'I am so thirsty, I need water. Glacier clue.',
        createdAt: t(11),
      },
      { id: 'u1', conversationId: 'conv1', role: 'user', content: 'ordinary turn one', createdAt: t(20) },
      { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'ordinary reply one', createdAt: t(21) },
      { id: 'u2', conversationId: 'conv1', role: 'user', content: 'ordinary turn two', createdAt: t(22) },
      { id: 'a2', conversationId: 'conv1', role: 'assistant', content: 'ordinary reply two', createdAt: t(23) },
      { id: 'u3', conversationId: 'conv1', role: 'user', content: 'ordinary turn three', createdAt: t(24) },
      { id: 'a3', conversationId: 'conv1', role: 'assistant', content: 'ordinary reply three', createdAt: t(25) },
      { id: 'u4', conversationId: 'conv1', role: 'user', content: 'ordinary turn four', createdAt: t(26) },
      { id: 'a4', conversationId: 'conv1', role: 'assistant', content: 'ordinary reply four', createdAt: t(27) },
    ],
  });

  await withEnv('HAZELNUT_COMPACT_CONTEXT', 'true', async () => {
    const harness = await openChatHarness({ store });
    try {
      const response = await harness.chat('char', {
        message: 'mujhe paani chahiye',
        conversationId: 'conv1',
        engineId: 'choco_hazelnut',
      });
      assert.equal(response.status, 200);
      const prompt = harness.captured[0].messages[0].content;
      assert.match(prompt, /OLDER TRANSCRIPT EXCERPTS/);
      assert.match(prompt, /Rainforest clue\./);
      assert.doesNotMatch(prompt, /Glacier clue\./, 'older recall is scoped to the active conversation');

      // Explicit forget cutoff placed at old1 must hide it from future recall.
      const conv1 = store.conversations.find(c => c.id === 'conv1');
      conv1.recallAfterCreatedAt = t(10);
      conv1.recallAfterId = 'old1';
      const afterForget = await harness.chat('char', {
        message: 'mujhe paani chahiye',
        conversationId: 'conv1',
        engineId: 'choco_hazelnut',
      });
      assert.equal(afterForget.status, 200);
      const promptAfterForget = harness.captured[1].messages[0].content;
      assert.doesNotMatch(promptAfterForget, /Rainforest clue\./);
    } finally {
      await harness.close();
    }
  });
});

test('expanded DB recall terms bridge stems and bilingual minor details, vague callbacks surface prior bridge context, and excerpt allowance holds rich minor details', () => {
  // 1. Stem + bilingual expansion for DB keyword queries
  const expandedClothes = expandRecallSearchTerms(['jackets', 'wearing']);
  assert.ok(expandedClothes.includes('jacket'), 'plural stems to singular for DB LIKE');
  assert.ok(expandedClothes.includes('wear'), 'gerund stems to root for DB LIKE');
  assert.ok(expandedClothes.includes('clothes') || expandedClothes.includes('outfit'), 'clothing concept anchor expanded');

  const expandedFood = expandRecallSearchTerms(['nashta']);
  assert.ok(expandedFood.includes('food') || expandedFood.includes('eat'), 'Hinglish nashta expands to English food anchors');

  // 2. Vague callback ("remember what happened earlier?") has no recallTerms,
  // yet still surfaces recent older bridge messages when callbackCue is true.
  assert.equal(hasMemoryCallbackCue('do you remember what happened earlier?'), true);
  assert.equal(hasMemoryCallbackCue('yaad hai pehle kya hua tha?'), true);
  assert.equal(hasMemoryCallbackCue('nice weather'), false);

  const olderBridge = [
    { id: 'oldA', role: 'user', content: 'I wore the silver watch my grandfather gave me.', createdAt: t(1) },
    { id: 'oldB', role: 'assistant', content: 'She noticed the scratch on the watch face and laughed softly.', createdAt: t(2) },
  ];
  const recentTurns = [
    { id: 'u1', role: 'user', content: 'hi', createdAt: t(10) },
    { id: 'a1', role: 'assistant', content: 'hey', createdAt: t(11) },
    { id: 'u2', role: 'user', content: 'ok', createdAt: t(12) },
    { id: 'a2', role: 'assistant', content: 'yeah', createdAt: t(13) },
    { id: 'u3', role: 'user', content: 'remember earlier?', createdAt: t(14) },
  ];
  const withCue = selectHazelnutContext({
    history: recentTurns,
    recalled: olderBridge,
    query: '',
    callbackCue: true,
    systemTokens: 3500,
    targetTokens: 2800,
  });
  assert.ok(withCue.diagnostics.excerpts >= 2, 'vague callbackCue bridges recent older messages');
  assert.match(withCue.memory, /silver watch/);

  // Without callbackCue, vague empty query still stays silent on unrelated scenery.
  const withoutCue = selectHazelnutContext({
    history: recentTurns,
    recalled: olderBridge,
    query: '',
    callbackCue: false,
    systemTokens: 3500,
    targetTokens: 2800,
  });
  assert.equal(withoutCue.diagnostics.excerpts, 0);

  // 3. Expanded 900-token excerpt reserve keeps 6+ minor-detail turns simultaneously.
  const manyDetails = Array.from({ length: 7 }, (_, i) => ({
    id: `det-${i}`,
    role: 'user',
    content: `Detail ${i}: at the blue bakery on Elm Street I bought fresh sourdough bread and told you secret code alpha-${i} to remember forever.`,
    createdAt: t(1 + i),
  }));
  const richRecall = selectHazelnutContext({
    history: recentTurns,
    recalled: manyDetails,
    query: 'bakery sourdough secret',
    systemTokens: 4500,
    targetTokens: 2800,
  });
  assert.ok(richRecall.diagnostics.excerpts >= 6, `expected >= 6 minor-detail excerpts, got ${richRecall.diagnostics.excerpts}`);

  // 4. Choco Hazelnut summary budget upgraded to 960 tokens.
  assert.equal(maxTokensForSummary(10), 960);
});
