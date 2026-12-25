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

test('expanded English and Hinglish intimate/sexual physical actions trigger reactions cleanly without false positives', () => {
  const touchCases = [
    '*i grope her breasts*',
    '*i kiss her neck and suck her earlobe*',
    '*i pull down her panties*',
    '*i unhook her bra*',
    '*i grind against her*',
    '*i finger her*',
    '*i go down on her*',
    '*i eat her out*',
    '*i thrust into her*',
    '*i straddle her*',
    '*i play with her nipples*',
    '*i spread her thighs*',
    '*i hike up her skirt*',
    '*i cum inside her*',
    'main uski kamar daba raha hoon',
    'main uske honth choom leta hoon',
    'main uski gaand masal raha hoon',
    'main uski chuchi choos raha hoon',
    'main uski bra khol deta hoon',
  ];
  for (const text of touchCases) {
    assert.equal(stimulus.detectStimulus(text, 'Abigail'), 'touch', text);
  }

  // Ongoing physical intimacy keeps tactile awareness active.
  for (const text of ['*i grope her breasts*', '*i grind against her*', '*i finger her*', 'main uski gaand masal raha hoon']) {
    const detail = stimulus.detectStimulusDetail(text, 'Abigail');
    assert.equal(detail.kind, 'touch', text);
    assert.equal(detail.ongoing, true, text);
  }

  // Non-physical / unrelated ordinary lines must not false-positive on short verb stems.
  const nonStimulus = [
    'I ridicule her jokes sometimes.',
    'I track her down on the map.',
    'Do not blow up her phone.',
    'I never patronize you.',
    'We will party at her place.',
  ];
  for (const text of nonStimulus) {
    assert.equal(stimulus.detectStimulus(text, 'Abigail'), null, text);
  }

  // Mature scene gate activates in explicit mode for broad English + Hinglish sexual cues.
  const matureCases = [
    '*i pull down her panties*',
    '*i kiss her breasts*',
    '*i finger her*',
    '*i go down on her*',
    '*i unhook her bra*',
    '*i play with her clit*',
    'main uski gaand daba raha hoon',
    'main uski chuchi choos raha hoon',
    'main uski bra khol deta hoon',
    'she is dripping wet and moaning',
  ];
  for (const content of matureCases) {
    assert.equal(isMatureSceneActive({ explicitMode: true, recentHistory: [{ role: 'user', content }] }), true, content);
    assert.equal(isMatureSceneActive({ explicitMode: false, recentHistory: [{ role: 'user', content }] }), false, content);
  }

  // Ordinary, medical, and private-thought lines stay false.
  for (const content of [
    'How was your day?',
    'My breasts are sore after surgery.',
    '*I imagine having sex with her.*',
    'Do not blow me away with spoilers.',
  ]) {
    assert.equal(isMatureSceneActive({ explicitMode: true, recentHistory: [{ role: 'user', content }] }), false, content);
  }
});

test('scenario-accurate vocal cues distinguish intimate impact, sharp impact, playful impact, and ongoing grip', () => {
  // Combined grab + slap preserves BOTH intimate_impact AND ongoing grip awareness.
  const combo = stimulus.detectStimulusDetail('*i grab and slap her ass* hey momm', 'Abigail');
  assert.equal(combo.kind, 'impact');
  assert.equal(combo.intimate, true);
  assert.equal(combo.ongoing, true);
  assert.equal(combo.scenario, 'intimate_impact');

  const comboNote = roleplayInput.buildDirectorTailNote('*i grab and slap her ass* hey momm', undefined, 'Abigail');
  assert.match(comboNote, /THIS TURN CALLS FOR A REAL VOCAL \+ PHYSICAL REACTION NOW/);
  assert.match(comboNote, /"Ohh—!"/);
  assert.match(comboNote, /"Fuck—"/);
  assert.match(comboNote, /hand\/grip is still on the persona right now/i);

  // Non-intimate sharp impact gets Ouch/Fuck/Hey cues.
  const sharp = stimulus.detectStimulusDetail('*I smack him on the arm*', 'Abigail');
  assert.equal(sharp.scenario, 'sharp_impact');
  const sharpNote = roleplayInput.buildDirectorTailNote('*I smack him on the arm*', undefined, 'Abigail');
  assert.match(sharpNote, /"Ouch!"/);
  assert.match(sharpNote, /"Fuck!"/);

  // Playful tickle gets laugh/yelp cues.
  const playful = stimulus.detectStimulusDetail('*I tickle her ribs*', 'Abigail');
  assert.equal(playful.scenario, 'playful_impact');
  const playfulNote = roleplayInput.buildDirectorTailNote('*I tickle her ribs*', undefined, 'Abigail');
  assert.match(playfulNote, /sudden laugh, yelp/i);

  // Preposition form ("slap on her ass") triggers impact too.
  assert.equal(roleplayInput.isPhysicalImpactOnPersona('*I slap on her ass*', 'Abigail'), true);
  assert.equal(stimulus.detectStimulusDetail('*I slap on her ass*', 'Abigail').scenario, 'intimate_impact');

  // Intimate touch gets scenario-fitting vocal reaction cues.
  const intimateTouchNote = roleplayInput.buildDirectorTailNote('*i squeeze her ass*', undefined, 'Abigail');
  assert.match(intimateTouchNote, /THIS TURN CALLS FOR A REAL VOCAL \+ PHYSICAL REACTION NOW/);
  assert.match(intimateTouchNote, /"Ohh—"/);
  assert.match(intimateTouchNote, /"Mmm—"/);
});
