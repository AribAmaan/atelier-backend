// Shared in-memory Prisma-shaped store and route harness for HTTP tests.
// Keeps route tests fast and deterministic without a database or paid API.
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');

function clone(value) {
  return value && typeof value === 'object' && !(value instanceof Date) ? { ...value } : value;
}

function sameDate(a, b) {
  return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
}

function compareValues(a, b) {
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (a instanceof Date) return a.getTime() - new Date(b).getTime();
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a ?? '').localeCompare(String(b ?? ''));
}

function matchValue(actual, expected) {
  if (expected === null) return actual === null || actual === undefined;
  if (expected instanceof Date) return actual instanceof Date && sameDate(actual, expected);
  if (expected && typeof expected === 'object') {
    if (Array.isArray(expected)) return expected.some(item => matchValue(actual, item));
    if ('in' in expected) return expected.in.some(item => matchValue(actual, item));
    if ('contains' in expected) {
      return typeof actual === 'string' && actual.toLocaleLowerCase().includes(String(expected.contains).toLocaleLowerCase());
    }
    let constrained = false;
    for (const op of ['lt', 'lte', 'gt', 'gte']) {
      if (op in expected) {
        constrained = true;
        const cmp = compareValues(actual, expected[op]);
        if (op === 'lt' && !(cmp < 0)) return false;
        if (op === 'lte' && !(cmp <= 0)) return false;
        if (op === 'gt' && !(cmp > 0)) return false;
        if (op === 'gte' && !(cmp >= 0)) return false;
      }
    }
    if (constrained) return true;
    // Nested plain object: every key must match (e.g. { createdAt, id: { gt } }).
    return Object.entries(expected).every(([k, v]) => matchValue(actual?.[k], v));
  }
  if (actual instanceof Date && expected instanceof Date) return sameDate(actual, expected);
  return actual === expected;
}

function matchesWhere(record, where) {
  if (!where) return true;
  for (const [key, expected] of Object.entries(where)) {
    if (expected === undefined) continue;
    if (key === 'AND') {
      const list = Array.isArray(expected) ? expected : [expected];
      if (!list.every(clause => matchesWhere(record, clause))) return false;
    } else if (key === 'OR') {
      const list = Array.isArray(expected) ? expected : [expected];
      if (!list.some(clause => matchesWhere(record, clause))) return false;
    } else if (key === 'NOT') {
      if (matchesWhere(record, expected)) return false;
    } else if (!matchValue(record[key], expected)) {
      return false;
    }
  }
  return true;
}

function applySelect(record, select) {
  if (!record) return record;
  if (!select) return clone(record);
  const out = {};
  for (const [key, include] of Object.entries(select)) {
    if (!include) continue;
    if (include && typeof include === 'object' && 'select' in include) {
      const nested = record[key];
      out[key] = nested ? applySelect(nested, include.select) : nested;
    } else {
      out[key] = clone(record[key]);
    }
  }
  return out;
}

function sortRecords(records, orderBy) {
  if (!orderBy) return records;
  const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
  return records
    .map((record, index) => ({ record, index }))
    .sort((a, b) => {
      for (const clause of clauses) {
        for (const [field, direction] of Object.entries(clause)) {
          const cmp = compareValues(a.record[field], b.record[field]);
          if (cmp !== 0) return direction === 'desc' ? -cmp : cmp;
        }
      }
      return a.index - b.index;
    })
    .map(entry => entry.record);
}

function applyFindArgs(records, args = {}) {
  let rows = records.filter(record => matchesWhere(record, args.where));
  rows = sortRecords(rows, args.orderBy);
  const start = args.skip ?? 0;
  const end = args.take === undefined ? undefined : start + args.take;
  rows = rows.slice(start, end);
  return rows.map(record => applySelect(record, args.select));
}

