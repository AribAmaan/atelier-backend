const test = require('node:test');
const assert = require('node:assert/strict');
const { streamCompleteReply } = require('../dist/lib/providers/completeReply');
const { dropRepeatedSentences } = require('../dist/lib/providers/replyRepeat');
const { depthContinuationSuffix } = require('../dist/lib/providers/completeReply');
const { cleanAssistantResponse } = require('../dist/lib/providers');
const { CONVERSATION_AWARENESS_RULES } = require('../dist/lib/conversationAwareness');

// Shapes taken from a real chat where a top-up call restarted the reply.
const first = "Fine, English. She looks up at you, lips already parted, voice dropping to a rough whisper. I'm not some girl you found at a bar. You're mine. Only mine.";

test('a restarted reply is cut back to its first copy', () => {
  const doubled = `${first} She sinks lower, gaze locking on yours. ${first}`;
  const cleaned = dropRepeatedSentences(doubled);
  assert.equal(cleaned, `${first} She sinks lower, gaze locking on yours.`);
});

test('a sentence repeated inside one reply is removed, with its orphaned one-word tail', () => {
  const text = "Main tumhe kabhi jaane nahi dungi, tum jaante ho na? Tum meri zimmedari ho. Meri. She sinks lower. Tum meri zimmedari ho. Meri. Sirf meri.";
  const cleaned = dropRepeatedSentences(text);
  assert.equal(cleaned.match(/zimmedari/g).length, 1);
  assert.equal(cleaned.match(/Meri\./g).length, 1);
  assert.match(cleaned, /Sirf meri\.$/);
});

test('near-identical rewordings count as repeats, different sentences do not', () => {
  assert.equal(dropRepeatedSentences('She watches the rain fall on the old window. She watches the rain fall on the old window!'), 'She watches the rain fall on the old window.');
  const distinct = 'She watches the rain fall on the old window. He closes the book and finally looks up at her.';
  assert.equal(dropRepeatedSentences(distinct), distinct);
});

test('lines repeated from the previous replies are dropped, short dialogue is kept', () => {
  const prior = ["Main tumhe kabhi jaane nahi dungi, tum jaante ho na? She rests a hand on your shoulder."];
  const next = "Haan. Main tumhe kabhi jaane nahi dungi, tum jaante ho na? Come here, sit down.";
  assert.equal(dropRepeatedSentences(next, prior), 'Haan. Come here, sit down.');
  assert.equal(dropRepeatedSentences('Haan. Sit down.', ['Haan. Sit down.']), 'Haan. Sit down.');
});

test('trimmed copy-paste openings from the prior reply are dropped, and stripped mid-quote tags merge cleanly', () => {
  const prior = [
    'Abigail’s head snaps sideways under the harder slap, her cheek blazing with a fresh, searing heat that sends her breath hitching in a sharp, ragged gasp. "Enough."',
    '"There," she murmurs, voice thick and rough with that southern drawl. "Now decide."',
  ];
  const trimmedCopy = 'Abigail’s head snaps sideways under the harder slap, her cheek blazing as her breath hitches in a sharp, ragged gasp. "Go ahead then."';
  assert.equal(dropRepeatedSentences(trimmedCopy, prior), '"Go ahead then."');

  const gluedQuotes = '"This is what you wanted, isn\'t it?" she murmurs, voice thick and rough with that southern drawl. "Me, right here."';
  const cleanedQuotes = dropRepeatedSentences(gluedQuotes, ['She leans in. she murmurs, voice thick and rough with that southern drawl.']);
  assert.equal(cleanedQuotes, '"This is what you wanted, isn\'t it? Me, right here."');
});

test('Devanagari sentences are compared too', () => {
  const t = 'मैं तुम्हें कभी जाने नहीं दूँगी। चलो बैठो। मैं तुम्हें कभी जाने नहीं दूँगी।';
  assert.equal(dropRepeatedSentences(t), 'मैं तुम्हें कभी जाने नहीं दूँगी। चलो बैठो।');
});

test('a reply that is only repeats is kept rather than emptied, unless a continuation allows empty', () => {
  const t = 'You already know what I am going to say here.';
  assert.equal(dropRepeatedSentences(t, [t]), t);
  assert.equal(dropRepeatedSentences(t, [t], { allowEmpty: true }), '');
});

test('depth top-up that restarts the reply adds nothing', () => {
  assert.equal(depthContinuationSuffix(first, first), '');
  assert.equal(depthContinuationSuffix(first, `${first} `), '');
});

