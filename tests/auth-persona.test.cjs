const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');
const { replaceModules, createMemoryStore } = require('./helpers/chatHarness.cjs');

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

test('GET /me returns persona fields for the signed-in user and null user when signed out', async () => {
  const store = createMemoryStore({
    user: {
      personaName: 'Aarav',
      personaGender: 'man',
      personaPronouns: 'he/him',
      personaDetails: 'Loves old films.',
    },
  });
  const harness = await openAuthHarness({ store });
  try {
    const signedIn = await harness.request('/auth/me');
    assert.equal(signedIn.status, 200);
    assert.equal(signedIn.json.user.personaName, 'Aarav');
    assert.equal(signedIn.json.user.personaGender, 'man');
    assert.equal(signedIn.json.user.personaPronouns, 'he/him');
    assert.equal(signedIn.json.user.personaDetails, 'Loves old films.');

    harness.setUserId(null);
    const signedOut = await harness.request('/auth/me');
    assert.equal(signedOut.status, 200);
    assert.deepEqual(signedOut.json, { user: null });
  } finally {
    await harness.close();
  }
});

test('PUT /me trims, stores, partially updates, and clears persona fields', async () => {
  const harness = await openAuthHarness();
  try {
    const created = await harness.request('/auth/me', {
      method: 'PUT',
      body: {
        personaName: '  Aarav  ',
        personaGender: ' man ',
        personaPronouns: ' he/him ',
        personaDetails: '  Delhi student.\nLoves chai.  ',
      },
    });
    assert.equal(created.status, 200);
    assert.equal(created.json.user.personaName, 'Aarav');
    assert.equal(created.json.user.personaGender, 'man');
    assert.equal(created.json.user.personaPronouns, 'he/him');
    assert.equal(created.json.user.personaDetails, 'Delhi student.\nLoves chai.');
    assert.equal(harness.store.user.personaName, 'Aarav');

    // Partial update only touches the supplied persona field.
    const partial = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaName: '  Dev  ' },
    });
    assert.equal(partial.status, 200);
    assert.equal(partial.json.user.personaName, 'Dev');
    assert.equal(partial.json.user.personaGender, 'man');
    assert.equal(partial.json.user.personaPronouns, 'he/him');
    assert.equal(partial.json.user.personaDetails, 'Delhi student.\nLoves chai.');

    // Empty/whitespace strings and null both clear a field.
    const cleared = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaName: '', personaGender: null, personaPronouns: '   ', personaDetails: null },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.user.personaName, null);
    assert.equal(cleared.json.user.personaGender, null);
    assert.equal(cleared.json.user.personaPronouns, null);
    assert.equal(cleared.json.user.personaDetails, null);

    const fetched = await harness.request('/auth/me');
    assert.equal(fetched.json.user.personaName, null);
    assert.equal(fetched.json.user.personaDetails, null);
  } finally {
    await harness.close();
  }
});

test('PUT /me validates persona fields without saving invalid updates', async () => {
  const harness = await openAuthHarness();
  try {
    for (const field of ['personaName', 'personaGender', 'personaPronouns', 'personaDetails']) {
      for (const bad of [123, true, {}, ['x']]) {
        const response = await harness.request('/auth/me', {
          method: 'PUT',
          body: { personaName: 'ShouldNotSave', [field]: bad },
        });
        assert.equal(response.status, 400, `${field} rejects ${JSON.stringify(bad)}`);
        assert.equal(response.json.error, 'Persona profile fields must be text.');
      }
    }

    const limits = [
      ['personaName', 80],
      ['personaGender', 60],
      ['personaPronouns', 60],
      ['personaDetails', 2000],
    ];
    for (const [field, max] of limits) {
      const response = await harness.request('/auth/me', {
        method: 'PUT',
        body: { [field]: 'x'.repeat(max + 1) },
      });
      assert.equal(response.status, 400, `${field} enforces max ${max}`);
      assert.equal(response.json.error, `That persona field must be ${max} characters or fewer.`);
    }
    assert.equal(harness.store.user.personaName, null);
    assert.equal(harness.store.user.personaDetails, null);

    // Boundary lengths are accepted (and trimmed before saving).
    const atLimit = await harness.request('/auth/me', {
      method: 'PUT',
      body: {
        personaName: ` ${'n'.repeat(80)} `,
        personaGender: 'g'.repeat(60),
        personaPronouns: 'p'.repeat(60),
        personaDetails: 'd'.repeat(2000),
      },
    });
    assert.equal(atLimit.status, 200);
    assert.equal(atLimit.json.user.personaName.length, 80);
    assert.equal(atLimit.json.user.personaGender.length, 60);
    assert.equal(atLimit.json.user.personaPronouns.length, 60);
    assert.equal(atLimit.json.user.personaDetails.length, 2000);
  } finally {
    await harness.close();
  }
});

test('PUT /me requires a signed-in user', async () => {
  const harness = await openAuthHarness({ userId: null });
  try {
    const response = await harness.request('/auth/me', {
      method: 'PUT',
      body: { personaName: 'Aarav' },
    });
    assert.equal(response.status, 401);
    assert.equal(response.json.error, 'Not signed in.');
    assert.equal(harness.store.user.personaName, null);
  } finally {
    await harness.close();
  }
});