function createMemoryStore(options = {}) {
  let seq = 0;
  const baseTime = Date.UTC(2026, 0, 1, 12, 0, 0);
  const nextDate = () => new Date(baseTime + (++seq) * 1000);

  const ownerId = options.ownerId ?? 'owner';
  const character = {
    id: 'char',
    ownerId,
    name: 'Mira',
    personality: 'Reserved archivist',
    backstory: 'Works in the archive',
    greeting: '*I unlock the archive.*',
    tagline: 'Archivist',
    avatarEmoji: '🌸',
    avatarUrl: null,
    backgroundUrl: null,
    accentColor: '#c9a227',
    avatarPrompt: '',
    scenePromptTemplate: '',
    examples: '[]',
    tags: '[]',
    memorySummary: '',
    summarizedThrough: 0,
    recallAfterCreatedAt: null,
    recallAfterId: '',
    isExplicit: false,
    roleplayNotes: '',
    voiceId: null,
    isPublic: false,
    isHidden: false,
    remixOfId: null,
    explicitEverUsed: false,
    createdAt: new Date(baseTime - 100000),
    ...(options.character ?? {}),
  };
  const user = {
    id: ownerId,
    email: 'owner@example.com',
    displayName: 'Owner',
    emailVerified: true,
    membershipTier: 'plus',
    explicitMode: false,
    personaName: null,
    personaGender: null,
    personaPronouns: null,
    personaDetails: null,
    ...(options.user ?? {}),
  };
  const characters = [character];
  for (const extra of options.characters ?? []) {
    characters.push({ ...character, ...extra });
  }
  const users = [user];
  for (const extra of options.users ?? []) users.push(extra);

  const conversations = (options.conversations ?? []).map((item, index) => {
    const createdAt = item.createdAt ?? nextDate();
    return {
      id: item.id ?? `conv${index + 1}`,
      characterId: item.characterId ?? character.id,
      userId: item.userId ?? ownerId,
      title: item.title ?? 'New story',
      memorySummary: item.memorySummary ?? '',
      summarizedThrough: item.summarizedThrough ?? 0,
      recallAfterCreatedAt: item.recallAfterCreatedAt ?? null,
      recallAfterId: item.recallAfterId ?? '',
      explicitEverUsed: Boolean(item.explicitEverUsed),
      createdAt,
      updatedAt: item.updatedAt ?? createdAt,
      ...item,
    };
  });

  const messages = (options.history ?? []).map((item, index) => {
    const createdAt = item.createdAt ?? nextDate();
    const message = {
      id: item.id ?? `msg${index + 1}`,
      characterId: item.characterId ?? character.id,
      userId: item.userId ?? ownerId,
      conversationId: item.conversationId ?? null,
      role: item.role,
      content: item.content,
      variantsJson: item.variantsJson ?? null,
      activeVariant: item.activeVariant ?? 0,
      createdAt,
    };
    return message;
  });

  const pins = (options.pins ?? []).map((item, index) => {
    const createdAt = item.createdAt ?? nextDate();
    return {
      id: item.id ?? `pin${index + 1}`,
      characterId: item.characterId ?? character.id,
      userId: item.userId ?? ownerId,
      conversationId: item.conversationId ?? null,
      content: item.content,
      category: item.category ?? 'fact',
      createdAt,
      updatedAt: item.updatedAt ?? createdAt,
    };
  });

  const conversationDelegate = {
    findMany: async (args = {}) => applyFindArgs(conversations, args),
    findFirst: async (args = {}) => applyFindArgs(conversations, { ...args, take: 1 })[0] ?? null,
    findUnique: async ({ where, select } = {}) =>
      applySelect(conversations.find(row => matchesWhere(row, where)) ?? null, select),
    create: async ({ data }) => {
      const now = nextDate();
      const row = {
        id: data.id ?? `conv${++seq}`,
        characterId: data.characterId,
        userId: data.userId,
        title: data.title ?? 'New story',
        memorySummary: data.memorySummary ?? '',
        summarizedThrough: data.summarizedThrough ?? 0,
        recallAfterCreatedAt: data.recallAfterCreatedAt ?? null,
        recallAfterId: data.recallAfterId ?? '',
        explicitEverUsed: Boolean(data.explicitEverUsed),
        createdAt: data.createdAt ?? now,
        updatedAt: data.updatedAt ?? now,
      };
      conversations.push(row);
      return clone(row);
    },
    update: async ({ where, data }) => {
      const row = conversations.find(item => matchesWhere(item, where));
      if (!row) throw new Error('Conversation not found for update');
      Object.assign(row, data);
      return clone(row);
    },
    updateMany: async ({ where, data }) => {
      let count = 0;
      for (const row of conversations) {
        if (!matchesWhere(row, where)) continue;
        Object.assign(row, data);
        count++;
      }
      return { count };
    },
    delete: async ({ where }) => {
      const index = conversations.findIndex(item => matchesWhere(item, where));
      if (index < 0) throw new Error('Conversation not found for delete');
      const [removed] = conversations.splice(index, 1);
      return clone(removed);
    },
  };

  const messageDelegate = {
    findMany: async (args = {}) => applyFindArgs(messages, args),
    findFirst: async (args = {}) => applyFindArgs(messages, { ...args, take: 1 })[0] ?? null,
    findUnique: async ({ where, select } = {}) =>
      applySelect(messages.find(row => matchesWhere(row, where)) ?? null, select),
    create: async ({ data }) => {
      const createdAt = data.createdAt ?? nextDate();
      const row = {
        id: data.id ?? `msg${++seq}`,
        characterId: data.characterId,
        userId: data.userId,
        conversationId: data.conversationId ?? null,
        role: data.role,
        content: data.content,
        variantsJson: data.variantsJson ?? null,
        activeVariant: data.activeVariant ?? 0,
        createdAt,
      };
      messages.push(row);
      return clone(row);
    },
    update: async ({ where, data }) => {
      const row = messages.find(item => matchesWhere(item, where));
      if (!row) throw new Error('Message not found for update');
      Object.assign(row, data);
      return clone(row);
    },
    updateMany: async ({ where, data }) => {
      let count = 0;
      for (const row of messages) {
        if (!matchesWhere(row, where)) continue;
        Object.assign(row, data);
        count++;
      }
      return { count };
    },
    upsert: async ({ where, update, create }) => {
      const existingIndex = messages.findIndex(item => matchesWhere(item, where));
      if (existingIndex >= 0) {
        Object.assign(messages[existingIndex], update ?? {});
        return clone(messages[existingIndex]);
      }
      const createdAt = create.createdAt ?? nextDate();
      const row = {
        id: create.id ?? where.id ?? `msg${++seq}`,
        characterId: create.characterId,
        userId: create.userId,
        conversationId: create.conversationId ?? null,
        role: create.role,
        content: create.content,
        variantsJson: create.variantsJson ?? null,
        activeVariant: create.activeVariant ?? 0,
        createdAt,
      };
      messages.push(row);
      return clone(row);
    },
    delete: async ({ where }) => {
      const index = messages.findIndex(item => matchesWhere(item, where));
      if (index < 0) throw new Error('Message not found for delete');
      const [removed] = messages.splice(index, 1);
      return clone(removed);
    },
    deleteMany: async ({ where }) => {
      let count = 0;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (!matchesWhere(messages[i], where)) continue;
        messages.splice(i, 1);
        count++;
      }
      return { count };
    },
    count: async ({ where } = {}) => messages.filter(row => matchesWhere(row, where)).length,
    groupBy: async ({ where } = {}) => {
      const groups = new Map();
      for (const row of messages) {
        if (!matchesWhere(row, where)) continue;
        groups.set(row.characterId, (groups.get(row.characterId) ?? 0) + 1);
      }
      return [...groups.entries()].map(([characterId, count]) => ({ characterId, _count: { _all: count } }));
    },
  };

  const pinnedMemoryDelegate = {
    findMany: async (args = {}) => applyFindArgs(pins, args),
    findFirst: async (args = {}) => applyFindArgs(pins, { ...args, take: 1 })[0] ?? null,
    findUnique: async ({ where, select } = {}) =>
      applySelect(pins.find(row => matchesWhere(row, where)) ?? null, select),
    create: async ({ data }) => {
      const now = nextDate();
      const row = {
        id: data.id ?? `pin${++seq}`,
        characterId: data.characterId,
        userId: data.userId,
        conversationId: data.conversationId ?? null,
        content: data.content,
        category: data.category ?? 'fact',
        createdAt: data.createdAt ?? now,
        updatedAt: data.updatedAt ?? now,
      };
      pins.push(row);
      return clone(row);
    },
    update: async ({ where, data }) => {
      const row = pins.find(item => matchesWhere(item, where));
      if (!row) throw new Error('Pin not found for update');
      Object.assign(row, data, { updatedAt: nextDate() });
      return clone(row);
    },
    updateMany: async ({ where, data }) => {
      let count = 0;
      for (const row of pins) {
        if (!matchesWhere(row, where)) continue;
        Object.assign(row, data);
        count++;
      }
      return { count };
    },
    delete: async ({ where }) => {
      const index = pins.findIndex(item => matchesWhere(item, where));
      if (index < 0) throw new Error('Pin not found for delete');
      const [removed] = pins.splice(index, 1);
      return clone(removed);
    },
    deleteMany: async ({ where }) => {
      let count = 0;
      for (let i = pins.length - 1; i >= 0; i--) {
        if (!matchesWhere(pins[i], where)) continue;
        pins.splice(i, 1);
        count++;
      }
      return { count };
    },
  };

  const characterDelegate = {
    findMany: async (args = {}) => {
      const rows = applyFindArgs(characters, args);
      if (!(args.select && args.select._count)) return rows;
      return rows.map(row => ({
        ...row,
        _count: { remixes: characters.filter(c => c.remixOfId === row.id).length },
      }));
    },
    findFirst: async (args = {}) => applyFindArgs(characters, { ...args, take: 1 })[0] ?? null,
    findUnique: async ({ where, select } = {}) =>
      applySelect(characters.find(row => matchesWhere(row, where)) ?? null, select),
    create: async ({ data }) => {
      const rollback = nextDate();
      const row = {
        id: data.id ?? `char${++seq}`,
        createdAt: data.createdAt ?? rollback,
        ...character,
        ...data,
      };
      row.id = data.id ?? `char${seq}`;
      characters.push(row);
      return clone(row);
    },
    update: async ({ where, data }) => {
      const row = characters.find(item => matchesWhere(item, where));
      if (!row) throw new Error('Character not found for update');
      Object.assign(row, data);
      return clone(row);
    },
    updateMany: async ({ where, data }) => {
      let count = 0;
      for (const row of characters) {
        if (!matchesWhere(row, where)) continue;
        Object.assign(row, data);
        count++;
      }
      return { count };
    },
    delete: async ({ where }) => {
      const index = characters.findIndex(item => matchesWhere(item, where));
      if (index < 0) throw new Error('Character not found for delete');
      const [removed] = characters.splice(index, 1);
      return clone(removed);
    },
  };

  const userDelegate = {
    findUnique: async ({ where, select } = {}) =>
      applySelect(users.find(row => matchesWhere(row, where)) ?? null, select),
    findFirst: async (args = {}) => applyFindArgs(users, { ...args, take: 1 })[0] ?? null,
    create: async ({ data }) => {
      const row = { id: data.id ?? `user${++seq}`, ...data };
      users.push(row);
      return clone(row);
    },
    update: async ({ where, data }) => {
      const row = users.find(item => matchesWhere(item, where));
      if (!row) throw new Error('User not found for update');
      Object.assign(row, data);
      return clone(row);
    },
  };

  const prisma = {
    character: characterDelegate,
    user: userDelegate,
    message: messageDelegate,
    $transaction: async fn => fn(prisma),
    $executeRaw: async () => 1,
    $queryRaw: async () => [],
  };
  if (!options.noConversationModel) prisma.conversation = conversationDelegate;
  if (!options.noPinModel) prisma.pinnedMemory = pinnedMemoryDelegate;

  return {
    prisma,
    character,
    user,
    characters,
    users,
    conversations,
    messages,
    pins,
    nextDate,
    delegates: { conversation: conversationDelegate, pinnedMemory: pinnedMemoryDelegate },
  };
}

