// Provider scheduler: hedging, health ordering, budgets, partial replies,
// refusal failover, and response telemetry. Fully stubbed providers only.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const PROVIDERS_DIR = path.resolve(__dirname, '../dist/lib/providers');
const PROVIDERS_PATH = path.join(PROVIDERS_DIR, 'index.js');
const MODULE_FILES = {
  nvidia: path.join(PROVIDERS_DIR, 'nvidia.js'),
  groq: path.join(PROVIDERS_DIR, 'groq.js'),
  sambanova: path.join(PROVIDERS_DIR, 'sambanova.js'),
  cloudflareChat: path.join(PROVIDERS_DIR, 'cloudflareChat.js'),
  ollama: path.join(PROVIDERS_DIR, 'ollama.js'),
};

function unexpected(name) {
  return async () => {
    throw new Error(`${name} stub was not configured for this test`);
  };
}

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
  const {
    nvidiaKeys = [],
    groqKeys = [],
    sambanovaKeys = [],
    stubs = {},
    env = {},
  } = config;
  const savedEnv = {};
  for (const [key, value] of Object.entries(env)) {
    savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }

  const base = {
    nvidia: {
      isNvidiaConfigured: () => nvidiaKeys.length > 0,
      getNvidiaKeys: () => nvidiaKeys,
      streamNvidiaChat: unexpected('NVIDIA stream'),
      completeNvidiaChat: unexpected('NVIDIA complete'),
    },
    groq: {
      synthesizeGroqSpeech: unexpected('Groq TTS'),
      splitForSpeech: () => [],
      concatWavBuffers: () => Buffer.alloc(0),
      TTS_VOICES: [],
      TTS_MAX_CHARS: 0,
      isGroqConfigured: () => groqKeys.length > 0,
      getGroqKeys: () => groqKeys,
      streamGroqChat: unexpected('Groq stream'),
      completeGroqChat: unexpected('Groq complete'),
    },
    sambanova: {
      isSambanovaConfigured: () => sambanovaKeys.length > 0,
      getSambanovaKeys: () => sambanovaKeys,
      streamSambanovaChat: unexpected('SambaNova stream'),
      completeSambanovaChat: unexpected('SambaNova complete'),
    },
    cloudflareChat: {
      isCloudflareChatConfigured: () => false,
      streamCloudflareChat: unexpected('Cloudflare stream'),
      completeCloudflareChat: unexpected('Cloudflare complete'),
    },
    ollama: {
      isOllamaAvailable: () => false,
      streamOllamaChat: unexpected('Ollama stream'),
      completeOllamaChat: unexpected('Ollama complete'),
    },
  };
  for (const family of Object.keys(base)) {
    base[family] = { ...base[family], ...(stubs[family] ?? {}) };
  }

  const restores = [];
  for (const [family, file] of Object.entries(MODULE_FILES)) {
    restores.push(installStub(file, base[family]));
  }
  const providersId = require.resolve(PROVIDERS_PATH);
  const oldProviders = require.cache[providersId];
  delete require.cache[providersId];
  try {
    const providers = require(providersId);
    return await fn(providers);
  } finally {
    delete require.cache[providersId];
    if (oldProviders) require.cache[providersId] = oldProviders;
    for (const restore of restores.reverse()) restore();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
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

const FAST_BUDGETS = {
  PROVIDER_HEDGE_DELAY_MS: '5000',
  PROVIDER_FIRST_TOKEN_BUDGET_MS: '2000',
  PROVIDER_TOTAL_BUDGET_MS: '5000',
};

const MESSAGES = [{ role: 'user', content: 'Hello there.' }];

test('hedged request starts backup after delay, winner cancels loser, and reports telemetry', async () => {
  const started = [];
  let loserAborted = false;

  await withProviders({
    nvidiaKeys: [{ key: 'slow', slot: 1 }, { key: 'fast', slot: 2 }],
    env: { ...FAST_BUDGETS, PROVIDER_HEDGE_DELAY_MS: '30', PROVIDER_FIRST_TOKEN_BUDGET_MS: '2000' },
    stubs: {
      nvidia: {
        streamNvidiaChat: (_messages, onToken, key, _timeout, signal, params) => {
          started.push(key);
          if (key === 'slow') {
            return new Promise((resolve) => {
              signal.addEventListener('abort', () => {
                loserAborted = true;
                // A canceled attempt must be ignored even if it emits late.
                onToken('slow late text');
                resolve('slow late text');
              }, { once: true });
            });
          }
          return new Promise((resolve) => {
            setTimeout(() => {
              onToken('Fast ');
              onToken('reply.');
              params?.onFinish?.('stop');
              resolve('Fast reply.');
            }, 10);
          });
        },
      },
    },
  }, async (providers) => {
    const chunks = [];
    const failovers = [];
    const { value: result, lines } = await withQuietConsole(() => providers.streamChatWithFallback(
      MESSAGES,
      chunk => chunks.push(chunk),
      (from, to) => failovers.push([from, to])
    ));

    assert.deepEqual(started, ['slow', 'fast']);
    assert.equal(chunks.join(''), 'Fast reply.');
    assert.equal(result.text, 'Fast reply.');
    assert.equal(result.provider, 'NVIDIA #2');
    assert.equal(result.finishReason, 'stop');
    assert.equal(result.telemetry.hedged, true);
    assert.deepEqual(result.telemetry.attempted, ['NVIDIA #1', 'NVIDIA #2']);
    assert.equal(result.telemetry.winner, 'NVIDIA #2');
    assert.equal(result.telemetry.fallbackCount, 1);
    assert.equal(result.telemetry.ttftMs >= 0, true);
    assert.equal(result.telemetry.firstVisibleMs >= 0, true);
    assert.equal(result.telemetry.totalMs >= result.telemetry.firstVisibleMs, true);
    assert.deepEqual(failovers, [['NVIDIA #1', 'NVIDIA #2']]);
    assert.equal(loserAborted, true);

    const logged = lines.log.find(line => line.startsWith('[providers] reply telemetry '));
    assert.ok(logged, 'scheduler logs reply telemetry');
    const parsed = JSON.parse(logged.slice('[providers] reply telemetry '.length));
    assert.equal(parsed.winner, 'NVIDIA #2');
    assert.equal(parsed.hedged, true);
  });
});

test('health reorders key slots inside the NVIDIA family without moving it behind Groq', async () => {
  const calls = [];

  await withProviders({
    nvidiaKeys: [{ key: 'nv1', slot: 1 }, { key: 'nv2', slot: 2 }],
    groqKeys: [{ key: 'g1', slot: 1 }],
    env: FAST_BUDGETS,
    stubs: {
      nvidia: {
        streamNvidiaChat: async (_messages, onToken, key, _timeout, _signal, params) => {
          calls.push(key);
          if (key === 'nv1' && calls.filter(entry => entry === 'nv1').length === 1) {
            throw new Error('slot one is having a bad minute');
          }
          const text = key === 'nv1' ? 'From NVIDIA one.' : 'From NVIDIA two.';
          onToken(text);
          params?.onFinish?.('stop');
          return text;
        },
      },
      groq: {
        streamGroqChat: async (_messages, onToken, _key, _timeout, _signal, params) => {
          calls.push('g1');
          onToken('From Groq.');
          params?.onFinish?.('stop');
          return 'From Groq.';
        },
      },
    },
  }, async (providers) => {
    const first = await withQuietConsole(() => providers.streamChatWithFallback(MESSAGES, () => {}));
    assert.equal(first.value.provider, 'NVIDIA #2');
    assert.deepEqual(calls, ['nv1', 'nv2']);

    calls.length = 0;
    const second = await withQuietConsole(() => providers.streamChatWithFallback(MESSAGES, () => {}));
    assert.equal(second.value.provider, 'NVIDIA #2');
    // The unhealthy #1 slot moves behind healthy #2 within NVIDIA, and the
    // healthy backup answers before Groq is ever tried.
    assert.deepEqual(calls, ['nv2']);
    assert.deepEqual(second.value.telemetry.attempted, ['NVIDIA #2']);
  });
});

test('first-token budget aborts a silent provider and falls back to the next slot', async () => {
  let firstAborted = false;

  await withProviders({
    nvidiaKeys: [{ key: 'silent', slot: 1 }, { key: 'ready', slot: 2 }],
    env: {
      PROVIDER_HEDGE_DELAY_MS: '5000',
      PROVIDER_FIRST_TOKEN_BUDGET_MS: '40',
      PROVIDER_TOTAL_BUDGET_MS: '2000',
    },
    stubs: {
      nvidia: {
        streamNvidiaChat: (_messages, onToken, key, _timeout, signal, params) => {
          if (key === 'silent') {
            return new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                firstAborted = true;
                reject(new Error('aborted by first-token budget'));
              }, { once: true });
            });
          }
          onToken('Backup answer.');
          params?.onFinish?.('stop');
          return Promise.resolve('Backup answer.');
        },
      },
    },
  }, async (providers) => {
    const chunks = [];
    const { value: result } = await withQuietConsole(() => providers.streamChatWithFallback(
      MESSAGES,
      chunk => chunks.push(chunk)
    ));

    assert.equal(firstAborted, true);
    assert.equal(chunks.join(''), 'Backup answer.');
    assert.equal(result.text, 'Backup answer.');
    assert.equal(result.provider, 'NVIDIA #2');
    assert.equal(result.finishReason, 'stop');
    assert.equal(result.telemetry.hedged, false);
    assert.deepEqual(result.telemetry.attempted, ['NVIDIA #1', 'NVIDIA #2']);
    assert.equal(result.telemetry.fallbackCount, 1);
  });
});