test('depth top-up that restarts and then adds new text keeps only the new text', () => {
  const suffix = depthContinuationSuffix(first, `${first} She tugs you closer and does not look away.`);
  assert.equal(suffix, ' She tugs you closer and does not look away.');
});

test('a normal depth top-up is untouched, with natural spacing', () => {
  assert.equal(depthContinuationSuffix('She waits by the door.', 'Then she finally speaks, quietly.'), ' Then she finally speaks, quietly.');
  assert.equal(depthContinuationSuffix('She waits by the door. ', 'Then she finally speaks, quietly.'), 'Then she finally speaks, quietly.');
});

test('the saved reply is cleaned against the earlier replies', () => {
  const prior = ['Tum meri zimmedari ho, aur main tumhe kisi aur ke paas nahi jaane dungi.'];
  const out = cleanAssistantResponse('Tum meri zimmedari ho, aur main tumhe kisi aur ke paas nahi jaane dungi. Ab baith jao aur batao kya hua.', 10, prior);
  assert.equal(out, 'Ab baith jao aur batao kya hua.');
});

test('prompt rules tell the character to follow the requested language and never loop', () => {
  assert.match(CONVERSATION_AWARENESS_RULES, /LANGUAGE:.*switch immediately/s);
  assert.match(CONVERSATION_AWARENESS_RULES, /NO LOOPS:/);
  assert.match(CONVERSATION_AWARENESS_RULES, /REACTION:.*never from a habit.*Most turns are ordinary and need no exclamation.*Never add one as filler/s);
  assert.doesNotMatch(CONVERSATION_AWARENESS_RULES, /REACTION SIZE|never open with a calm summary/);
  assert.match(CONVERSATION_AWARENESS_RULES, /NO INVENTED HISTORY:.*family, past, or relationships/s);
  assert.match(CONVERSATION_AWARENESS_RULES, /NATURAL TURN:.*Mirror the user's format.*Keep the user's meaningful choices, dialogue, consent, and inner state theirs/s);
});

function fakeStream(outputs) {
  const calls = [];
  const stream = async (messages, onToken, _signal, params) => {
    calls.push(messages);
    const out = outputs[calls.length - 1] ?? '';
    onToken(out);
    params?.onFinish?.('stop');
    return out;
  };
  return { stream, calls };
}
const params = { minWords: 20, targetWords: 24, maxWords: 60, continuationMaxTokens: 160 };
const shortReply = 'She waits by the door, arms folded, watching you closely.';

test('a natural stop below the word floor is NOT topped up and streams as-is', async () => {
  const { stream, calls } = fakeStream([shortReply]);
  const shown = [];
  const result = await streamCompleteReply(stream, [{ role: 'user', content: 'hi' }], t => shown.push(t), undefined, params);
  assert.equal(calls.length, 1, 'no hidden minimum-length continuation');
  assert.equal(result.text, shortReply);
  assert.equal(result.continuations, 0);
  assert.equal(shown.join(''), result.text);
});

test('complete sentences stream live while the provider is still writing', async () => {
  const text = 'She waits by the door. Then she sighs and finally lets her shoulders drop. "Come in before the rain gets worse," she says quietly.';
  let calls = 0;
  const shown = [];
  const stream = async (_m, onToken, _s, p) => {
    calls++;
    for (const piece of text.match(/\S+\s*/g)) onToken(piece);
    p?.onFinish?.('stop');
    return text;
  };
  const result = await streamCompleteReply(stream, [{ role: 'user', content: 'hi' }], t => shown.push(t), undefined, params);
  assert.equal(calls, 1);
  assert.ok(shown.length > 1, 'first sentences are published before the stream ends');
  assert.equal(shown.join(''), result.text);
});

test('a short first pass streams live and is not grown after a natural stop', async () => {
  const sentences = (n, tag) => Array.from({ length: n / 10 }, (_, i) =>
    Array.from({ length: 10 }, (_, j) => `${tag}${i}w${j}`).join(' ') + '.').join(' ');
  let call = 0;
  const stream = async (_m, onToken, _s, p) => {
    const text = sentences(30, 'a');
    call++;
    for (const piece of text.match(/\S+\s*/g)) onToken(piece);
    p.onFinish('stop');
    return text;
  };
  const emits = [];
  const r = await streamCompleteReply(stream, [{ role: 'user', content: 'hi' }], c => emits.push(c), undefined,
    { minWords: 105, maxWords: 130, targetWords: 120, maxTokens: 256, continuationMaxTokens: 160 });
  const words = s => s.trim().split(/\s+/).length;
  assert.equal(call, 1, 'natural stop is accepted without a top-up');
  assert.ok(emits.length > 1, 'the reply streams sentence by sentence');
  assert.equal(words(r.text), 30);
  assert.equal(emits.join('').trim(), r.text.trim());
});

