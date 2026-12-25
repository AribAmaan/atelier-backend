const test = require('node:test');
const assert = require('node:assert/strict');
const stimulus = require('../dist/lib/stimulus.js');
const roleplayInput = require('../dist/lib/roleplayInput.js');
const { planReply } = require('../dist/lib/providers/replyPolicy.js');
const { isMatureSceneActive } = require('../dist/lib/providers/matureScene.js');

test('detectStimulus recognizes English and Hinglish physical stimuli', () => {
  assert.equal(stimulus.detectStimulus('*I slap her*', 'Abigail'), 'impact');
  assert.equal(stimulus.detectStimulus('*I slap Abigail*', 'Abigail'), 'impact');
  assert.equal(stimulus.detectStimulus('*i grab her ass* you look soo good today', 'Abigail'), 'touch');
  assert.equal(stimulus.detectStimulus('i grab her ass you look soo good today', 'Abigail'), 'touch');
  assert.equal(stimulus.detectStimulus('*I kiss her neck*', 'Abigail'), 'touch');
  assert.equal(stimulus.detectStimulus('*I hug her*'), 'comfort');
  assert.equal(stimulus.detectStimulus('I pour cold water on you'), 'temperature');
  assert.equal(stimulus.detectStimulus('I suddenly grab her arm'), 'startle');

  // Hinglish phrasing goes through the same deterministic detector.
  assert.equal(stimulus.detectStimulus('maine usko thappad maara'), 'impact');
  assert.equal(stimulus.detectStimulus('thanda paani daal'), 'temperature');
  assert.equal(stimulus.detectStimulus('achanak chilla'), 'startle');
  assert.equal(stimulus.detectStimulus('gale laga'), 'comfort');
});

test('detectStimulus ignores negated, hypothetical, and questioning lines', () => {
  const notReal = [
    "I won't slap you",
    "Don't hug her",
    'Agar main tujhe thappad maarungi?',
    'I almost poured cold water on you',
    'I want to hug you',
    'Main tujhe thappad nahi maarungi',
  ];
  for (const text of notReal) {
    assert.equal(stimulus.detectStimulus(text), null, text);
  }
  assert.equal(stimulus.buildStimulusNote('I want to hug you'), '');
});

test('detectStimulus evaluates sentences and roleplay segments separately', () => {
  assert.equal(stimulus.detectStimulus("I won't argue. *I hug her*"), 'comfort');
  assert.equal(stimulus.detectStimulus("I won't argue. I hug her"), 'comfort');
  assert.equal(stimulus.detectStimulus('Just talking to you.'), null);
});

test('buildDirectorTailNote adds stimulus guidance without forcing a stock reaction', () => {
  assert.equal(roleplayInput.buildDirectorTailNote('Nice weather today.'), '');
  assert.equal(roleplayInput.buildDirectorTailNote("I won't slap you"), '');

  const impact = roleplayInput.buildDirectorTailNote('*I slap her*', undefined, 'Abigail');
  assert.match(impact, /physically hitting or touching the persona/);
  assert.match(impact, /Then continue in their own voice\./);
  assert.match(impact, /A light touch gets a small reaction\. Do not default to "Ah!" or "Ow!"/);

  const comfort = roleplayInput.buildDirectorTailNote('*I hug her*');
  assert.match(comfort, /The persona has just been offered a comforting touch\./);
  assert.match(comfort, /A light touch gets a small reaction\. Do not default to "Ah!" or "Ow!"/);
  assert.doesNotMatch(comfort, /physically hitting or touching the persona/);

  const touch = roleplayInput.buildDirectorTailNote('*i grab her ass* you look soo good today', undefined, 'Abigail');
  assert.match(touch, /The user just made direct physical contact with the persona\./);
  assert.match(touch, /do not ignore the physical action/i);
  assert.match(touch, /hand\/grip is still on the persona right now/i);

  assert.match(
    roleplayInput.buildDirectorTailNote('I suddenly grab her arm'),
    /Something has just startled the persona\./
  );
  assert.match(
    roleplayInput.buildDirectorTailNote('I pour cold water on you'),
    /The persona has just felt a sharp temperature change\./
  );
  assert.equal(roleplayInput.buildDirectorTailNote('I want to hug you'), '');
});

test('clause-scoped negation preserves real physical actions paired with polite phrasing or questions', () => {
  assert.equal(stimulus.detectStimulus('mom if u dont mind i grab her ass you look soo good today', 'Abigail'), 'touch');
  assert.equal(stimulus.detectStimulus('i was squeezing her ass', 'Abigail'), 'touch');
  assert.equal(stimulus.detectStimulus('i squeeze her ass, you like that?', 'Abigail'), 'touch');
  assert.equal(stimulus.detectStimulus('i slap her ass not too hard', 'Abigail'), 'impact');
  assert.equal(stimulus.detectStimulus('i pat her ass', 'Abigail'), 'touch');
  assert.equal(stimulus.detectStimulus('i pat her shoulder', 'Abigail'), 'comfort');
  assert.equal(stimulus.detectStimulus('i press against her from behind', 'Abigail'), 'touch');
  assert.equal(stimulus.detectStimulus('i slide my hand up her skirt', 'Abigail'), 'touch');

  const detail = stimulus.detectStimulusDetail('i was squeezing her ass', 'Abigail');
  assert.equal(detail.kind, 'touch');
  assert.equal(detail.ongoing, true);

  // Short physical actions stay on the full reply envelope instead of shrinking to 18 words.
  const squeezePlan = planReply(10, '*i squeeze her ass*', '', { characterName: 'Abigail' });
  assert.equal(squeezePlan.beat, 'normal');
  assert.equal(squeezePlan.minWords, 105);
  const slapPlan = planReply(10, 'hey babe *slap her ass*', '', { characterName: 'Abigail' });
  assert.equal(slapPlan.beat, 'normal');
  assert.equal(slapPlan.minWords, 105);

  // Explicit mode enables rich sensory intimacy guidance for direct intimate physical actions.
  assert.equal(isMatureSceneActive({ explicitMode: true, recentHistory: [{ role: 'user', content: '*i squeeze her ass*' }] }), true);
  assert.equal(isMatureSceneActive({ explicitMode: true, recentHistory: [{ role: 'user', content: 'hey babe *slap her ass*' }] }), true);
  assert.equal(isMatureSceneActive({ explicitMode: false, recentHistory: [{ role: 'user', content: '*i squeeze her ass*' }] }), false);
});