test('total request budget stops all attempts and reports a budget error with telemetry', async () => {
  let aborted = false;

  await withProviders({
    nvidiaKeys: [{ key: 'stuck', slot: 1 }],
    env: {
      PROVIDER_HEDGE_DELAY_MS: '5000',
      PROVIDER_FIRST_TOKEN_BUDGET_MS: '5000',
      PROVIDER_TOTAL_BUDGET_MS: '50',
    },
    stubs: {
      nvidia: {
        streamNvidiaChat: (_messages, _onToken, _key, _timeout, signal) => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted by total budget'));
          }, { once: true });
        }),
      },
    },
  }, async (providers) => {
    let failure = null;
    const { lines } = await withQuietConsole(async () => {
      try {
        await providers.streamChatWithFallback(MESSAGES, () => {});
      } catch (err) {
        failure = err;
      }
    });

    assert.ok(failure instanceof Error, 'scheduler rejects when every attempt exceeds budget');
    assert.match(failure.message, /total budget 50ms/);
    assert.equal(aborted, true);
    assert.ok(failure.telemetry, 'thrown error carries telemetry');
    assert.ok(failure.telemetry.errors.includes('total_budget_exceeded'));
    assert.equal(failure.telemetry.winner, null);
    assert.ok(lines.log.some(line => line.startsWith('[providers] reply telemetry ')));
  });
});

