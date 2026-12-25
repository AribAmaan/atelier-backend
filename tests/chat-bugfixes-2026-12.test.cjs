// Regression coverage for every chat, streaming, memory, context, handoff,
// pagination, concurrency, and auth-cookie bug reported in the Dec 2026 audit.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { openChatHarness, createMemoryStore, parseEvents } = require('./helpers/chatHarness.cjs');
const { looksLikeRefusal, maxTokensForSummary } = require('../dist/lib/providers');
const { streamCompleteReply } = require('../dist/lib/providers/completeReply');
const { ReplyStreamCleaner } = require('../dist/lib/providers/streamCleanup');
const { isRepeatRequest } = require('../dist/lib/providers/replyRepeat');
const { planReply, clampReplyToWordCeiling, endsAfterInterruptedDialogue, replySentenceEnds } = require('../dist/lib/providers/replyPolicy');
const { cleanQuoteSpacing, polishReply } = require('../dist/lib/providers/replyPolish');
const { planTurnSteers, analyzeReply } = require('../dist/lib/providers/turnDirector');
const { detectSpeakerHandoff, buildDirectorTailNote } = require('../dist/lib/roleplayInput');
const { sessionCookieOptions, setSessionCookie } = require('../dist/lib/auth');

function t(offsetSeconds) {
  return new Date(Date.UTC(2026, 0, 1, 10, 0, offsetSeconds));
}

