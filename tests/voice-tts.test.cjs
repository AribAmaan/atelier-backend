const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { replaceModules } = require('./helpers/chatHarness.cjs');

const groqPath = path.resolve(__dirname, '../dist/lib/providers/groq');
const mediaPath = path.resolve(__dirname, '../dist/lib/providers/mediaHttp');
const ttsPath = path.resolve(__dirname, '../dist/lib/providers/tts');

function withEnv(values, fn) {
  const saved = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function loadTts(options = {}) {
  const state = {
    groqCalls: [],
    mediaCalls: [],
    groqImpl: options.groqImpl ?? (async (text, voice) => Buffer.from(`groq:${voice}:${text}`)),
    mediaImpl: options.mediaImpl ?? (async () => ({ body: Buffer.from('media-audio'), contentType: 'audio/mpeg' })),
    splitImpl: options.splitImpl ?? (text => [text]),
  };
  const groqMock = {
    TTS_VOICES: ['autumn', 'diana', 'hannah', 'austin', 'daniel', 'troy'],
    getGroqKeys: () => {
      const keys = [];
      if (process.env.GROQ_API_KEY) keys.push({ key: process.env.GROQ_API_KEY, slot: 1 });
      if (process.env.GROQ_API_KEY_2) keys.push({ key: process.env.GROQ_API_KEY_2, slot: 2 });
      return keys;
    },
    splitForSpeech: text => state.splitImpl(text),
    concatWavBuffers: buffers => Buffer.concat(buffers),
    synthesizeGroqSpeech: async (...args) => {
      state.groqCalls.push(args);
      return state.groqImpl(...args);
    },
  };
  const mediaMock = {
    requestMediaResource: async (...args) => {
      state.mediaCalls.push(args);
      return state.mediaImpl(...args);
    },
  };
  delete require.cache[require.resolve(ttsPath)];
  const restore = replaceModules([
    [groqPath, groqMock],
    [mediaPath, mediaMock],
  ]);
  let tts;
  try {
    tts = require(ttsPath);
  } catch (error) {
    restore();
    throw error;
  }
  return {
    tts,
    state,
    cleanup: () => {
      delete require.cache[require.resolve(ttsPath)];
      restore();
    },
  };
}

async function silenceConsole(fn) {
  const originalWarn = console.warn;
  const originalError = console.error;
  const originalLog = console.log;
  const logs = [];
  console.warn = (...args) => logs.push(['warn', args.join(' ')]);
  console.error = (...args) => logs.push(['error', args.join(' ')]);
  console.log = (...args) => logs.push(['log', args.join(' ')]);
  try {
    return { value: await fn(logs), logs };
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
    console.log = originalLog;
  }
}

test('voice catalog exposes server-owned entries and copies are isolated', () => {
  const { tts, cleanup } = loadTts();
  try {
    const catalog = tts.listVoiceCatalog();
    assert.ok(catalog.length >= 18);
    assert.deepEqual([...new Set(catalog.map(v => v.provider))].sort(), ['elevenlabs', 'groq', 'openai']);
    for (const voice of catalog) {
      assert.equal(voice.multilingual, voice.provider !== 'groq', `${voice.id} multilingual flag`);
      assert.ok(voice.id && voice.providerVoiceId && voice.label && voice.description);
      assert.ok(tts.isCatalogVoiceId(voice.id));
      assert.ok(tts.isCatalogVoiceId(`  ${voice.id}  `));
      assert.equal(tts.getCatalogVoice(voice.id).id, voice.id);
    }
    assert.equal(tts.isCatalogVoiceId('openai-bogus'), false);
    assert.equal(tts.isCatalogVoiceId(''), false);
    assert.equal(tts.isCatalogVoiceId(null), false);
    assert.equal(tts.isCatalogVoiceId(42), false);
    assert.equal(tts.getCatalogVoice('missing'), undefined);

    const originalLength = catalog.length;
    catalog[0].label = 'Mutated';
    catalog.pop();
    const fresh = tts.listVoiceCatalog();
    assert.equal(fresh.length, originalLength);
    assert.notEqual(fresh[0].label, 'Mutated');
  } finally {
    cleanup();
  }
});

test('speech language detection and action stripping handle English, Hinglish, Devanagari, and narration', () => {
  const { tts, cleanup } = loadTts();
  try {
    assert.equal(tts.detectSpeechLanguage('Hello there, how are you?'), 'en');
    assert.equal(tts.detectSpeechLanguage('The main thing is to see it.'), 'en');
    assert.equal(tts.detectSpeechLanguage('Mujhe paani chahiye yaar.'), 'hinglish');
    assert.equal(tts.detectSpeechLanguage('kya haal hai'), 'hinglish');
    assert.equal(tts.detectSpeechLanguage('मुझे पानी चाहिए'), 'hi');
    assert.equal(tts.detectSpeechLanguage(''), 'en');

    assert.equal(tts.stripActionsForSpeech('*She smiles.* Hello there.'), 'Hello there.');
    // Double asterisks are action/narration markers too, matching roleplay input.
    assert.equal(tts.stripActionsForSpeech('**She nods.** Hello **world**!'), 'Hello!');
    assert.equal(tts.stripActionsForSpeech('Hello *waves* there'), 'Hello there');
    assert.equal(tts.stripActionsForSpeech('Hello *unclosed wave'), 'Hello');
    assert.equal(tts.stripActionsForSpeech('*She smiles and waves.*'), '');
    // Nested markers are stripped while the words between them stay speakable.
    assert.equal(tts.stripActionsForSpeech('**bold *inner* text**'), 'bold text');
    assert.equal(tts.stripActionsForSpeech('Wait *nods* , listen.'), 'Wait, listen.');
  } finally {
    cleanup();
  }
});

test('character voice selection is deterministic, language-aware, and explicit catalog ids win', async () => {
  const { tts, cleanup } = loadTts();
  try {
    const groqVoice = tts.deterministicVoiceForProvider('char-1:Mira', 'groq');
    assert.equal(groqVoice.provider, 'groq');
    assert.equal(tts.deterministicVoiceForProvider('char-1:Mira', 'groq').id, groqVoice.id);
    const elevenVoice = tts.deterministicVoiceForProvider('char-1:Mira', 'elevenlabs');
    assert.equal(elevenVoice.provider, 'elevenlabs');
    assert.equal(elevenVoice.multilingual, true);

    const seen = new Set();
    for (let i = 0; i < 40; i++) {
      seen.add(tts.deterministicVoiceForProvider(`character-${i}:Name`, 'groq').id);
    }
    assert.ok(seen.size > 1, 'different characters spread across the catalog');

    const enDefault = tts.resolveCharacterVoiceId({ characterId: 'char-1', characterName: 'Mira', language: 'en' });
    assert.match(enDefault, /^groq-/);
    assert.equal(enDefault, tts.resolveCharacterVoiceId({ characterId: 'char-1', characterName: 'Mira', language: 'en' }));
    const hiDefault = tts.resolveCharacterVoiceId({ characterId: 'char-1', characterName: 'Mira', language: 'hinglish' });
    assert.match(hiDefault, /^elevenlabs-/);
    assert.equal(
      tts.resolveCharacterVoiceId({ characterId: 'char-1', characterName: 'Mira', language: 'hi', voiceId: 'openai-nova' }),
      'openai-nova'
    );
    // Unknown explicit voice ids are ignored rather than trusted.
    assert.match(
      tts.resolveCharacterVoiceId({ characterId: 'char-1', characterName: 'Mira', language: 'en', voiceId: 'evil-voice' }),
      /^groq-/
    );

    assert.deepEqual(tts.providerOrderForLanguage('en'), ['groq', 'elevenlabs', 'openai']);
    assert.deepEqual(tts.providerOrderForLanguage('hinglish'), ['elevenlabs', 'openai', 'groq']);
    assert.deepEqual(tts.providerOrderForLanguage('hi'), ['elevenlabs', 'openai', 'groq']);
    assert.deepEqual(
      tts.resolveProviderOrder({ language: 'en', explicitProvider: 'openai', override: null }),
      ['openai', 'groq', 'elevenlabs']
    );
    assert.deepEqual(
      tts.resolveProviderOrder({ language: 'hinglish', explicitProvider: 'groq', override: 'elevenlabs' }),
      ['elevenlabs', 'groq', 'openai']
    );
    assert.deepEqual(
      tts.resolveProviderOrder({ language: 'en', explicitProvider: 'openai', override: 'elevenlabs' }),
      ['elevenlabs', 'openai', 'groq']
    );

    await withEnv({ TTS_PROVIDER: 'eleven' }, () => {
      assert.equal(tts.parseTtsProviderOverride(), 'elevenlabs');
      assert.equal(tts.parseTtsProviderOverride('OPEN_AI'), 'openai');
      assert.equal(tts.parseTtsProviderOverride('orpheus'), 'groq');
      assert.equal(tts.parseTtsProviderOverride('groq'), 'groq');
      assert.equal(tts.parseTtsProviderOverride('bogus'), null);
    });
    assert.equal(tts.parseTtsProviderOverride(undefined), null);

    assert.equal(tts.ttsTimeoutMs(), 20000);
    await withEnv({ TTS_TIMEOUT_SECONDS: '25' }, () => assert.equal(tts.ttsTimeoutMs(), 25000));
    await withEnv({ TTS_TIMEOUT_SECONDS: '120' }, () => assert.equal(tts.ttsTimeoutMs(), 120000));
    await withEnv({ TTS_TIMEOUT_SECONDS: '0' }, () => assert.equal(tts.ttsTimeoutMs(), 20000));
    await withEnv({ TTS_TIMEOUT_SECONDS: '121' }, () => assert.equal(tts.ttsTimeoutMs(), 20000));
    await withEnv({ TTS_TIMEOUT_SECONDS: 'nope' }, () => assert.equal(tts.ttsTimeoutMs(), 20000));
  } finally {
    cleanup();
  }
});

test('synthesis maps legacy voices, honors explicit voices, and routes by language and override', async () => {
  const { tts, state, cleanup } = loadTts({
    groqImpl: async (text, voice) => Buffer.from(`groq:${voice}:${text}`),
  });
  const keys = {
    GROQ_API_KEY: 'groq-key',
    ELEVENLABS_API_KEY: 'eleven-key',
    OPENAI_API_KEY: 'openai-key',
    TTS_PROVIDER: undefined,
    TTS_TIMEOUT_SECONDS: undefined,
  };
  try {
    await withEnv(keys, async () => {
      // Legacy Groq voice name maps onto the catalog and strips actions.
      const legacy = await tts.synthesizeCharacterSpeech({
        text: '*She smiles.* Hello there.',
        characterId: 'char-1',
        characterName: 'Mira',
        legacyVoice: 'hannah',
      });
      assert.equal(legacy.provider, 'groq');
      assert.equal(legacy.voiceId, 'groq-hannah');
      assert.equal(legacy.language, 'en');
      assert.equal(legacy.spokenText, 'Hello there.');
      assert.equal(legacy.contentType, 'audio/wav');
      assert.equal(legacy.audio.toString(), 'groq:hannah:Hello there.');
      assert.deepEqual(state.groqCalls[0], ['Hello there.', 'hannah', 'groq-key', 20000]);

      // Legacy catalog ids also work, and explicit request voiceId wins.
      state.groqCalls.length = 0;
      state.mediaCalls.length = 0;
      const explicitOpenAi = await tts.synthesizeCharacterSpeech({
        text: 'Hello there.',
        characterId: 'char-1',
        characterName: 'Mira',
        voiceId: 'openai-nova',
        legacyVoice: 'hannah',
      });
      assert.equal(explicitOpenAi.provider, 'openai');
      assert.equal(explicitOpenAi.voiceId, 'openai-nova');
      assert.equal(state.groqCalls.length, 0);
      assert.equal(state.mediaCalls.length, 1);
      const [openAiUrl, openAiInit, openAiLabel, openAiTimeout] = state.mediaCalls[0];
      assert.equal(openAiUrl, 'https://api.openai.com/v1/audio/speech');
      assert.equal(openAiInit.method, 'POST');
      assert.equal(openAiInit.headers.Authorization, 'Bearer openai-key');
      assert.deepEqual(JSON.parse(openAiInit.body), {
        model: 'gpt-4o-mini-tts',
        voice: 'nova',
        input: 'Hello there.',
        response_format: 'mp3',
      });
      assert.equal(openAiLabel, 'OpenAI TTS');
      assert.equal(openAiTimeout, 20000);

      state.mediaCalls.length = 0;
      const explicitEleven = await tts.synthesizeCharacterSpeech({
        text: 'Hello there.',
        characterId: 'char-1',
        characterName: 'Mira',
        voiceId: 'elevenlabs-laura',
        legacyVoice: 'openai-echo',
      });
      assert.equal(explicitEleven.provider, 'elevenlabs');
      assert.equal(explicitEleven.voiceId, 'elevenlabs-laura');
      assert.equal(state.mediaCalls.length, 1);
      const [elevenUrl, elevenInit] = state.mediaCalls[0];
      assert.match(elevenUrl, /api\.elevenlabs\.io\/v1\/text-to-speech\/FGY2WhTYpPnrIDTdsKH5/);
      assert.equal(elevenInit.headers['xi-api-key'], 'eleven-key');
      assert.equal(JSON.parse(elevenInit.body).model_id, 'eleven_multilingual_v2');
      assert.equal(JSON.parse(elevenInit.body).text, 'Hello there.');

      // Hinglish routes to multilingual providers first.
      state.mediaCalls.length = 0;
      state.groqCalls.length = 0;
      const hinglish = await tts.synthesizeCharacterSpeech({
        text: 'Mujhe paani chahiye yaar.',
        characterId: 'char-1',
        characterName: 'Mira',
      });
      assert.equal(hinglish.language, 'hinglish');
      assert.equal(hinglish.provider, 'elevenlabs');
      assert.match(hinglish.voiceId, /^elevenlabs-/);
      assert.equal(hinglish.contentType, 'audio/mpeg');
      assert.equal(hinglish.audio.toString(), 'media-audio');
      assert.equal(state.groqCalls.length, 0);
      assert.equal(state.mediaCalls.length, 1);
      assert.match(state.mediaCalls[0][0], /api\.elevenlabs\.io/);

      // OpenAI success with a wav content type reports wav.
      state.mediaCalls.length = 0;
      state.mediaImpl = async () => ({ body: Buffer.from('wav-audio'), contentType: 'audio/wav; charset=binary' });
      const wav = await tts.synthesizeCharacterSpeech({
        text: 'Devanagari hello',
        characterId: 'char-1',
        characterName: 'Mira',
        voiceId: 'openai-onyx',
        language: 'hi',
      });
      assert.equal(wav.provider, 'openai');
      assert.equal(wav.contentType, 'audio/wav');

      // TTS_PROVIDER override moves its provider ahead of the English default.
      state.mediaCalls.length = 0;
      state.groqCalls.length = 0;
      state.mediaImpl = async () => ({ body: Buffer.from('media-audio'), contentType: 'audio/mpeg' });
      const forced = await tts.synthesizeCharacterSpeech({
        text: 'Hello override',
        characterId: 'char-1',
        characterName: 'Mira',
      });
      assert.equal(forced.provider, 'groq');
      assert.equal(state.groqCalls.length, 1);
      assert.equal(state.mediaCalls.length, 0);
      await withEnv({ TTS_PROVIDER: 'elevenlabs' }, async () => {
        const overridden = await tts.synthesizeCharacterSpeech({
          text: 'Hello override',
          characterId: 'char-1',
          characterName: 'Mira',
        });
        assert.equal(overridden.provider, 'elevenlabs');
        assert.equal(state.groqCalls.length, 1);
        assert.equal(state.mediaCalls.length, 1);
      });

      // Timeout env reaches provider calls.
      state.groqCalls.length = 0;
      await withEnv({ TTS_TIMEOUT_SECONDS: '2' }, async () => {
        await tts.synthesizeCharacterSpeech({
          text: 'Quick',
          characterId: 'char-1',
          characterName: 'Mira',
          legacyVoice: 'hannah',
        });
      });
      assert.equal(state.groqCalls[0][3], 2000);
    });
  } finally {
    cleanup();
  }
});

test('synthesis falls back across providers and reports distinct unavailable, failure, and input errors', async () => {
  const allKeys = {
    GROQ_API_KEY: 'groq-key',
    ELEVENLABS_API_KEY: 'eleven-key',
    OPENAI_API_KEY: 'openai-key',
    TTS_PROVIDER: undefined,
    TTS_TIMEOUT_SECONDS: undefined,
  };
  try {
    // Fallback from a failing Groq to ElevenLabs for English.
    {
      const { tts, state, cleanup } = loadTts({
        groqImpl: async () => { throw new Error('groq down: secret-groq-key'); },
        mediaImpl: async () => ({ body: Buffer.from('fallback-audio'), contentType: 'audio/mpeg' }),
      });
      try {
        await withEnv(allKeys, async () => {
          const { value, logs } = await silenceConsole(() => tts.synthesizeCharacterSpeech({
            text: 'Hello fallback',
            characterId: 'char-1',
            characterName: 'Mira',
          }));
          assert.equal(value.provider, 'elevenlabs');
          assert.equal(value.audio.toString(), 'fallback-audio');
          assert.equal(state.groqCalls.length, 1);
          assert.equal(state.mediaCalls.length, 1);
          assert.ok(logs.some(([level, text]) => level === 'warn' && text.includes('groq down: secret-groq-key')));
        });
      } finally {
        cleanup();
      }
    }

    // All configured providers fail -> internal synthesis error.
    {
      const { tts, state, cleanup } = loadTts({
        groqImpl: async () => { throw new Error('groq rejected'); },
        mediaImpl: async url => { throw new Error(`media rejected ${url.includes('openai') ? 'openai' : 'elevenlabs'}`); },
      });
      try {
        await withEnv(allKeys, async () => {
          const { value: error, logs } = await silenceConsole(async () => {
            try {
              await tts.synthesizeCharacterSpeech({
                text: 'Hello fail',
                characterId: 'char-1',
                characterName: 'Mira',
              });
              return null;
            } catch (caught) {
              return caught;
            }
          });
          assert.ok(error instanceof tts.SpeechSynthesisError);
          assert.match(error.message, /All configured voice providers failed/);
          assert.equal(state.groqCalls.length, 1);
          assert.equal(state.mediaCalls.length, 2);
          assert.ok(logs.length >= 2);
        });
      } finally {
        cleanup();
      }
    }

    // No provider keys -> unavailable, and nothing is attempted.
    {
      const { tts, state, cleanup } = loadTts();
      try {
        await withEnv(
          { GROQ_API_KEY: undefined, ELEVENLABS_API_KEY: undefined, OPENAI_API_KEY: undefined, TTS_PROVIDER: undefined },
          async () => {
            await assert.rejects(
              () => tts.synthesizeCharacterSpeech({ text: 'Hello nowhere', characterId: 'char-1', characterName: 'Mira' }),
              err => err instanceof tts.SpeechUnavailableError
            );
            assert.equal(state.groqCalls.length, 0);
            assert.equal(state.mediaCalls.length, 0);
          }
        );
      } finally {
        cleanup();
      }
    }

    // Action-only input fails before provider selection.
    {
      const { tts, state, cleanup } = loadTts();
      try {
        await withEnv(allKeys, async () => {
          await assert.rejects(
            () => tts.synthesizeCharacterSpeech({ text: '*She smiles and nods.*', characterId: 'char-1', characterName: 'Mira' }),
            err => err instanceof tts.SpeechInputError
          );
          assert.equal(state.groqCalls.length, 0);
          assert.equal(state.mediaCalls.length, 0);
        });
      } finally {
        cleanup();
      }
    }

    // Multiple Groq keys: key #1 rate-limited -> fails over to key #2 before leaving Groq.
    {
      const { tts, state, cleanup } = loadTts({
        groqImpl: async (text, voice, apiKey) => {
          if (apiKey === 'groq-key-1') throw new Error('Groq 429 rate limited');
          return Buffer.from(`groq:${apiKey}:${voice}:${text}`);
        },
      });
      try {
        await withEnv(
          {
            GROQ_API_KEY: 'groq-key-1',
            GROQ_API_KEY_2: 'groq-key-2',
            ELEVENLABS_API_KEY: 'eleven-key',
            OPENAI_API_KEY: undefined,
            TTS_PROVIDER: undefined,
          },
          async () => {
            const res = await tts.synthesizeCharacterSpeech({
              text: 'Hello second key',
              characterId: 'char-1',
              characterName: 'Mira',
              legacyVoice: 'hannah',
            });
            assert.equal(res.provider, 'groq');
            assert.equal(res.audio.toString(), 'groq:groq-key-2:hannah:Hello second key');
            assert.equal(state.groqCalls.length, 2);
            assert.equal(state.mediaCalls.length, 0);
          }
        );
      } finally {
        cleanup();
      }
    }
  } finally {
    // Environment is restored by each withEnv call.
  }
});