test('mid-stream provider failure keeps the visible partial reply and does not mix providers', async () => {
  let backupCalls = 0;

  await withProviders({
    nvidiaKeys: [{ key: 'flaky', slot: 1 }, { key: 'backup', slot: 2 }],
    env: FAST_BUDGETS,
    stubs: {
      nvidia: {
        streamNvidiaChat: async (_messages, onToken, key) => {
          if (key === 'flaky') {
            onToken('Half a reply');
            await new Promise(resolve => setTimeout(resolve, 5));
            throw new Error('connection reset mid-stream');
          }
          backupCalls += 1;
          onToken('Backup should not appear.');
          return 'Backup should not appear.';
        },
      },
    },
  }, async (providers) => {
    const chunks = [];
    const { value: result } = await withQuietConsole(() => providers.streamChatWithFallback(
      MESSAGES,
      chunk => chunks.push(chunk)
    ));

    assert.equal(chunks.join(''), 'Half a reply');
    assert.equal(result.text, 'Half a reply');
    assert.equal(result.provider, 'NVIDIA #1');
    assert.equal(result.finishReason, 'provider_error');
    assert.equal(result.continuations, 0);
    assert.equal(backupCalls, 0);
    assert.deepEqual(result.telemetry.attempted, ['NVIDIA #1']);
    assert.equal(result.telemetry.fallbackCount, 0);
  });
});

