const test = require('node:test');
const assert = require('node:assert/strict');
const { USER_FACING_ERRORS } = require('../dist/lib/userFacingErrors');
const { openChatHarness, createMemoryStore } = require('./helpers/chatHarness.cjs');

function makeTtsMock(impl) {
  class SpeechInputError extends Error {}
  class SpeechUnavailableError extends Error {}
  class SpeechSynthesisError extends Error {}
  const calls = [];
  const exports = {
    SpeechInputError,
    SpeechUnavailableError,
    SpeechSynthesisError,
    synthesizeCharacterSpeech: async input => {
      calls.push(input);
      return impl(input);
    },
  };
  return { exports, calls, classes: { SpeechInputError, SpeechUnavailableError, SpeechSynthesisError } };
}

async function speak(harness, body, characterId = 'char') {
  const response = await fetch(`${harness.origin}/chat/${characterId}/speak`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  let json;
  try { json = JSON.parse(buffer.toString('utf8')); } catch { /* binary audio */ }
  return { status: response.status, headers: response.headers, buffer, text: buffer.toString('utf8'), json };
}

async function silenceConsole(fn) {
  const originalError = console.error;
  const originalWarn = console.warn;
  const logs = [];
  console.error = (...args) => logs.push(args.join(' '));
  console.warn = (...args) => logs.push(args.join(' '));
  try {
    return { value: await fn(), logs };
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
}

test('speak route synthesizes audio, passes character/request voice selection, and enforces auth and ownership', async () => {
  const tts = makeTtsMock(async () => ({ audio: Buffer.from([1, 2, 3, 4]), contentType: 'audio/mpeg' }));
  const store = createMemoryStore({ character: { voiceId: 'elevenlabs-sarah' } });
  const harness = await openChatHarness({ store, ttsMock: tts.exports });
  try {
    const success = await speak(harness, { text: '  *She smiles.* Hello there.  ', voice: 'hannah' });
    assert.equal(success.status, 200);
    assert.equal(success.headers.get('content-type'), 'audio/mpeg');
    assert.equal(success.headers.get('cache-control'), 'no-store');
    assert.deepEqual([...success.buffer], [1, 2, 3, 4]);
    assert.deepEqual(tts.calls[0], {
      text: '*She smiles.* Hello there.',
      characterId: 'char',
      characterName: 'Mira',
      voiceId: 'elevenlabs-sarah',
      legacyVoice: 'hannah',
    });

    // A per-request catalog voice overrides the character default.
    const requestVoice = await speak(harness, { text: 'Hello again.', voiceId: 'openai-nova' });
    assert.equal(requestVoice.status, 200);
    assert.equal(tts.calls[1].voiceId, 'openai-nova');
    assert.equal(tts.calls[1].legacyVoice, undefined);

    // Long input is capped before synthesis; legacy voice still accepted.
    const long = await speak(harness, { text: 'x'.repeat(2500), voice: 'hannah' });
    assert.equal(long.status, 200);
    assert.equal(tts.calls[2].text.length, 2000);
    assert.equal(tts.calls[2].legacyVoice, 'hannah');

    harness.setUserId(null);
    const before = tts.calls.length;
    const signedOut = await speak(harness, { text: 'Hello' });
    assert.equal(signedOut.status, 401);
    assert.equal(signedOut.json.error, 'Not signed in.');
    assert.equal(tts.calls.length, before);

    harness.setUserId('other');
    const foreign = await speak(harness, { text: 'Hello' });
    assert.equal(foreign.status, 404);
    assert.equal(foreign.json.error, 'Character not found.');
    assert.equal(tts.calls.length, before);
  } finally {
    await harness.close();
  }
});

test('speak route returns immersive errors for empty text, action-only speech, unavailable providers, and synthesis failures', async () => {
  // Empty input rejected before synthesis.
  {
    const tts = makeTtsMock(async () => ({ audio: Buffer.from('ok'), contentType: 'audio/mpeg' }));
    const store = createMemoryStore();
    const harness = await openChatHarness({ store, ttsMock: tts.exports });
    try {
      for (const body of [{}, { text: '   ' }, { text: 42 }, { text: null }]) {
        const response = await speak(harness, body);
        assert.equal(response.status, 400);
        assert.equal(response.json.error, USER_FACING_ERRORS.voiceNothingToSay);
      }
      assert.equal(tts.calls.length, 0);
    } finally {
      await harness.close();
    }
  }

  // Action-only text detected inside the TTS layer.
  {
    const tts = makeTtsMock(async () => ({ audio: Buffer.from('ok'), contentType: 'audio/mpeg' }));
    tts.exports.synthesizeCharacterSpeech = async () => {
      throw new tts.classes.SpeechInputError('No speech text after removing actions.');
    };
    const store = createMemoryStore();
    const harness = await openChatHarness({ store, ttsMock: tts.exports });
    try {
      const response = await speak(harness, { text: '*She smiles and waves.*' });
      assert.equal(response.status, 400);
      assert.equal(response.json.error, USER_FACING_ERRORS.voiceNothingToSay);
    } finally {
      await harness.close();
    }
  }

  // No configured providers: 503 generic, detailed error only on server log.
  {
    const tts = makeTtsMock(async () => ({ audio: Buffer.from('ok'), contentType: 'audio/mpeg' }));
    tts.exports.synthesizeCharacterSpeech = async () => {
      throw new tts.classes.SpeechUnavailableError('No configured voice provider is available.');
    };
    const store = createMemoryStore();
    const harness = await openChatHarness({ store, ttsMock: tts.exports });
    try {
      const { value: response, logs } = await silenceConsole(() => speak(harness, { text: 'Hello' }));
      assert.equal(response.status, 503);
      assert.equal(response.json.error, USER_FACING_ERRORS.voiceUnavailable);
      assert.doesNotMatch(response.text, /provider|elevenlabs|openai|groq|api\s*key|secret/i);
      assert.ok(logs.some(line => line.includes('No configured voice provider is available.')));
    } finally {
      await harness.close();
    }
  }

  // Configured provider failure: 502 generic, provider/key details never leak.
  {
    const tts = makeTtsMock(async () => ({ audio: Buffer.from('ok'), contentType: 'audio/mpeg' }));
    tts.exports.synthesizeCharacterSpeech = async () => {
      throw new tts.classes.SpeechSynthesisError('All configured voice providers failed: groq: invalid API key sk-live-secret');
    };
    const store = createMemoryStore();
    const harness = await openChatHarness({ store, ttsMock: tts.exports });
    try {
      const { value: response, logs } = await silenceConsole(() => speak(harness, { text: 'Hello' }));
      assert.equal(response.status, 502);
      assert.equal(response.json.error, USER_FACING_ERRORS.voiceFailed);
      assert.doesNotMatch(response.text, /provider|elevenlabs|openai|groq|api\s*key|sk-live|secret/i);
      assert.ok(logs.some(line => line.includes('sk-live-secret') && line.includes('groq')));
    } finally {
      await harness.close();
    }
  }
});

test('speak route returns 429 voiceRateLimit with Retry-After when throttled', async () => {
  const tts = makeTtsMock(async () => ({ audio: Buffer.from('ok'), contentType: 'audio/mpeg' }));
  const store = createMemoryStore();
  const harness = await openChatHarness({ store, ttsMock: tts.exports });
  try {
    harness.setRateLimit({ limited: true, retryAfterSeconds: 17 });
    const response = await speak(harness, { text: 'Hello there.' });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '17');
    assert.equal(response.json.error, USER_FACING_ERRORS.voiceRateLimit);
    assert.equal(tts.calls.length, 0, 'throttled requests must not synthesize audio');

    harness.setRateLimit({ limited: false, retryAfterSeconds: 0 });
    const allowed = await speak(harness, { text: 'Hello there.' });
    assert.equal(allowed.status, 200);
    assert.equal(tts.calls.length, 1);
  } finally {
    await harness.close();
  }
});