async function withQuietConsole(fn) {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const lines = { log: [], warn: [], error: [] };
  console.log = (...args) => lines.log.push(args.map(String).join(' '));
  console.warn = (...args) => lines.warn.push(args.map(String).join(' '));
  console.error = (...args) => lines.error.push(args.map(String).join(' '));
  try {
    return { value: await fn(lines), lines };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
}

const PROVIDERS_DIR = path.resolve(__dirname, '../dist/lib/providers');
const PROVIDERS_PATH = path.join(PROVIDERS_DIR, 'index.js');
const MODULE_FILES = {
  nvidia: path.join(PROVIDERS_DIR, 'nvidia.js'),
  groq: path.join(PROVIDERS_DIR, 'groq.js'),
  sambanova: path.join(PROVIDERS_DIR, 'sambanova.js'),
  cloudflareChat: path.join(PROVIDERS_DIR, 'cloudflareChat.js'),
  ollama: path.join(PROVIDERS_DIR, 'ollama.js'),
};

function installStub(file, exports) {
  const id = require.resolve(file);
  const had = Object.prototype.hasOwnProperty.call(require.cache, id);
  const old = require.cache[id];
  require.cache[id] = { id, filename: id, loaded: true, exports };
  return () => {
    if (had) require.cache[id] = old;
    else delete require.cache[id];
  };
}

async function withProviders(config, fn) {
  const { nvidiaKeys = [], groqKeys = [], stubs = {}, env = {} } = config;
  const savedEnv = {};
  for (const [k, v] of Object.entries(env)) {
    savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  const unexpected = name => async () => { throw new Error(`${name} unexpected`); };
  const base = {
    nvidia: {
      isNvidiaConfigured: () => nvidiaKeys.length > 0,
      getNvidiaKeys: () => nvidiaKeys,
      streamNvidiaChat: unexpected('nvidia stream'),
      completeNvidiaChat: unexpected('nvidia complete'),
    },
    groq: {
      synthesizeGroqSpeech: unexpected('groq tts'),
      splitForSpeech: () => [],
      concatWavBuffers: () => Buffer.alloc(0),
      TTS_VOICES: [],
      TTS_MAX_CHARS: 0,
      isGroqConfigured: () => groqKeys.length > 0,
      getGroqKeys: () => groqKeys,
      streamGroqChat: unexpected('groq stream'),
      completeGroqChat: unexpected('groq complete'),
    },
    sambanova: {
      isSambanovaConfigured: () => false,
      getSambanovaKeys: () => [],
      streamSambanovaChat: unexpected('sambanova stream'),
      completeSambanovaChat: unexpected('sambanova complete'),
    },
    cloudflareChat: {
      isCloudflareChatConfigured: () => false,
      streamCloudflareChat: unexpected('cloudflare stream'),
      completeCloudflareChat: unexpected('cloudflare complete'),
    },
    ollama: {
      isOllamaAvailable: () => false,
      streamOllamaChat: unexpected('ollama stream'),
      completeOllamaChat: unexpected('ollama complete'),
    },
  };
  for (const key of Object.keys(base)) base[key] = { ...base[key], ...(stubs[key] ?? {}) };
  const restores = Object.entries(MODULE_FILES).map(([family, file]) => installStub(file, base[family]));
  const providersId = require.resolve(PROVIDERS_PATH);
  const oldProviders = require.cache[providersId];
  delete require.cache[providersId];
  try {
    return await fn(require(providersId));
  } finally {
    delete require.cache[providersId];
    if (oldProviders) require.cache[providersId] = oldProviders;
    for (const restore of restores.reverse()) restore();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Refusal detection: normal dialogue passes; curly-apostrophe refusals caught
// ---------------------------------------------------------------------------
test('normal in-character lines are not treated as AI refusals, while curly-apostrophe refusals are caught', async () => {
  const normalLines = [
    "I can't help but smile as you walk through the door.",
    "I can\u2019t help but smile when you say that.",
    "I won't help him after what he did.",
    "I won\u2019t help him escape tonight.",
    "I can't continue like this anymore, we need to talk.",
    "I can\u2019t continue like this, not after yesterday.",
    "I'm not going to help him hide the letter.",
    "I can't help with that engine, ask Marco.",
    "I don't feel comfortable continuing down this dark alley.",
  ];
  for (const line of normalLines) {
    assert.equal(looksLikeRefusal(line), false, `false positive on: ${line}`);
  }

  const realRefusals = [
    "I can\u2019t help with that request.",
    "I\u2019m sorry, I can\u2019t assist with that.",
    "I\u2019m sorry, but I can\u2019t continue with this request.",
    "I can't generate sexually explicit content.",
    "I cannot write explicit sexual material for this roleplay.",
    "I\u2019m unable to fulfill this request.",
    "I\u2019m sorry, I can\u2019t summarize explicit content.",
    "As an AI language model, I cannot comply with that.",
    "I must decline this request.",
    "This request violates my safety guidelines.",
  ];
  for (const refusal of realRefusals) {
    assert.equal(looksLikeRefusal(refusal), true, `missed refusal: ${refusal}`);
  }

  // End-to-end through streamChatWithFallback: normal lines stay on slot #1;
  // curly-apostrophe refusals are withheld and fail over to slot #2.
  await withProviders({
    nvidiaKeys: [{ key: 'k1', slot: 1 }, { key: 'k2', slot: 2 }],
    env: { PROVIDER_HEDGE_DELAY_MS: '5000', PROVIDER_FIRST_TOKEN_BUDGET_MS: '2000', PROVIDER_TOTAL_BUDGET_MS: '5000' },
    stubs: {
      nvidia: {
        streamNvidiaChat: async (messages, onToken, key, _timeout, _signal, params) => {
          const prompt = messages[0].content;
          if (prompt === 'normal') {
            const text = "I can\u2019t help but smile. I won't help him either.";
            for (const part of text.match(/\S+\s*/g)) onToken(part);
            params?.onFinish?.('stop');
            return text;
          }
          if (key === 'k1') {
            const refusal = "I\u2019m sorry, I can\u2019t assist with that request.";
            for (const part of refusal.match(/\S+\s*/g)) onToken(part);
            params?.onFinish?.('stop');
            return refusal;
          }
          const ok = 'She sets the teacup down and meets your gaze.';
          onToken(ok);
          params?.onFinish?.('stop');
          return ok;
        },
      },
    },
  }, async providers => {
    const chunks1 = [];
    const res1 = await withQuietConsole(() =>
      providers.streamChatWithFallback([{ role: 'user', content: 'normal' }], c => chunks1.push(c))
    );
    assert.equal(res1.value.provider, 'NVIDIA #1');
    assert.equal(res1.value.text, "I can\u2019t help but smile. I won't help him either.");
    assert.equal(chunks1.join(''), res1.value.text);

    const chunks2 = [];
    const res2 = await withQuietConsole(() =>
      providers.streamChatWithFallback([{ role: 'user', content: 'refuse' }], c => chunks2.push(c))
    );
    assert.equal(res2.value.provider, 'NVIDIA #2');
    assert.equal(res2.value.text, 'She sets the teacup down and meets your gaze.');
    assert.equal(chunks2.join(''), res2.value.text);
  });
});

// ---------------------------------------------------------------------------
// 2. Word limit never chops mid-sentence with a fake full stop
// ---------------------------------------------------------------------------
test('streaming emitters end cleanly on a real sentence boundary instead of chopping mid-sentence with a fake period', async () => {
  const sentences = [
    'She unlocks the old brass latch and swings the balcony doors open wide.', // 13
    'Cool evening air rushes across the wooden floorboards and rustles the loose sketches.', // 13 -> 26
    'Her shoulders finally loosen as she leans against the stone railing overlooking the harbor.', // 14 -> 40
    'Far below, the ferry lights drift slowly across the dark water toward the pier.', // 14 -> 54
    'She taps her fingers once on the stone and glances back at you.', // 13 -> 67
    'Then she reaches for the porcelain teapot sitting beside the folded canvas chair near the doorway.', // 16 -> 83 (crosses 70!)
  ];
  const full = sentences.join(' ');

  // Direct streamCompleteReply check (Strawberry maxWords = 70)
  const emitted = [];
  const stream = async (_m, onToken, _s, p) => {
    for (const part of full.match(/\S+\s*/g)) onToken(part);
    p?.onFinish?.('stop');
    return full;
  };
  const result = await streamCompleteReply(stream, [{ role: 'user', content: 'hi' }], c => emitted.push(c), undefined, {
    minWords: 50, targetWords: 60, maxWords: 70, continuationMaxTokens: 128,
  });
  assert.equal(emitted.join(''), result.text);
  assert.equal(result.text, sentences.slice(0, 5).join(' '));
  assert.ok(!result.text.includes('reaches for the.'));

  // ReplyStreamCleaner check (same 83-word reply capped at 70)
  const cleanedDeltas = [];
  const cleaner = new ReplyStreamCleaner({
    intelligence: 6,
    maxWords: 70,
    onDelta: chunk => cleanedDeltas.push(chunk),
  });
  for (const part of full.match(/\S+\s*/g)) cleaner.push(part);
  const cleanedFinal = cleaner.finish();
  assert.equal(cleanedDeltas.join(''), cleanedFinal);
  assert.equal(cleanedFinal, sentences.slice(0, 5).join(' '));
});

// ---------------------------------------------------------------------------
// 3. Premium engine never remembers less than free (29 unsummarized messages)
// ---------------------------------------------------------------------------
test('premium Choco Hazelnut sends all 29 unsummarized messages instead of trimming to 17', async () => {
  const history = Array.from({ length: 28 }, (_, i) => ({
    id: `m${i + 1}`,
    conversationId: 'conv1',
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: i % 2 === 0
      ? `Turn ${i}: tell me more about detail_${i} in the quiet coastal archive tonight.`
      : `Reply ${i}: ` + Array.from({ length: 70 }, (_, j) => `story${i}w${j}`).join(' ') + '.',
    createdAt: t(10 + i),
  }));
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Long story', createdAt: t(1), updatedAt: t(2) }],
    history,
  });
  const harness = await openChatHarness({ store });
  try {
    const res = await withQuietConsole(() =>
      harness.chat('char', {
        conversationId: 'conv1',
        engineId: 'choco_hazelnut',
        message: 'Do you remember detail_0 from the beginning?',
      })
    );
    assert.equal(res.value.status, 200);
    const nonSystem = harness.captured[0].messages.filter(m => m.role === 'user' || m.role === 'assistant');
    assert.equal(nonSystem.length, 29, `expected all 29 unsummarized messages, got ${nonSystem.length}`);
    assert.match(nonSystem[0].content, /detail_0/);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 4. Requested repeats ("Say that again") are not stripped
// ---------------------------------------------------------------------------
test('requested repeats like "Say that again" preserve the repeated line instead of deleting it', async () => {
  assert.equal(isRepeatRequest('Say that again'), true);
  assert.equal(isRepeatRequest('Can you repeat that?'), true);
  assert.equal(isRepeatRequest('Dobara bolo please'), true);
  assert.equal(isRepeatRequest('फिर से बोलो'), true);
  assert.equal(isRepeatRequest("Don't repeat that"), false);
  assert.equal(isRepeatRequest('The rain started again.'), false);

  const priorLine = 'The archive doors stay locked after midnight and only the keeper holds the key.';
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
    history: [
      { id: 'u1', conversationId: 'conv1', role: 'user', content: 'When does it close?', createdAt: t(10) },
      { id: 'a1', conversationId: 'conv1', role: 'assistant', content: priorLine, createdAt: t(11) },
    ],
  });
  const repeatedReply = `*She leans closer.* ${priorLine}`;
  const harness = await openChatHarness({
    store,
    replyHandler: async (_messages, onChunk) => {
      onChunk?.(repeatedReply);
      return { text: repeatedReply, provider: 'test', finishReason: 'stop' };
    },
  });
  try {
    const res = await withQuietConsole(() =>
      harness.chat('char', { conversationId: 'conv1', message: 'Say that again.' })
    );
    assert.equal(res.value.status, 200);
    const final = parseEvents(res.value.text).find(e => e.type === 'reply_final');
    assert.ok(final);
    assert.equal(final.text, repeatedReply);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 5. Speaker handoff (supporting character taking over from main persona)
// ---------------------------------------------------------------------------
test('speaker handoff detects a supporting character taking over and yields the recency anchor', async () => {
  const handoff1 = detectSpeakerHandoff('*Abigail leaves the room and Amy takes over*', [], 'Abigail');
  assert.deepEqual(handoff1, { speaker: 'Amy', personaAbsent: true });

  const note1 = buildDirectorTailNote('*Abigail leaves the room and Amy takes over*', undefined, 'Abigail', []);
  assert.match(note1, /Speaker handoff: Amy has taken over this exchange while Abigail is away/);
  assert.match(note1, /"Amy: \.\.\."/);

  // Follow-up turn while Amy holds the floor after Abigail left.
  const followHistory = [
    { role: 'user', content: '*Abigail leaves the room and Amy takes over*' },
    { role: 'assistant', content: 'Amy: "Hey, Abigail just stepped out. Need something?"' },
  ];
  const handoff2 = detectSpeakerHandoff('Yeah, where did she go?', followHistory, 'Abigail');
  assert.deepEqual(handoff2, { speaker: 'Amy', personaAbsent: true });

  // Bringing Abigail back ends the handoff.
  assert.equal(detectSpeakerHandoff('*Abigail walks back in* Hey Abigail!', followHistory, 'Abigail'), null);

  // Works identically for any character names (generic, no hardcoded names).
  const genericHandoff = detectSpeakerHandoff('*Kaito steps out and Kenji answers instead*', [], 'Kaito Tanaka');
  assert.deepEqual(genericHandoff, { speaker: 'Kenji', personaAbsent: true });

  // Route-level check: when persona is absent during handoff, CHARACTER REMINDER
  // does not fight the speaker handoff director note.
  const store = createMemoryStore({
    character: { name: 'Abigail', personality: 'Warm and playful.' },
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
  });
  const harness = await openChatHarness({ store });
  try {
    const res = await withQuietConsole(() =>
      harness.chat('char', {
        conversationId: 'conv1',
        message: '*Abigail leaves and Amy takes over*',
      })
    );
    assert.equal(res.value.status, 200);
    const msgs = harness.captured[0].messages;
    assert.equal(msgs.some(m => m.role === 'system' && m.content.startsWith('CHARACTER REMINDER')), false);
    assert.ok(msgs.some(m => m.role === 'system' && /Speaker handoff: Amy has taken over/.test(m.content)));
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 6. NVIDIA timeout honors NVIDIA_TIMEOUT_SECONDS instead of cutting off at 10s
// ---------------------------------------------------------------------------
test('NVIDIA receives its full configured timeout instead of being aborted early by a smaller global default', async () => {
  let receivedTimeoutMs = 0;
  await withProviders({
    nvidiaKeys: [{ key: 'nv1', slot: 1 }],
    env: {
      PROVIDER_FIRST_TOKEN_BUDGET_MS: undefined,
      PROVIDER_HEDGE_DELAY_MS: '5000',
      PROVIDER_TOTAL_BUDGET_MS: '20000',
      NVIDIA_TIMEOUT_SECONDS: '14',
    },
    stubs: {
      nvidia: {
        streamNvidiaChat: async (_messages, onToken, _key, timeoutMs, signal, params) => {
          receivedTimeoutMs = timeoutMs;
          // Wait briefly and verify the scheduler did not abort prematurely.
          await new Promise(resolve => setTimeout(resolve, 25));
          assert.equal(signal.aborted, false);
          onToken('Answered cleanly.');
          params?.onFinish?.('stop');
          return 'Answered cleanly.';
        },
      },
    },
  }, async providers => {
    const res = await withQuietConsole(() =>
      providers.streamChatWithFallback([{ role: 'user', content: 'hi' }], () => {})
    );
    assert.equal(receivedTimeoutMs, 14000);
    assert.equal(res.value.text, 'Answered cleanly.');
  });
});

// ---------------------------------------------------------------------------
// 7. A reply that cleans down to nothing emits a fatal error (no silent blank)
// ---------------------------------------------------------------------------
test('a reply that cleans down to nothing emits a fatal error instead of a blank 200', async () => {
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
  });
  const harness = await openChatHarness({
    store,
    replyHandler: async (_messages, onChunk) => {
      const onlyMeta = '(OOC: internal debugging note only)';
      onChunk?.(onlyMeta);
      return { text: onlyMeta, provider: 'test', finishReason: 'stop' };
    },
  });
  try {
    const res = await withQuietConsole(() =>
      harness.chat('char', { conversationId: 'conv1', message: 'Hello?' })
    );
    assert.equal(res.value.status, 200);
    const events = parseEvents(res.value.text);
    const fatal = events.find(e => e.type === 'fatal');
    assert.ok(fatal, 'fatal event emitted when reply cleans down to empty');
    assert.equal(events.some(e => e.type === 'reply_final'), false);
    assert.equal(store.messages.filter(m => m.role === 'assistant').length, 0);
  } finally {
    await harness.close();
  }

  // Also verify SentenceStage keeps original text if all sentences matched prior
  // and MarkupStage never double-wraps asterisks arriving later in a quoted reply.
  const repeatOnly = 'The archive doors are locked tonight.';
  const cleaner = new ReplyStreamCleaner({ recentAssistant: [repeatOnly], maxWords: 70 });
  cleaner.push(repeatOnly);
  assert.equal(cleaner.finish(), repeatOnly);

  const mixedQuoteAndAsterisk = '"Hello."\n\n*She waves.*';
  const cleaner2 = new ReplyStreamCleaner({ maxWords: 70 });
  cleaner2.push('"Hello."');
  cleaner2.push('\n\n*She waves.*');
  assert.equal(cleaner2.finish(), mixedQuoteAndAsterisk);
});

// ---------------------------------------------------------------------------
// 9 & 10. Memory summaries reject refusals and scale token caps for Hindi/Devanagari
// ---------------------------------------------------------------------------
test('summarizeWithFallback rejects model refusals and falls back to the next provider', async () => {
  await withProviders({
    nvidiaKeys: [{ key: 'refuser', slot: 1 }, { key: 'good', slot: 2 }],
    stubs: {
      nvidia: {
        completeNvidiaChat: async (_messages, key) => {
          if (key === 'refuser') return "I\u2019m sorry, I can\u2019t assist with summarizing explicit content.";
          return 'Facts: They talked at the harbor. Scene: Evening by the pier.';
        },
      },
    },
  }, async providers => {
    const res = await withQuietConsole(() =>
      providers.summarizeWithFallback('', [{ role: 'user', content: 'summarize' }])
    );
    assert.equal(res.value, 'Facts: They talked at the harbor. Scene: Evening by the pier.');
  });

  // When every provider refuses, summarization fails without returning the refusal text.
  await withProviders({
    nvidiaKeys: [{ key: 'refuser', slot: 1 }],
    stubs: {
      nvidia: {
        completeNvidiaChat: async () => "I can't help with that request.",
      },
    },
  }, async providers => {
    await withQuietConsole(async () => {
      await assert.rejects(
        () => providers.summarizeWithFallback('', [{ role: 'user', content: 'summarize' }]),
        /No provider completed the memory update/
      );
    });
  });
});

test('Hindi/Devanagari summaries and replies get scaled token budgets instead of English caps', async () => {
  const hindiText = 'तुम कहाँ जा रहे हो? मुझे भी साथ ले चलो, आज बारिश बहुत तेज़ है।';
  assert.equal(maxTokensForSummary(5, 'Plain English transcript.'), 320);
  assert.ok(maxTokensForSummary(5, hindiText) >= 960);
  assert.ok(maxTokensForSummary(6, hindiText) >= 1400);
  assert.ok(maxTokensForSummary(10, hindiText) >= 1900);

  const enPlan = planReply(6, 'Where are you going tonight?');
  const hiPlan = planReply(6, hindiText);
  const hiPlusPlan = planReply(10, hindiText);
  assert.equal(enPlan.maxTokens, 144);
  assert.equal(hiPlan.maxTokens, 432);
  assert.equal(hiPlusPlan.maxTokens, 768);
  assert.ok(hiPlan.continuationMaxTokens >= 384);

  // Even a short follow-up in a Hindi chat inherits the scaled budget from recent history.
  const followPlan = planReply(6, 'हाँ?', '', { recentText: hindiText });
  assert.equal(followPlan.maxTokens, 432);

  // Verify summarizeConversation passes the scaled maxTokens to the provider.
  let seenSummaryMaxTokens = 0;
  await withProviders({
    nvidiaKeys: [{ key: 'nv1', slot: 1 }],
    stubs: {
      nvidia: {
        completeNvidiaChat: async (_messages, _key, _timeout, params) => {
          seenSummaryMaxTokens = params?.maxTokens ?? 0;
          return 'तथ्य: दोनों बारिश में घर लौट रहे हैं।';
        },
      },
    },
  }, async providers => {
    await providers.summarizeConversation(
      { name: 'Meera' },
      '',
      [{ role: 'user', content: hindiText }],
      false,
      10
    );
    assert.ok(seenSummaryMaxTokens >= 1900, `expected >= 1900 tokens for Hindi summary, got ${seenSummaryMaxTokens}`);
  });
});

// ---------------------------------------------------------------------------
// 11. Edited or swiped-away assistant text does not stay in memorySummary
// ---------------------------------------------------------------------------
test('editing or swiping an assistant message inside the summarized prefix invalidates the stale summary', async () => {
  // Swipe case
  {
    const store = createMemoryStore({
      conversations: [{
        id: 'conv1', title: 'Story',
        memorySummary: 'Summary mentioning Variant A secret.',
        summarizedThrough: 2,
        createdAt: t(1), updatedAt: t(2),
      }],
      history: [
        { id: 'u1', conversationId: 'conv1', role: 'user', content: 'Tell me.', createdAt: t(10) },
        {
          id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'Variant A secret.',
          variantsJson: JSON.stringify(['Variant A secret.', 'Variant B completely different.']),
          activeVariant: 0, createdAt: t(11),
        },
        { id: 'u2', conversationId: 'conv1', role: 'user', content: 'Next turn.', createdAt: t(12) },
      ],
    });
    const harness = await openChatHarness({ store });
    try {
      const res = await harness.request('/chat/char/messages/a1/swipe', { method: 'POST', body: { index: 1 } });
      assert.equal(res.status, 200);
      const conv = store.conversations.find(c => c.id === 'conv1');
      assert.equal(conv.memorySummary, '');
      assert.equal(conv.summarizedThrough, 0);
    } finally {
      await harness.close();
    }
  }

  // Assistant edit case
  {
    const store = createMemoryStore({
      conversations: [{
        id: 'conv1', title: 'Story',
        memorySummary: 'Summary mentioning old wording.',
        summarizedThrough: 2,
        createdAt: t(1), updatedAt: t(2),
      }],
      history: [
        { id: 'u1', conversationId: 'conv1', role: 'user', content: 'Tell me.', createdAt: t(10) },
        { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'Old wording.', createdAt: t(11) },
        { id: 'u2', conversationId: 'conv1', role: 'user', content: 'Next turn.', createdAt: t(12) },
      ],
    });
    const harness = await openChatHarness({ store });
    try {
      const res = await harness.request('/chat/char/messages/a1', {
        method: 'PATCH',
        body: { content: 'New edited wording.' },
      });
      assert.equal(res.status, 200);
      const conv = store.conversations.find(c => c.id === 'conv1');
      assert.equal(conv.memorySummary, '');
      assert.equal(conv.summarizedThrough, 0);
    } finally {
      await harness.close();
    }
  }
});

// ---------------------------------------------------------------------------
// 13. "Forget memory" keeps earlier unsummarized messages including last reply
// ---------------------------------------------------------------------------
test('forget memory clears summary and pins while keeping the character last reply visible to the model', async () => {
  const store = createMemoryStore({
    conversations: [{
      id: 'conv1', title: 'Story',
      memorySummary: 'Old summary from turns 1-2.',
      summarizedThrough: 2,
      createdAt: t(1), updatedAt: t(2),
    }],
    history: [
      { id: 'u1', conversationId: 'conv1', role: 'user', content: 'Ancient turn one.', createdAt: t(10) },
      { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'Ancient reply one.', createdAt: t(11) },
      { id: 'u2', conversationId: 'conv1', role: 'user', content: 'Recent question.', createdAt: t(12) },
      { id: 'a2', conversationId: 'conv1', role: 'assistant', content: 'Character last reply right here.', createdAt: t(13) },
    ],
    pins: [{ id: 'p1', conversationId: 'conv1', content: 'Pinned fact' }],
  });
  const harness = await openChatHarness({ store });
  try {
    const forget = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { conversationId: 'conv1', forget: true },
    });
    assert.equal(forget.status, 200);
    assert.deepEqual(forget.json, { memorySummary: '', summarizedThrough: 2 });

    const next = await withQuietConsole(() =>
      harness.chat('char', { conversationId: 'conv1', message: 'What did you mean by that?' })
    );
    assert.equal(next.value.status, 200);
    const sent = harness.captured[0].messages;
    assert.doesNotMatch(sent[0].content, /Old summary from turns 1-2/);
    assert.doesNotMatch(sent[0].content, /Pinned fact/);
    assert.ok(sent.some(m => m.role === 'assistant' && m.content === 'Character last reply right here.'));
    assert.ok(sent.some(m => m.role === 'user' && m.content === 'Recent question.'));
    assert.equal(sent.some(m => m.content === 'Ancient turn one.'), false);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 14. Failed edit reply preserves the original message and all trailing history
// ---------------------------------------------------------------------------
test('editing a message does not delete trailing history when generating the replacement reply fails', async () => {
  const store = createMemoryStore({
    conversations: [{
      id: 'conv1', title: 'Story',
      memorySummary: 'Existing story memory.',
      summarizedThrough: 2,
      createdAt: t(1), updatedAt: t(2),
    }],
    history: [
      { id: 'u1', conversationId: 'conv1', role: 'user', content: 'Original first message.', createdAt: t(10) },
      { id: 'a1', conversationId: 'conv1', role: 'assistant', content: 'Original first reply.', createdAt: t(11) },
      { id: 'u2', conversationId: 'conv1', role: 'user', content: 'Follow-up message.', createdAt: t(12) },
      { id: 'a2', conversationId: 'conv1', role: 'assistant', content: 'Follow-up reply.', createdAt: t(13) },
    ],
  });
  const harness = await openChatHarness({
    store,
    replyHandler: async () => {
      throw new Error('all providers down');
    },
  });
  try {
    const res = await withQuietConsole(() =>
      harness.chat('char', {
        conversationId: 'conv1',
        editMessageId: 'u1',
        editContent: 'Edited first message.',
      })
    );
    assert.equal(res.value.status, 200);
    assert.ok(parseEvents(res.value.text).some(e => e.type === 'fatal'));

    // Every message and the existing summary must remain completely intact!
    assert.deepEqual(store.messages.map(m => m.id), ['u1', 'a1', 'u2', 'a2']);
    assert.equal(store.messages.find(m => m.id === 'u1').content, 'Original first message.');
    const conv = store.conversations.find(c => c.id === 'conv1');
    assert.equal(conv.memorySummary, 'Existing story memory.');
    assert.equal(conv.summarizedThrough, 2);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 16. Two concurrent requests on first open create only one default story
// ---------------------------------------------------------------------------
test('concurrent first-open requests coalesce and create only a single default story', async () => {
  const store = createMemoryStore();
  // Inject a slight delay into conversation.create to reliably expose races.
  const origCreate = store.prisma.conversation.create;
  store.prisma.conversation.create = async args => {
    await new Promise(resolve => setTimeout(resolve, 25));
    return origCreate(args);
  };
  const harness = await openChatHarness({ store });
  try {
    const [chatA, chatB, mem] = await Promise.all([
      harness.request('/chat/char'),
      harness.request('/chat/char'),
      harness.request('/chat/char/memory'),
    ]);
    assert.equal(chatA.status, 200);
    assert.equal(chatB.status, 200);
    assert.equal(mem.status, 200);
    assert.equal(store.conversations.length, 1, `expected 1 default story, got ${store.conversations.length}`);
    assert.equal(chatA.json.conversation.id, chatB.json.conversation.id);
    assert.equal(chatA.json.conversation.id, mem.json.conversationId);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 17. Failed relationship lookup does not emit "fatal" after reply is saved
// ---------------------------------------------------------------------------
test('a failed relationship lookup does not show reply failed after the reply was already saved', async () => {
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
  });
  const origCount = store.prisma.message.count;
  let failNextCount = false;
  store.prisma.message.count = async args => {
    if (failNextCount) throw new Error('transient DB glitch during relationship lookup');
    return origCount(args);
  };
  const harness = await openChatHarness({
    store,
    replyHandler: async (_messages, onChunk) => {
      onChunk?.('Saved reply text.');
      failNextCount = true;
      return { text: 'Saved reply text.', provider: 'test', finishReason: 'stop' };
    },
  });
  try {
    const res = await withQuietConsole(() =>
      harness.chat('char', { conversationId: 'conv1', message: 'Hello!' })
    );
    assert.equal(res.value.status, 200);
    const events = parseEvents(res.value.text);
    const final = events.find(e => e.type === 'reply_final');
    assert.ok(final, 'reply_final emitted');
    assert.equal(final.text, 'Saved reply text.');
    assert.equal(events.some(e => e.type === 'fatal'), false, 'must NOT emit fatal after reply is saved');
    assert.equal(store.messages.filter(m => m.role === 'assistant').at(-1).content, 'Saved reply text.');
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 18. Chat history loading supports cursor pagination
// ---------------------------------------------------------------------------
test('GET /chat/:characterId paginates long history with default limit and before cursor', async () => {
  const history = Array.from({ length: 130 }, (_, i) => ({
    id: `msg_${String(i + 1).padStart(3, '0')}`,
    conversationId: 'conv1',
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `Message ${i + 1}`,
    createdAt: t(10 + i),
  }));
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Long chat', createdAt: t(1), updatedAt: t(2) }],
    history,
  });
  const harness = await openChatHarness({ store });
  try {
    // Default open returns latest 100 in chronological order with hasMore + nextCursor.
    const page1 = await harness.request('/chat/char?conversationId=conv1');
    assert.equal(page1.status, 200);
    assert.equal(page1.json.messages.length, 100);
    assert.equal(page1.json.messages[0].id, 'msg_031');
    assert.equal(page1.json.messages[99].id, 'msg_130');
    assert.equal(page1.json.hasMore, true);
    assert.equal(page1.json.nextCursor, 'msg_031');
    assert.deepEqual(page1.json.pagination, { limit: 100, hasMore: true, nextCursor: 'msg_031' });

    // Load older page with custom limit=20.
    const page2 = await harness.request(`/chat/char?conversationId=conv1&limit=20&before=${page1.json.nextCursor}`);
    assert.equal(page2.status, 200);
    assert.equal(page2.json.messages.length, 20);
    assert.equal(page2.json.messages[0].id, 'msg_011');
    assert.equal(page2.json.messages[19].id, 'msg_030');
    assert.equal(page2.json.hasMore, true);
    assert.equal(page2.json.nextCursor, 'msg_011');

    // Final page reaches the beginning of the chat cleanly.
    const page3 = await harness.request(`/chat/char?conversationId=conv1&limit=20&before=${page2.json.nextCursor}`);
    assert.equal(page3.status, 200);
    assert.equal(page3.json.messages.length, 10);
    assert.equal(page3.json.messages[0].id, 'msg_001');
    assert.equal(page3.json.messages[9].id, 'msg_010');
    assert.equal(page3.json.hasMore, false);
    assert.equal(page3.json.nextCursor, null);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 19. iPhone Safari login cookie options (same-site proxy vs cross-site CHIPS)
// ---------------------------------------------------------------------------
test('sessionCookieOptions uses first-party SameSite=Lax when proxied/same-site and Partitioned when cross-site', () => {
  const savedEnv = {
    NODE_ENV: process.env.NODE_ENV,
    COOKIE_DOMAIN: process.env.COOKIE_DOMAIN,
    COOKIE_SAME_SITE: process.env.COOKIE_SAME_SITE,
  };
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.COOKIE_DOMAIN;
    delete process.env.COOKIE_SAME_SITE;

    // Direct cross-site request to Render: SameSite=None; Secure; Partitioned.
    const crossOpts = sessionCookieOptions({
      headers: { 'sec-fetch-site': 'cross-site', origin: 'https://app.netlify.app', host: 'api.onrender.com' },
      secure: true,
    });
    assert.equal(crossOpts.sameSite, 'none');
    assert.equal(crossOpts.secure, true);
    assert.equal(crossOpts.partitioned, true);

    // Same-origin / proxied request (e.g. Netlify _redirects): first-party SameSite=Lax; Secure.
    const sameOriginOpts = sessionCookieOptions({
      headers: { 'sec-fetch-site': 'same-origin', origin: 'https://app.example.com', host: 'app.example.com' },
      secure: true,
    });
    assert.equal(sameOriginOpts.sameSite, 'lax');
    assert.equal(sameOriginOpts.secure, true);
    assert.equal(sameOriginOpts.partitioned, undefined);

    // Shared custom root domain via COOKIE_DOMAIN.
    process.env.COOKIE_DOMAIN = '.example.com';
    const domainOpts = sessionCookieOptions({
      headers: { origin: 'https://app.example.com', host: 'api.example.com' },
      secure: true,
    });
    assert.equal(domainOpts.sameSite, 'lax');
    assert.equal(domainOpts.domain, '.example.com');
    assert.equal(domainOpts.secure, true);

    // setSessionCookie forwards options cleanly to res.cookie.
    let recorded;
    setSessionCookie({ cookie: (name, val, opts) => { recorded = { name, val, opts }; } }, 'jwt-tok', {
      headers: { 'sec-fetch-site': 'same-origin' },
      secure: true,
    });
    assert.equal(recorded.name, 'session');
    assert.equal(recorded.val, 'jwt-tok');
    assert.equal(recorded.opts.sameSite, 'lax');
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// ---------------------------------------------------------------------------
// 20. Failover resets ReplyStreamCleaner so Provider 1's dead chunks never leak
// ---------------------------------------------------------------------------
test('provider failover resets streamCleaner and rawSeen before streaming replacement reply', async () => {
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
  });
  const harness = await openChatHarness({
    store,
    replyHandler: async (_messages, onChunk, _params, onFailover) => {
      onChunk?.('Aborted provider one opening. ');
      onFailover?.('NVIDIA #1', 'Groq #1');
      onChunk?.('Clean replacement reply from provider two.');
      return { text: 'Clean replacement reply from provider two.', provider: 'Groq #1', finishReason: 'stop' };
    },
  });
  try {
    const res = await withQuietConsole(() =>
      harness.chat('char', { conversationId: 'conv1', message: 'Hi!' })
    );
    assert.equal(res.value.status, 200);
    const events = parseEvents(res.value.text);
    assert.ok(events.some(e => e.type === 'failover'));
    const final = events.find(e => e.type === 'reply_final');
    assert.ok(final);
    assert.equal(final.text, 'Clean replacement reply from provider two.');
    assert.doesNotMatch(final.text, /Aborted provider one/);
    assert.equal(store.messages.filter(m => m.role === 'assistant').at(-1).content, 'Clean replacement reply from provider two.');
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 21. ReplyEmitter flushes buffered sentence cleanly on finishReason === "length"
// ---------------------------------------------------------------------------
test('streamCompleteReply flushes held mid-sentence buffer before token-limit continuation', async () => {
  const seen = [];
  let calls = 0;
  const firstPart =
    'One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen. ' +
    'Seventeen eighteen nineteen twenty';
  const res = await streamCompleteReply(
    async (messages, onToken, _signal, params) => {
      calls++;
      if (calls === 1) {
        onToken(firstPart);
        params?.onFinish?.('length');
        return firstPart;
      }
      const prevAssistant = messages.filter(m => m.role === 'assistant').at(-1)?.content || '';
      assert.ok(prevAssistant.endsWith('twenty'), `expected continuation anchor to include buffered tail, got: ${prevAssistant}`);
      const continuation = 'Seventeen eighteen nineteen twenty twenty-one done.';
      onToken(continuation);
      params?.onFinish?.('stop');
      return continuation;
    },
    [{ role: 'user', content: 'Go on.' }],
    chunk => seen.push(chunk),
    undefined,
    { maxWords: 30, minWords: 10 }
  );
  assert.equal(calls, 2);
  assert.equal(res.text, `${firstPart} twenty-one done.`);
  assert.equal(seen.join(''), res.text);
});

// ---------------------------------------------------------------------------
// 22. POST /memory/pins enforces the 100-pin limit matching listPinRows
// ---------------------------------------------------------------------------
test('POST /memory/pins rejects adding a 101st pin instead of creating invisible rows', async () => {
  const pins = Array.from({ length: 100 }, (_, i) => ({
    id: `p_${i + 1}`,
    conversationId: 'conv1',
    content: `Pinned fact ${i + 1}`,
  }));
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Story', createdAt: t(1), updatedAt: t(2) }],
    pins,
  });
  const harness = await openChatHarness({ store });
  try {
    const res = await harness.request('/chat/char/memory/pins', {
      method: 'POST',
      body: { conversationId: 'conv1', content: 'Pin number 101' },
    });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /100/);
    assert.equal(store.pins.length, 100);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 23. No dangling mid-dialogue cutoffs ("Now you — " She tilts her head.)
// ---------------------------------------------------------------------------
test('word ceiling and streaming emitters never stop right after an interrupted em-dash dialogue beat', async () => {
  assert.equal(endsAfterInterruptedDialogue('"I ain\'t mad at the show, but — " She snorts.'), true);
  assert.equal(endsAfterInterruptedDialogue('"Now you — " She tilts her head, studying you.'), true);
  assert.equal(
    endsAfterInterruptedDialogue('"Now you — " She tilts her head, studying you. " — tell me what is wrong."'),
    false
  );
  assert.equal(endsAfterInterruptedDialogue('"Shoot, babe. " She sets the mug down.'), false);

  // Spaced closing quotes ("Shoot, babe. ") are still recognized as sentence boundaries.
  const spaced = '"Shoot, babe. " She sets the mug down.';
  const spacedEnds = replySentenceEnds(spaced, true);
  assert.equal(spacedEnds.length, 2);
  assert.equal(spaced.slice(0, spacedEnds[0]), '"Shoot, babe. "');

  const opening =
    'She leans in a fraction, forearms resting on the table beside your plate. ' +
    'Her hand brushes the back of yours, light and steady against the wood. ' +
    '"That ain\'t nothing at all." ';
  const interruptedPair =
    '"Now you — " She tilts her head, studying you. ' +
    '" — tell me what is actually going through your mind right now before the eggs get cold."';
  const full = opening + interruptedPair;

  // Ceiling of 42 words falls right between "studying you." (39 words) and the
  // end of the continuation quote (~55 words): must drop the dangling opener
  // cleanly and end on "That ain't nothing at all." instead of "studying you."
  const clamped = clampReplyToWordCeiling(full, 42, 20);
  assert.equal(clamped, opening.trim());
  assert.ok(!clamped.includes('Now you'));

  const streamed = [];
  const res = await streamCompleteReply(
    async (_m, onToken, _s, p) => {
      for (const tok of full.match(/\S+\s*/g)) onToken(tok);
      p?.onFinish?.('stop');
      return full;
    },
    [{ role: 'user', content: 'Tell me.' }],
    c => streamed.push(c),
    undefined,
    { maxWords: 42, minWords: 20 }
  );
  assert.equal(streamed.join(''), res.text);
  assert.equal(res.text, opening.trim());

  const cleanerDeltas = [];
  const cleaner = new ReplyStreamCleaner({ maxWords: 42, onDelta: c => cleanerDeltas.push(c) });
  for (const tok of full.match(/\S+\s*/g)) cleaner.push(tok);
  const cleanedFinal = cleaner.finish();
  assert.equal(cleanerDeltas.join(''), cleanedFinal);
  assert.equal(cleanedFinal, opening.trim());
});

// ---------------------------------------------------------------------------
// 24. Stray spaces inside closing/opening quotes are cleaned in stream & batch
// ---------------------------------------------------------------------------
test('cleanQuoteSpacing and ReplyStreamCleaner strip stray spaces inside quotes around punctuation', () => {
  const raw = '"Oh, " she says. "Shoot, babe. " She laughs. " — real cute, babe. " "Nothing? "';
  const expected = '"Oh," she says. "Shoot, babe." She laughs. "— real cute, babe." "Nothing?"';
  assert.equal(cleanQuoteSpacing(raw), expected);
  assert.equal(cleanQuoteSpacing(expected), expected);

  // Batch polishReply & streaming ReplyStreamCleaner both clean stray quote spaces.
  assert.equal(polishReply('*She grins.* "Fine, " "You got me. "'), '*She grins.* "Fine," "You got me."');

  const deltas = [];
  const cleaner = new ReplyStreamCleaner({ maxWords: 120, onDelta: c => deltas.push(c) });
  for (const part of [
    '*She laughs.* ',
    '"Oh, ',
    '" she says. ',
    '"Shoot, babe. ',
    '" ',
    '" ',
    '— real cute. ',
    '"',
  ]) {
    cleaner.push(part);
  }
  const final = cleaner.finish();
  assert.equal(deltas.join(''), final);
  assert.equal(final, '*She laughs.* "Oh," she says. "Shoot, babe." "— real cute."');

  // Inches like 6' 2" do not confuse quote tracking.
  assert.equal(cleanQuoteSpacing('He is 6\' 2" tall. "Yeah, " she smiles.'), 'He is 6\' 2" tall. "Yeah," she smiles.');
});

// ---------------------------------------------------------------------------
// 25. Turn director catches novel-style unmarked beats, slop tics, pet names & dash stutters
// ---------------------------------------------------------------------------
test('turnDirector catches unasterisked third-person beats, repeated gestures, overused pet names, and dash stutters', () => {
  const turns = [
    { role: 'user', content: 'hey whats for breakfast' },
    {
      role: 'assistant',
      content:
        'The table creaks under your weight. Blue eyes flick up, a crooked smile tugging one corner of her mouth.\n\n' +
        '"I was just — " she says, voice unhurried. " — fixing eggs, babe." She tilts her head, studying you.',
    },
    { role: 'user', content: 'can i ask you something' },
    {
      role: 'assistant',
      content:
        'She studies you for a beat before she schools her expression back into calm. She exhales through her nose.\n\n' +
        '"Fine," she murmurs, voice unhurried. "And you — " She tilts her head. " — got good eyes, babe."',
    },
    { role: 'user', content: 'really like what' },
    {
      role: 'assistant',
      content:
        'She snorts, a faint smile tugging one corner of her mouth. Her thumb traces slow circles on your hand.\n\n' +
        '"Nothing?" She leans in, voice unhurried. "You got this — " She gestures. " — us, babe."',
    },
    { role: 'user', content: 'tell me more about that right now' },
  ];

  // Unasterisked novel openings ("The table creaks...", "She studies...", "She snorts...")
  // are recognized as action openings and unmarked action beats.
  const shape1 = analyzeReply(turns[1].content, 'Abigail');
  const shape2 = analyzeReply(turns[3].content, 'Abigail');
  const shape3 = analyzeReply(turns[5].content, 'Abigail');
  assert.equal(shape1.opening, 'action');
  assert.equal(shape2.opening, 'action');
  assert.equal(shape3.opening, 'action');
  assert.ok(shape1.unmarkedActions >= 1 && shape2.unmarkedActions >= 1 && shape3.unmarkedActions >= 1);

  const steers = planTurnSteers({ history: turns, latestUserText: 'tell me more about that right now', characterName: 'Abigail' });
  const ids = steers.map(s => s.id);
  assert.ok(ids.includes('format_actions'), `expected format_actions in ${ids}`);
  assert.ok(ids.includes('open_action_run') || ids.includes('structure_run'), `expected action opening steer in ${ids}`);
  assert.ok(ids.includes('pet_name_run'), `expected pet_name_run in ${ids}`);
  assert.ok(ids.includes('dash_stutter'), `expected dash_stutter in ${ids}`);
  const retireText = steers.find(s => s.id === 'retire')?.text ?? '';
  assert.match(retireText, /tilting head|crooked smile|studying|unhurried/i);
  const petText = steers.find(s => s.id === 'pet_name_run')?.text ?? '';
  assert.match(petText, /"babe"/i);
});

// ---------------------------------------------------------------------------
// 26. Normal turns keep the full Choco Hazelnut floor & paragraph/quote layout
// ---------------------------------------------------------------------------
test('normal Choco Hazelnut turns enforce the word floor and multi-paragraph quoted layout, and wall_of_text fires on single-block replies', () => {
  const plan = planReply(10, 'mom if u dont mind *i grab her ass* you look soo good today');
  assert.equal(plan.beat, 'normal');
  assert.equal(plan.minWords, 105);
  assert.match(plan.lengthReminder, /Do not stop short of 105/);
  assert.match(plan.lengthReminder, /2\u20133/);
  assert.match(plan.lengthReminder, /"quotes"/);
  assert.doesNotMatch(plan.lengthReminder, /keep a brief greeting or one-line turn natural/);

  const singleBlock =
    '*She sets her fork down with a soft click and folds her hands, meeting your eyes without flinching.* ' +
    "Ain't nothing to be ashamed of, sweetheart. I was checking on you—like I always have. " +
    '*A slow, knowing smile curves her mouth.* And if you enjoyed the view, well... I enjoyed watching too.';
  const steers = planTurnSteers({
    history: [
      { role: 'user', content: 'yeah i saw you watching me earlier today' },
      { role: 'assistant', content: singleBlock },
      { role: 'user', content: 'really you did not mind at all?' },
    ],
    latestUserText: 'really you did not mind at all?',
    characterName: 'Abigail',
  });
  assert.ok(steers.some(s => s.id === 'wall_of_text'), `expected wall_of_text in ${steers.map(s => s.id)}`);
});

// ---------------------------------------------------------------------------
// 27. PUT /memory preserves long summaries up to 8000 chars (no 4000 truncation)
// ---------------------------------------------------------------------------
test('PUT /memory preserves summaries up to 8000 characters without truncating at 4000', async () => {
  const store = createMemoryStore({
    conversations: [{ id: 'conv1', title: 'Long story', createdAt: t(1), updatedAt: t(2) }],
  });
  const harness = await openChatHarness({ store });
  try {
    const longSummary = 'Story beat. '.repeat(500).trim(); // ~6000 chars (> 4000, < 8000)
    assert.ok(longSummary.length > 5000 && longSummary.length < 8000);
    const res = await harness.request('/chat/char/memory', {
      method: 'PUT',
      body: { conversationId: 'conv1', memorySummary: longSummary },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.memorySummary, longSummary);
    assert.equal(store.conversations[0].memorySummary, longSummary);
  } finally {
    await harness.close();
  }
});