test('a token cutoff below the ceiling triggers bounded continuation recovery without duplicating the echoed tail', async () => {
  const sentences = (n, tag) => Array.from({ length: n / 10 }, (_, i) =>
    Array.from({ length: 10 }, (_, j) => `${tag}${i}w${j}`).join(' ') + '.').join(' ');
  const first = sentences(40, 'a');
  let call = 0;
  const stream = async (_m, onToken, _s, p) => {
    const text = call++ === 0 ? first : first + ' ' + sentences(70, 'b'); // recovery echoes the tail, then continues
    for (const piece of text.match(/\S+\s*/g)) onToken(piece);
    p.onFinish(call === 1 ? 'length' : 'stop');
    return text;
  };
  const emits = [];
  const r = await streamCompleteReply(stream, [{ role: 'user', content: 'hi' }], c => emits.push(c), undefined,
    { minWords: 105, maxWords: 130, targetWords: 120, maxTokens: 256, continuationMaxTokens: 160 });
  const words = s => s.trim().split(/\s+/).length;
  assert.equal(call, 2, 'only a provider-reported length cutoff asks for continuation');
  assert.ok(words(r.text) > 40);
  assert.ok(words(r.text) <= 130);
  assert.equal(r.text.split('a0w0').length, 2, 'echoed prefix appears once');
  assert.equal(emits.join('').trim(), r.text.trim());
});

test('a first pass already at the floor still streams live (no hold)', async () => {
  const sentences = (n, tag) => Array.from({ length: n / 10 }, (_, i) =>
    Array.from({ length: 10 }, (_, j) => `${tag}${i}w${j}`).join(' ') + '.').join(' ');
  const stream = async (_m, onToken, _s, p) => {
    const text = sentences(120, 'c');
    for (const piece of text.match(/\S+\s*/g)) onToken(piece);
    p.onFinish('stop');
    return text;
  };
  const emits = [];
  await streamCompleteReply(stream, [{ role: 'user', content: 'hi' }], c => emits.push(c), undefined,
    { minWords: 105, maxWords: 130, targetWords: 120, maxTokens: 256, continuationMaxTokens: 160 });
  assert.ok(emits.length > 1, 'long-enough replies keep streaming');
});

test('the length envelope is restated as a tail system message next to the final turn', () => {
  const { planReply } = require('../dist/lib/providers/replyPolicy');
  const { insertTailSystemMessage, LENGTH_MARKER } = require('../dist/lib/providers/recencyAnchor');
  const plan = planReply(9, 'hi', '', { adaptiveRhythm: false });
  assert.match(plan.lengthReminder, /105.130 words/);
  assert.match(plan.lengthReminder, /about 120/);
  const msgs = [{ role: 'system', content: 'persona' }, { role: 'assistant', content: 'old' }, { role: 'user', content: 'hi' }];
  insertTailSystemMessage(msgs, plan.lengthReminder);
  insertTailSystemMessage(msgs, plan.lengthReminder); // idempotent
  assert.equal(msgs.length, 4);
  assert.equal(msgs[2].role, 'system');
  assert.ok(msgs[2].content.startsWith(LENGTH_MARKER));
  assert.equal(msgs[3].content, 'hi');
  // Adaptive rhythm is ON by default: a light greeting gets the rapid sizing.
  assert.match(planReply(6, 'hi').lengthReminder, /6.70 words/);
  assert.match(planReply(6, 'hi').lengthReminder, /about 14/);
  assert.match(planReply(5, 'hi').lengthReminder, /6.60 words/);
  assert.match(planReply(5, 'hi').lengthReminder, /about 12/);
  assert.match(planReply(10, 'hi').lengthReminder, /6.130 words/);
  assert.match(planReply(10, 'hi').lengthReminder, /about 18/);
  // Control arm (flag off) restores Strawberry and Balanced's full floors.
  assert.match(planReply(6, 'hi', '', { adaptiveRhythm: false }).lengthReminder, /50.70 words/);
  assert.match(planReply(5, 'hi', '', { adaptiveRhythm: false }).lengthReminder, /40.60 words/);
  assert.match(planReply(10, 'hi', '', { adaptiveRhythm: false }).lengthReminder, /105.130 words/);
});