test('client abort preserves already-visible text as a cancelled reply', async () => {
  let signalSeen = null;

  await withProviders({
    nvidiaKeys: [{ key: 'streaming', slot: 1 }],
    env: FAST_BUDGETS,
    stubs: {
      nvidia: {
        streamNvidiaChat: (_messages, onToken, _key, _timeout, signal) => {
          signalSeen = signal;
          onToken('Visible so far.');
          return new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve(''), { once: true });
          });
        },
      },
    },
  }, async (providers) => {
    const chunks = [];
    let sawVisible;
    const visible = new Promise((resolve) => { sawVisible = resolve; });
    const controller = new AbortController();
    const { value: result } = await withQuietConsole(async () => {
      const pending = providers.streamChatWithFallback(
        MESSAGES,
        chunk => {
          chunks.push(chunk);
          if (chunks.join('').includes('Visible so far.')) sawVisible();
        },
        undefined,
        controller.signal
      );
      await visible;
      controller.abort();
      return pending;
    });

    assert.equal(signalSeen.aborted, true);
    assert.equal(chunks.join(''), 'Visible so far.');
    assert.equal(result.text, 'Visible so far.');
    assert.equal(result.provider, 'NVIDIA #1');
    assert.equal(result.finishReason, 'cancelled');
    assert.equal(result.continuations, 0);
  });
});

test('ordinary reply text streams before punctuation or provider completion', async () => {
  let signalReady;
  let releaseProvider;
  const ready = new Promise(resolve => { signalReady = resolve; });
  const gate = new Promise(resolve => { releaseProvider = resolve; });

  await withProviders({
    nvidiaKeys: [{ key: 'normal', slot: 1 }],
    env: FAST_BUDGETS,
    stubs: {
      nvidia: {
        streamNvidiaChat: async (_messages, onToken, _key, _timeout, _signal, params) => {
          onToken('I ');
          onToken('think ');
          signalReady();
          await gate;
          onToken('she is kind.');
          params?.onFinish?.('stop');
          return 'I think she is kind.';
        },
      },
    },
  }, async (providers) => {
    const chunks = [];
    const pending = withQuietConsole(() => providers.streamChatWithFallback(
      MESSAGES,
      chunk => chunks.push(chunk)
    ));
    await ready;
    const prefixBeforeFinish = chunks.join('');
    releaseProvider();
    const { value: result } = await pending;

    assert.equal(prefixBeforeFinish, 'I think ', 'text releases as soon as it diverges from refusal openers');
    assert.equal(chunks.join(''), 'I think she is kind.');
    assert.equal(result.text, 'I think she is kind.');
    assert.equal(result.provider, 'NVIDIA #1');
  });
});

test('refusal-shaped output is withheld and fails over to the next provider', async () => {
  await withProviders({
    nvidiaKeys: [{ key: 'refuser', slot: 1 }, { key: 'roleplayer', slot: 2 }],
    env: FAST_BUDGETS,
    stubs: {
      nvidia: {
        streamNvidiaChat: async (_messages, onToken, key, _timeout, _signal, params) => {
          if (key === 'refuser') {
            const refusal = "I can't continue with this request.";
            onToken(refusal);
            params?.onFinish?.('stop');
            return refusal;
          }
          onToken('The archivist slides the ledger across the desk.');
          params?.onFinish?.('stop');
          return 'The archivist slides the ledger across the desk.';
        },
      },
    },
  }, async (providers) => {
    const chunks = [];
    const failovers = [];
    const { value: result, lines } = await withQuietConsole(() => providers.streamChatWithFallback(
      MESSAGES,
      chunk => chunks.push(chunk),
      (from, to) => failovers.push([from, to])
    ));

    assert.equal(chunks.join(''), 'The archivist slides the ledger across the desk.');
    assert.equal(result.text, 'The archivist slides the ledger across the desk.');
    assert.equal(result.provider, 'NVIDIA #2');
    assert.equal(result.finishReason, 'stop');
    assert.deepEqual(result.telemetry.attempted, ['NVIDIA #1', 'NVIDIA #2']);
    assert.equal(result.telemetry.winner, 'NVIDIA #2');
    assert.equal(result.telemetry.fallbackCount, 1);
    assert.deepEqual(failovers, [['NVIDIA #1', 'NVIDIA #2']]);
    assert.ok(lines.warn.some(line => line.includes('NVIDIA #1 REFUSED')));
  });
});