function replaceModules(replacements) {
  const originals = [];
  for (const [modulePath, exports] of replacements) {
    const id = require.resolve(modulePath);
    const old = require.cache[id];
    require.cache[id] = { id, filename: id, loaded: true, exports };
    originals.push([id, old]);
  }
  return () => {
    for (const [id, old] of originals) {
      if (old) require.cache[id] = old;
      else delete require.cache[id];
    }
  };
}

async function openChatHarness(options = {}) {
  const store = options.store ?? createMemoryStore(options);
  let currentUserId = options.userId === undefined ? 'owner' : options.userId;
  let rateLimitResult = options.rateLimitResult ?? { limited: false, retryAfterSeconds: 0 };
  const captured = [];
  let replyHandler = options.replyHandler ?? (async (_messages, onChunk) => {
    const text = 'A quiet reply.';
    onChunk?.(text);
    return { text, provider: 'test', finishReason: 'stop' };
  });

  const moduleReplacements = [
    [path.resolve(__dirname, '../../dist/lib/db'), { prisma: store.prisma }],
    [path.resolve(__dirname, '../../dist/lib/auth'), { getCurrentUserId: async () => currentUserId }],
    [path.resolve(__dirname, '../../dist/lib/rateLimit'), {
      checkRateLimit: () => (typeof rateLimitResult === 'function' ? rateLimitResult() : rateLimitResult),
      getClientIp: () => '127.0.0.1',
    }],
  ];
  if (options.ttsMock) {
    moduleReplacements.push([path.resolve(__dirname, '../../dist/lib/providers/tts'), options.ttsMock]);
  }
  const restoreModules = replaceModules(moduleReplacements);

  const providersPath = require.resolve(path.resolve(__dirname, '../../dist/lib/providers'));
  const providers = require(providersPath);
  const originalStream = providers.streamChatWithFallback;
  const originalSummarize = providers.summarizeConversation;
  providers.summarizeConversation = async () => 'A short continuity summary.';
  providers.streamChatWithFallback = async (messages, onChunk, onFailover, _signal, params) => {
    captured.push({ messages: structuredClone(messages), params: { ...(params ?? {}) } });
    return replyHandler(messages, onChunk, params, onFailover);
  };

  const routerPath = require.resolve(path.resolve(__dirname, '../../dist/routes/chat'));
  delete require.cache[routerPath];
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/chat', require(routerPath).default);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err?.message ?? String(err) }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;

  const harness = {
    store,
    origin,
    providers,
    captured,
    request: async (routePath, { method = 'GET', body, headers = {} } = {}) => {
      const response = await fetch(`${origin}${routePath}`, {
        method,
        headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let json;
      try { json = JSON.parse(text); } catch { /* streaming/text response */ }
      return { status: response.status, headers: response.headers, text, json };
    },
    chat: async (characterId, body, method = 'POST') => {
      const response = await fetch(`${origin}/chat/${characterId}`, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let json;
      try { json = JSON.parse(text); } catch { /* streaming/text response */ }
      return { status: response.status, headers: response.headers, text, json };
    },
    setReply: handler => { replyHandler = handler; },
    setUserId: id => { currentUserId = id; },
    setRateLimit: next => { rateLimitResult = next; },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      providers.streamChatWithFallback = originalStream;
      providers.summarizeConversation = originalSummarize;
      delete require.cache[routerPath];
      restoreModules();
    },
  };
  return harness;
}

function parseEvents(body) {
  return [...body.matchAll(/\u0000EVT:(.*?)\u0000/g)].map(match => JSON.parse(match[1]));
}

module.exports = {
  createMemoryStore,
  openChatHarness,
  parseEvents,
  matchesWhere,
  applySelect,
  replaceModules,
};
