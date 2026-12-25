# RoliChat — Chatting Experience & Feel Audit

**Date:** 24 Dec 2026  
**Scope:** Backend (`atelier-backend-main`) — streaming, latency, prompt/persona quality, memory, user control, voice, conversation flow, localization, engagement loops.  
**Comparison:** Character.AI, Janitor AI, Kindroid, Replika, SpicyChat, Nomi, Chub AI (official docs/blogs + 2026 companion-app research).  
**Type:** Read-only product + code audit. No code changes were made for this report; earlier compatibility work remains intact and tests were green (372/372) at audit start.

> **Assumption note:** Yeh backend-only audit hai. Frontend source repo me nahi hai, isliye UI rendering/caching/smoothing ko directly judge nahi kiya gaya. Jahan frontend kuch recover kar sakta hai, wahan bhi server-side SSE behavior aur events risk paida karte hain — woh clear kiya gaya hai. Latency numbers config defaults + code path se derive kiye gaye hain, live production p50/p95 measurement se nahi.

---

## 1. Verdict — Ek Line Mein

RoliChat ka **prompt craft, persona grounding, narrator/director parsing, adaptive rhythm, variants/pins/conversations ka base** kaafi soch-samajh ke banaya gaya hai — lekin **"feel" ka asli problem architecture hai, safety nahi**: reply dikhne se pehle sentence-buffer/guard me late hai, phir stream ke baad text badal sakta hai; provider chain sequential hai isliye latency ka lamba tail hai; "premium" engine same free provider pool par sirf prompt/sampling badalta hai; memory user ke control me transparent nahi; aur creator/user control (lorebook, alt greetings, branching, multi-persona, voice calls) competitors ke table-stakes ke muqable missing hai.

**Sabse bada risk:** User ko lagta hai "AI slow hai, beech me badalta hai, bhool jata hai, aur mujhe control nahi hai." Yeh teeno cheezein directly code me trace hoti hain.

---

## 2. Method & Evidence

- Code walkthrough: `src/routes/chat.ts`, `src/lib/providers/*`, `src/lib/hazelnutContext.ts`, `src/lib/conversationAwareness.ts`, `src/lib/roleplayInput.ts`, `src/lib/stimulus.ts`, `src/lib/relationship.ts`, `src/routes/characters.ts`, `src/routes/auth.ts`, `prisma/schema.prisma`.
- Prompt measurement: `npm run report:prompt` (repo estimator; `TOKEN_REDUCTION.md` batata hai estimator real BPE se ~1.6x zyada padhta hai, isliye dono numbers alag-alag quote kiye gaye hain).
- Competitor features: official 2026 docs/blogs (links Section 6 me).
- Research signal: arXiv 2605.08093, *Playing Games with My Heart: An Evaluation of AI Companion Apps* (2026).
- Line references is build ke current files ke hain; future refactors me shift ho sakte hain.

---

## 3. Jo Pehle Se Acha Hai (Credit Where Due)

Audit me ye strengths clear dikhe — inhe todna nahi hai:

| Area | Kya solid hai | Evidence |
|---|---|---|
| Prompt craft | Persona precedence guard, "show don't tell" delivery craft, narrator vs dialogue distinction, Hinglish script-matching rule, no-invented-history rule | `roleplayCraft.ts`, `conversationAwareness.ts`, `roleplayInput.ts` |
| Response pacing | Adaptive rhythm ON by default — rapid/light beat par reply genuinely short ho sakti hai; fixed word ceiling tier ko inflate nahi hone deta | `replyPolicy.ts:11–15, 132–174` |
| Long-history attempt | Rolling summary + manual pins + local lexical/n-gram/hashed-concept recall without embeddings/model call; forget ke baad old memory regenerate nahi hoti | `hazelnutContext.ts`, `chat.ts:388–457, 2080–2224` |
| Input understanding | `*asterisks*` ko narrator/director canon treat karna, main persona vs supporting character line handle karna | `roleplayInput.ts` |
| Conversation primitives | Stories/conversations, message variants + swipes, edit, regenerate-as-variant, pins, story-scoped forget, `/chats` aliases | `chat.ts:98–147, 452–510, 1720–1800, 2080–2224` |
| Voice catalog | Multi-provider TTS (Groq/ElevenLabs/OpenAI), deterministic voice per character, Hinglish/Hindi language detection, WAV concat | `tts.ts` |
| Ops hygiene | Per-provider circuit breakers, token accounting, content-free reply telemetry, SSE keep-alive, client-disconnect abort | `providers/index.ts`, `replyTelemetry.ts`, `chat.ts:1232–1268` |
| Compatibility work | Persona alias, memory `pinnedFacts`, `/chats`, voice alias, stimulus guidance, variant metadata — additive and tests passing | Earlier commit-on-disk work; `tests/safe-compat.test.cjs`, `tests/stimulus.test.cjs` |

**Matlab:** Problem "kuch bana hi nahi" nahi hai. Problem ye hai ki **jo bana hai woh user tak sahi time par, sahi shape me, aur user ke control ke saath nahi pahunch raha.**

---

## 4. Top 5 Feel-Killers (Executive Summary)

| # | Problem | User ko kaisa feel hota hai | Severity | Fix Effort |
|---|---|---|---|---|
| 1 | Streaming sentence-buffered hai; first sentence se pehle kuch nahi dikhta; stream ke baad `reply_final` text badal sakta hai | "Reply late aati hai, phir achanak jump/rewrite hoti hai" | **P0** | S–M |
| 2 | Provider fallback sequential hai; worst-case wait bahut lamba; koi global request deadline nahi | "Kabhi-kabhi typing bahut der tak chalti rehti hai / reply hi nahi aati" | **P0** | M |
| 3 | "Choco Hazelnut" premium bhi wahi free provider/model pool use karta hai; sirf prompt/sampling/window badalta hai | "Paid engine bhi same-feel sahi nahi lagta; quality din-din badalti hai" | **P0** | M–L |
| 4 | Fixed prompt ~4.7–5.1k estimated tokens (compact target 2800) + Hinglish conciseness vs 105–130 word guidance ka conflict | "Hinglish me reply lambi, mixed ya thodi robotic lagti hai; chhoti baat par bhi paragraph" | **P0** | S–M |
| 5 | Memory black box hai; forget ke baad purane messages "too old to edit" ho jate hain; background summary lag/drop kar sakti hai | "Bhool gaya / yaad nahi rakha / main edit bhi nahi kar sakta" | **P0** | M |

---

## 5. Detailed Findings

### P0 — Chat Feel Ko Directly Todne Wale

#### P0.1 — Streaming late dikhta hai aur stream ke baad text badal sakta hai

**Kya ho raha hai**
- `streamCompleteReply` tokens ko turant forward nahi karta. Jab tak **poora sentence** complete na ho aur `maxWords` ke andar fit na ho, `onToken` call hi nahi hota (`completeReply.ts:65–82`). Lambe first sentence ya punctuation-heavy opening par screen blank rehti hai.
- Upar se refusal guard initial chunks ko rokta hai jab tak punctuation/decision threshold tak classify na ho (`providers/index.ts:800–833`; attempt wrapper `:853–881`).
- Stream ke baad `cleanAssistantResponse(fullText.trim(), ...)` chalta hai (`chat.ts:1275`) jo speaker label strip, closer removal, action markup repair, word-ceiling clamp, etc. kar sakta hai (`replyPolish.ts`, `completeReply.ts:86`), aur phir **authoritative** `reply_final` event alag text bhejta hai (`chat.ts:1342`).
- Agar provider `finishReason === "length"` de to same reply me continuation append hota hai (`completeReply.ts:104+`).

**User impact**
- Client agar `reply_delta` render karta hai aur `reply_final` par replace karta hai → visible flicker/jump/correction.
- Client agar `reply_final` ko ignore karke delta par bharosa kare → saved reply aur shown reply mismatch.
- Stop dabane par, agar pehla sentence abhi complete nahi hua, reply DB me save ho jati hai lekin user ne kuch dekha hi nahi (`chat.ts:1270–1326` + abort path).

**Fix (priority order)**
1. **Stream = final contract banao.** Ya to deterministic cleanup streaming se pehle karo, ya cleanup ko purely additive/repair-only banao jo already-visible characters delete na kare. `reply_final` ka text streamed text ke barabar ho (ya explicit `reply_patch` event ke saath aaye, silent replace nahi).
2. Sentence-buffering ki jagah **phrase/clause-level flush** ya word-level streaming karo; hard word ceiling ko prompt + `max_tokens` se enforce karo, post-hoc retraction se nahi.
3. Refusal guard ko kam se kam first-sentence tak decide karne do (ya normal replies par zero-buffer heuristic); Stop-before-first-sentence par draft ko visible/finalized dikhao.
4. Regression test: `reply_delta` concat === `reply_final` for deterministic cases; at least patch-count = 0.
5. Frontend team ke saath event contract document karo (`reply_delta`, `reply_final`, `variants`, `failover`, `reply_incomplete`).

---

#### P0.2 — Latency ka lamba tail: sequential provider fallback, no hedged request, no global budget

**Kya ho raha hai**
- First-token timeouts: NVIDIA **14s**, Groq **8s**, SambaNova **6s**, Cloudflare **5s**, Ollama **30s** (`providers/index.ts:611–617`).
- Chain sequential hai: NVIDIA keys → Groq keys → SambaNova → Cloudflare → Ollama (`buildChain` `:645–743`); `streamChatWithFallback` candidate-by-candidate try karta hai (`:935–985`). Koi hedging/parallel race nahi.
- `chat.ts:1243–1257` me explicitly comment hai: **no request-level hard timeout**. Reason valid hai (client abort signal chain ko kill kar deta hai), lekin iska side effect ye hai ki ek cold 14s NVIDIA attempt pehle poori wait kara sakta hai, phir Groq par jaata hai.
- Mid-stream provider fail hone par, visible text ke baad doosre provider par switch nahi hota (voice mixing avoid karne ke liye, `providers/index.ts:914–917`), to reply adhoori ya stalled feel hoti hai.

**User impact**
- Cold request par TTFT 14s+ ja sakta hai; multiple failures par worst case minute(s) tak.
- Same message, same character — kabhi 1.5s, kabhi 15s. User ise "AI moody hai" samajhta hai.

**Fix**
1. **Hedged requests:** pehle candidate se 1.5–2.5s (ya uske p95 TTFT) tak first token na aaye to backup candidate parallel start karo; jo pehle token de use jeetne do, loser cancel. Output mixing se bachne ke liye hedge sirf **first visible token se pehle**.
2. Static order ki jagah **live health/TTFT-based ordering** (recent success latency, breaker half-open state, provider region).
3. Internal **request budget** (e.g., first-token 8–10s, total 60–90s) jo client `stopController` se separate ho — chain ko failover karne deta ho, abort nahi karta.
4. Cold/provider-specific timeout tune karo; first candidate ke liye shorter TTFT window + hedge.
5. Telemetry me per-reply: queued/attempted providers, TTFT, first-visible latency, fallback count, total duration. Existing `providerStats` + `replyTelemetry` ko extend karo.

---

#### P0.3 — "Premium" Choco Hazelnut ka model parity gap

**Kya ho raha hai**
- Engines (`engines.ts:93–129`) sirf config differences hain: Strawberry `intelligence 6`, window 11, summarize trigger 18, temp 0.79, topP 0.92; Choco Hazelnut `intelligence 10`, window 15, summarize trigger 31, temp 0.87, topP 0.95, richer voice notes.
- Provider/model chain engine ya tier se **nahi badalta** (`buildChain` `providers/index.ts:645–743`); dono engines same free/open pool par chalte hain — NVIDIA Nemotron, Groq `qwen/qwen3.6-27b`, SambaNova, Cloudflare, Ollama.
- Ulta pattern bhi mila: premium compact prompt me voice examples **2 turns × 300 chars** tak truncate hote hain (`providers/index.ts:404–424`), jabki standard prompt 8 turns tak bhejta hai (`:434–449`). Yaani paid engine ko style guidance kam mil sakti hai.
- Fallback provider badalne se tone, adherence, aur formatting consistent nahi rehti.

**User impact**
- "Plus kharida, reply wahi generic/free jaisi hai" — premium ka perceived value sirf lamba reply + zyada prompt text lagta hai, better brain nahi.
- Same character ka reply provider ke hisaab se badalna = personality inconsistency.

**Fix**
1. Premium ke liye **real differentiated model strategy**: at least 1 pinned flagship/high-quality model (ya strong open model via paid inference) + stable fallback ordering; quality-first routing for Plus.
2. Provider fallback preserve behavior contract: model-family-aware fallbacks (same-ish model family/prompt contract) instead of random chain.
3. Premium prompt me voice examples kam na karo; balki better structured style exemplars do (2–4 high-signal turns, not truncated mid-sentence).
4. Transparency: API response/telemetry me `engineId`, model/provider used (already logs), user-facing "model" label optional.
5. A/B benchmark: same 50-prompt eval set par Strawberry vs Hazelnut output quality/coherence/latency measure karo; tabhi "premium" claim credible.

---

#### P0.4 — Prompt bloat + instruction conflict (especially Hinglish)

**Kya ho raha hai**
- `npm run report:prompt` (repo estimator) fixed blocks:
  - craft rules **863** tokens
  - input/narration rules **1129**
  - awareness rules **1551**
  - depth line **90**
  - voice notes **104 / 255**
  - reply envelope **289**
  - focus guard **129**
  - persona anchor **90**
  - Whole fixed prompt fixture par **4718–5147 estimated tokens**.
- `TOKEN_REDUCTION.md` ke real BPE counts historically ~2.6k–3.8k tokens/request the aur prompt ka **85–95% fixed instruction text** (`TOKEN_REDUCTION.md:25`); repo estimator real se ~1.6x zyada padhta hai.
- Premium compact context ka target **2800 estimated tokens** hai (`hazelnutContext.ts:261–276`). Fixed prompt hi usse bada hai → compact budget practically **protected overflow** hai; context selection savings advertise jaisi nahi milti.
- Conflict: language rule kehti hai Hinglish/Hindi me "answer clearly and **concisely**" (`conversationAwareness.ts:4`), lekin normal tier envelope **105–130 words** (Plus) / 50–70 (manual/Strawberry) hai (`replyPolicy.ts:22,33–34,46–47`). Adaptive rhythm rapid beats par chhota karta hai (`:132–174`), par normal beat par wording hi contradiction paida karti hai.

**User impact**
- Hinglish me natural short reply ki jagah lamba mixed-language paragraph; ya model rules ko balance karne me script/tone todta hai.
- Prompt jitna bada, small/quantized fallback models me adherence utni kam; output zyada generic/instruction-summary jaisa.

**Fix**
1. Awareness rules ko **~1551 → ~500–700 tokens** tak compress karo without semantic loss (duplicate rules `ROLEPLAY_CRAFT_RULES`/mode/natural turn me repeat hote hain).
2. Hinglish guidance ko envelope ke saath **align** karo: "same language, natural length; short beat = 1–3 sentences; weighty beat = tier range" — contradiction hatao.
3. Fixed prompt ke liye hard budget banao (e.g., ≤ 1800–2000 real BPE) aur CI check/`report:prompt` ko budget test banao; compact mode me target sirf tab rakho jab woh achievable ho.
4. Add a **Hinglish eval set** (10–15 prompts: casual, emotional, intimate, narrator-heavy) with assertions: script romanized Devanagari mix nahi, no English-only drift, length within tier, no repetition.

---

#### P0.5 — Memory: user control missing, forget bug, summary lag/drop

**Kya ho raha hai**
- Memory = ek rolling summary (`memorySummary`) + manual pins + local lexical/n-gram/hashed-concept recall (`hazelnutContext.ts:71–140, 212–364`). Older recall sirf latest **24** older messages + keyword sweep se aane wali **~16** rows tak bounded hai (`chat.ts:413–441`).
- Koi auto-extracted **editable fact list** nahi; koi memory usage indicator nahi; fact search/pin/rate/delete/scope UI endpoints nahi (pins CRUD hai, facts nahi).
- Cross-chat memory sirf **global pins** tak; per-conversation summary alag rehti hai.
- Summary **fire-and-forget** hai reply ke baad (`chat.ts:1362–1364`). `maybeSummarize` character-wide lock use karti hai (`:2328`), aur agar summarization lag/fail ho to `relevant.length > summarizeTrigger * 2` hone par history silently recent window tak slice ho jati hai (`chat.ts:1015`) — beech ke messages na raw context me, na summary me.
- **Forget bug:** `PUT /memory { forget: true }` `summarizedThrough = totalMessages` set kar deta hai (`chat.ts:2139–2141`). Edit route check karta hai `positionAmongAll <= summarizedThrough` → **"That message is too old to edit."** (`chat.ts:916–917`). Yaani memory forget karne ke baad purane messages edit se lock ho jate hain.

**User impact**
- "Maine forget kiya, phir bhi purani baat edit nahi kar sakta" — confusing.
- "Character ne kya yaad rakha hai?" ka koi transparent answer nahi; user repeat karta rehta hai.
- Long chat me memory silently gaps chhodti hai khi summary lag kare.

**Fix**
1. **Memory v2:** structured auto-extracted facts (per conversation + character/global scope), each with source, editable/pin/delete/rate; relevant subset inject karo. Summary ko facts + arcs ka overview banao.
2. Forget ko edit-lock se **decouple** karo: forget memory clearing/cutoff kare, par message edit ko invalidate-and-resummarize path do (edit karte hi us point se summary cursor reset + re-summary trigger).
3. Summarization lag par **silent drop band karo**: pre-reply fold if unsummarized exceeds threshold; retry queue; agar fail ho to at least last K messages verbatim + explicit "memory update failed" telemetry (user-facing optional).
4. Expose memory usage & "kya yaad hai" (facts + summary + recall count) via API, maybe sidecar UI ke liye.

---

#### P0.6 — Character-wide concurrency lock: ek chat doosri chat ko block karta hai

**Kya ho raha hai**
- `activeGenerations` aur `activeSummaries` `Set<string>` hain jo **characterId** par keyed hain (`chat.ts:41–46, 800–806, 2111, 2328`).
- Middleware non-GET request ko same character ke liye 409 deta hai jab koi generation/summary chal rahi ho (`chat.ts:46`); individual routes bhi check karte hain (rename, delete, memory forget, conversation create/update, `speak` etc.).
- In-memory set hai — multiple server instances par safe nahi.

**User impact**
- Ek story me reply aa rahi ho to doosri story rename/delete/voice-play ya memory edit 409 deta hai.
- Multi-device par same character ke do tabs ek doosre ko block karte hain.
- Load balancer ke 2 instances ho to double-generation/race possible.

**Fix**
1. Lock key = `conversationId` (legacy unscoped ke liye `characterId:legacy`) — sirf same thread ke mutations/generation ko serialize karo.
2. Non-history endpoints (rename, GET, voice `/speak`, pin list) ko lock se bilkul free karo.
3. Multi-instance ke liye DB-level lock/row version ya short-TTL distributed lock (Redis) + idempotency par `turnId` already hai usko use karo.
4. SSE response me `conversationId` consistently bhejo taaki frontend lock/optimistic state per thread rakhe.

---

### P1 — Missing Table-Stakes (Competitors Ke Paas Standard Hai)

#### P1.1 — Creator/user control layer missing; `roleplayNotes` overly gated aur remix me kho jata hai

- **Alt greetings:** schema/API me ek hi `greeting` hai. Competitor ecosystem me multiple greetings/swipeable intros standard hain.
- **Lorebook/world info:** koi keyword-triggered world entries nahi (Character.AI Lorebook, Chub Lorebooks). `story` ek per-request blob hai (`scene`, `persona`, `boundaries`, `tone`) jo `buildStoryContext` se prompt me jaata hai (`storyContext.ts`) — persist nahi hota, keywords par activate nahi hota.
- **Author's note / advanced custom prompt:** user-level ya per-chat custom system prompt nahi (Janitor advanced prompts).
- **`roleplayNotes`:** sirf explicit characters ke liye save hoti hai (`characters.ts:153, 535–537`) aur remix par copy nahi hoti (`characters.ts:604–636`). Yaani SFW creator notes likh hi nahi sakta, aur remixer ko source ke notes nahi milte.
- **Character system prompt override:** koi field nahi; prompt builder global rules + persona fields hi use karta hai.

**Fix:** schema/API additive fields — `alternateGreetings[]`, `authorNote`, `customPrompt`, `lorebookId/worldInfo`, `roleplayNotes` always allowed + copied on remix. Prompt builder me priority order define karo (safety/global rules > character system prompt > author's note > story context > persona fields) aur prompt budget me capped slots rakho.

---

#### P1.2 — Persona aur language preferences dead-end

- User me ek hi persona set hai (`personaName/Gender/Pronouns/Details`, `schema.prisma:24–27`); multi-persona switching nahi. SpicyChat plans par 3/10/50/100 personas deta hai (official docs).
- `preferredLanguage` DB me stored hai (`schema.prisma:31`, `auth.ts:401,459,476`) lekin chat/TTS prompt builder isse **padhta hi nahi** — sirf user ke latest message ki script par rely karta hai. Naye chat me first message tak language default English-ish rehti hai.
- `defaultModel` bhi auth me store hota hai par backend routing me consume nahi hota (frontend shayad engineId bhejta ho).
- Hinglish ke liye turn director/repetition heuristics English-centric hain (P1.6).

**Fix:** multi-persona CRUD + per-conversation personaId; `preferredLanguage` ko prompt + TTS voice selection + fallback greeting me wire karo; Hinglish/Hindi evaluation set aur script-aware heuristics add karo.

---

#### P1.3 — Branching/retry model adhoora

- Edit user message **saare later messages delete** kar deta hai (`chat.ts:919–931`) — no fork/branch, no "edit & keep original". Competitor apps me swipes/branches se alternate timelines standard hain.
- Regenerate sirf **last assistant message** par kaam karta hai (`chat.ts:932–948`); purane messages ke variants swipe se dikhte hain par regenerate nahi ho sakte ("Nothing to regenerate yet").
- Variants server-side already hain (`variantsJson`, `activeVariant`), to base ready hai — product layer missing hai.

**Fix:** `branchFromMessageId` / `parentMessageId` model; edit = new branch create (purana branch preserve) optionally; regenerate any assistant message by branching (ya variant append with child-branch copy). API additive rakho taaki current clients same rahein.

---

#### P1.4 — Memory productization (P0.5 ka feature half)

Even after bug fixes, competitors ke paas:
- **Character.AI:** Story Memory, Facts tabs (persona/character/side characters), Memory Usage, pinned messages protected.
- **SpicyChat:** Memory Manager — memories auto/manual (`Auto` vs `Yours`), "who it's about" tags, search/add/edit/pin/rate/delete.
- **Replika:** Memory tab me auto memories dekhna/edit/delete + manually add.
- **Kindroid:** Learned Context (viewable/editable), cascaded memory, journals.
- **Nomi:** short/medium/long-term memory + Mind Map overviews + group/solo shared memory.
- RoliChat: sirf summary text edit/forget + pins; no fact-level control/usage.

**Fix roadmap:** P0.5 ke saath memory facts schema + endpoints + UI hooks. "Memory usage" event ko chat response/SSE me optional field ke roop me add karo (backward compatible).

---

#### P1.5 — Voice/TTS: blocking, no streaming/cache, no calls/STT/custom voices

- `POST /api/chat/:id/speak` poora text synthesize karke WAV return karta hai — Groq chunks sequentially (`tts.ts:270–280`), koi partial streaming playback nahi, koi audio cache nahi. Long reply = long wait.
- Explicit Groq voice diya ho to provider order me Groq ko first move kar deta hai (`tts.ts:169–185, 317–334`), jabki catalog kehta hai Groq voices `multilingual: false` (`tts.ts:31–36`). Hinglish/Hindi reply ke liye bhi explicit English Groq voice choose ho sakti hai.
- Koi voice calls, STT (user voice input), voice messages/notes, custom voice design/cloning nahi. Kindroid voice design + calls/video + proactive voice notes deta hai; Replika voice/video calls + memory continuity; Nomi voice messages + hands-free calls (same history).
- TTS language detection marathi/other scripts par bhi depend karta hai — Hinglish romanized text ka pronunciation quality provider par depend karta hai, aur koi pronunciation dictionary/normalization nahi.

**Fix:** sentence-level streaming TTS (pehla sentence ready hote hi play), audio cache `(voiceId, normalizedText, provider)` hash, explicit voice ke saath language mismatch warning/auto-route, voice selection UI me language capability dikhao; Phase 2 me STT + push-to-talk voice notes + custom voices.

---

#### P1.6 — Turn director / repetition guard English-centric

- `turnDirector.ts` ke stock-tic regexes (`:183–196`), English beat verbs (`:95–139`), opening/closing/question heuristics English patterns par tuned hain. Hinglish/Hindi me wahi "same gesture/phrase repeat" aur "har reply question se end" detect kam hota hai, aur steer text bhi English me jaata hai.
- Hinglish me "speaking for the user" ka deterministic guard nahi hai (prompt rule hai, lekin post-check sirf formatting/repeat hai).
- Repetition guard `replyRepeat.ts` sentence-level hai; paraphrase/gesture repetition Hinglish me slip ho sakti hai.

**Fix:** language-agnostic features (token n-gram over Devanagari + romanized Hindi stopwords, punctuation patterns `?`, em-dash action beat count) + Hinglish phrase banks; optional LLM-free user-agency check (second-person action claims in assistant text? careful not to false-positive roleplay narration) — start with eval-driven prompt + heuristics, not brittle blocks.

---

#### P1.7 — Relationship progression cosmetic hai

- `computeRelationshipLevel` = `min(100, floor(totalMessages/50*100)) + 15 if explicitEverUsed` (`relationship.ts:15–18`), persisted partly on Character (`chat.ts:2285–2318`).
- Yeh level **prompt me inject nahi hota** — character ki behavior/response par koi asar nahi. Count bhi **character-wide** hai, per conversation nahi; doosri story ke messages bhi level badha dete hain.
- Competitor companion apps (Replika XP/levels, relationship status) progression ko experience/consistency se tie karte hain (official help docs).

**Fix:** ya to level ko prompt me relationship stage/milestones ke roop me wire karo (per-conversation, safe/non-explicit gating preserve), ya UI se misleading progress bar hatao. Add "relationship events" server-side (first vulnerable share, apology, etc.) instead of raw message count.

---

#### P1.8 — Public template par one-tap chat nahi (remix wall)

- Chat route ownership check: `character.ownerId !== userId` → 404 (`chat.ts:797–798`).
- Public character ko chat karne ke liye pehle `/api/characters/:id/remix` karke apna copy banana padta hai (`characters.ts:604–636`), jo `isPublic: false` private copy banata hai aur `roleplayNotes` copy nahi karta.
- Discovery → first message funnel me ye extra step drop-off hai; competitor apps public character par seedha chat allow karte hain (with creator's settings).

**Fix:** "chat now" flow: public/approved template par send karte hi implicit scoped instance/conversation create karo (copy-on-write), creator ko remix count/credit; ya explicit UI me one-tap "Chat" = auto-remix. Ownership checks ko conversation/instance level par le jao.

---

#### P1.9 — Engagement loops missing (proactive, journal, group)

- Koi proactive message / check-in / re-engagement push nahi.
- Koi character journal / "kal kya hua" recap memory artifact nahi (Kindroid journals).
- Group chats nahi (Kindroid groupchats; Nomi group chats with shared long-term memory).
- Ye "feel" ke long-term retention drivers hain — especially companion-use segment me.

**Fix:** Phase 2: scheduled proactive message job (opt-in, rate-limited, consent-aware), journal generation from summary/facts, group-chat conversation model with participant-scoped memory access.

---

### P2 — Delight & Differentiation

- Story arcs/milestones: "arc summary" alag from facts; user-controlled arc pivots.
- Scene cards / chapter markers / pin important turns.
- Branch visualization + alternate timeline share.
- Voice notes shareable cards, character intro voice sample.
- Model picker / "Deep mode" (quality vs speed) with transparent provider label.
- Reply style controls (dialogue-heavy vs narration-heavy, length dial) — Character.AI Style Control jaisa.
- Cost/latency dashboard per reply in debug mode; prompt A/B flags already exist (`roleplayFlags.ts`) — eval harness se jodo.
- Memory export/import + "delete everything I said about X" scoped forget.

---

## 6. Competitor Benchmarks (Official Sources, 2026)

| Dimension | RoliChat aaj (code) | Benchmark | Official source |
|---|---|---|---|
| Memory transparency/editing | Rolling summary + pins; forget; no fact list/usage | Character.AI: Story Memory, Facts (persona/character/side), Memory Usage, protected pinned messages | [blog.character.ai/memory](https://blog.character.ai/memory) |
| Memory manager UX | Pins only; no search/rate/tag | SpicyChat Memory Manager: Auto vs Yours, who-it's-about tags, add/edit/pin/rate/delete | [docs.spicychat.ai/.../memory-manager](https://docs.spicychat.ai/product-guides/premium-features/memory-manager), [Memory](https://docs.spicychat.ai/product-guides/premium-features/memory) |
| Editable memory (consumer) | Summary edit/forget only | Replika Memory tab: view/edit/delete auto memories + add manually | [help.replika.com](https://help.replika.com/hc/en-us/articles/37208679176077-How-does-Replika-s-memory-work), [replika.com/app](https://replika.com/app) |
| Learned/auto context | Summary only; no editable learned notes | Kindroid Learned Context + cascaded memory | [kindroid.ai/v2/docs/memory](https://kindroid.ai/v2/docs/memory), [chat features](https://kindroid.ai/v2/docs/chat-features-and-tools) |
| Long-term memory & recall UX | Local lexical/n-gram recall; no usage UI | Nomi short/medium/long-term memory + Mind Map overviews; group/solo shared memory | [wiki.nomi.ai](https://wiki.nomi.ai/How_does_Nomi_memory_and_knowledge_work%3F), [Mind Map 2.0](https://nomi.ai/updates/mind-map-2-0-bringing-nomi-memory-into-view), [group memory](https://wiki.nomi.ai/How_does_long-term_memory_work_in_group_chats%3F) |
| Lorebooks / world info | None (per-request `story` blob) | Character.AI Lorebook (keyword-activated world entries, reusable across characters); Chub Lorebooks | [blog.character.ai/lorebook](https://blog.character.ai/lorebook), [support.character.ai Lorebooks](https://support.character.ai/hc/en-us/articles/52739596326811-Lorebooks), [docs.chub.ai Lorebooks](https://docs.chub.ai/docs/advanced-setups/lorebooks) |
| Custom prompts / author control | Per-request `story` only; no persisted custom prompt/author note | Janitor AI Advanced Prompts / custom prompt + chat memory & context management | [Advanced Prompting 101](https://help.janitorai.com/en/article/advanced-prompting-101-1ka4aon), [Chat Memory](https://help.janitorai.com/en/article/chat-memory-context-management-9oivt3), [User Guides](https://help.janitorai.com/en/category/user-guides-vtspde) |
| Chat styles / model variety | 2 prompt profiles on same provider pool; no flagship parity | Character.AI Chat Styles: PipSqueak 3, ShortSqueak (free), DeepSqueak/LongSqueak (premium; LongSqueak 4x memory + Style Control) | [blog.character.ai/new-styles-new-plan](https://blog.character.ai/new-styles-new-plan) |
| User personas | 1 per account | SpicyChat: up to 3/10/50/100 personas by plan | [User Personas docs](https://docs.spicychat.ai/product-guides/premium-features/user-personas), [Plans](https://support.spicychat.ai/support/solutions/articles/153000260533-plans-and-what-s-included) |
| Voice | Blocking full-audio TTS; catalog voices; no cache/stream/calls/STT | Kindroid: voice design + custom voice samples, voice/video calls, proactive voice notes; Replika voice/video calls; Nomi voice messages + hands-free calls sharing chat history | [Kindroid voice](https://docs.kindroid.ai/voice), [Kindroid calls](https://kindroid.ai/v2/docs/voice-calls-and-video-calls), [Replika voice](https://replika.com/ai-voice-call), [Nomi voice](https://wiki.nomi.ai/How_does_Nomi_voice_work%3F) |
| Proactive / journals | None | Kindroid proactive messages (about plans/day) + journals | [Kindroid update log](https://kindroid.ai/v2/docs/update-log) |
| Group chats | None | Kindroid groupchats (each has own memory); Nomi group chats share long-term memory | [Kindroid groupchats](https://kindroid.ai/v2/docs/groupchats/), [Nomi group memory](https://wiki.nomi.ai/How_does_long-term_memory_work_in_group_chats%3F) |
| Progression | Counter only; not in prompt | Replika XP/levels unlock rewards & relationship depth | [Replika XP help](https://help.replika.com/hc/en-us/articles/360055809432-What-is-XP-and-how-does-it-work), [Levels](https://help.replika.com/hc/en-us/articles/37208462290829-How-do-Replika-levels-work) |

### Player-by-player snapshot

- **Character.AI** — Sabse strong "memory + creator control" stack: Story Memory/Facts/Memory Usage + Lorebooks + Chat Styles (PipSqueak 3, ShortSqueak, LongSqueak with 4x memory & Style Control). Lesson: memory ko user-visible/editable product banao, prompt text hi sab kuch nahi.
- **Janitor AI** — Power-user control: JLLM/proxy, advanced custom prompts, structured chat memory/context templates. Lesson: creators/advanced users ko prompt-level control do.
- **Kindroid** — Companion-depth benchmark: Learned Context + cascaded memory + journals + voice design/cloning + calls/video + proactive messages + groupchats. Lesson: retention "feel" = proactive + voice + memory continuity.
- **Replika** — Consumer-simple memory tab (see/edit/delete/add) + voice/video + XP/levels. Lesson: memory control ko simple rakho, progress ko meaningful banao.
- **SpicyChat** — Memory Manager (auto vs yours, who-it's-about tags, add/edit/pin/rate/delete) + multiple personas by plan. Lesson: facts ko first-class CRUD object banao.
- **Nomi** — Layered memory (short/medium/long) + Mind Map + voice messages/calls + group memory sharing. Lesson: memory retrieval ko visible/explainable banao.
- **Chub AI** — Lorebooks/world info + presets/custom keys. Lesson: world knowledge ko reusable keyword-triggered entries me do.

---

## 7. Research & User-Complaint Signals

**Paper:** *Playing Games with My Heart: An Evaluation of AI Companion Apps* (arXiv:2605.08093, 2026) — five popular companion apps ka UX evaluation: onboarding, feature exploration, design patterns, parasocial engagement, performance issues. Companion category me "feel" sirf reply text nahi — **memory continuity, perceived control, voice, proactive behavior, aur transparent system behavior** milkar banta hai.

**Recurring user complaints across competitors (2025–26 discussions/reviews):**
1. **"It forgot what I told it"** — memory failures & no way to see/fix what's remembered.
2. **"It repeats itself / same gestures, same closing questions"** — repetition & stock phrasing.
3. **"It speaks for me / controls my character"** — user agency loss.
4. **"It went OOC / drifted from persona"** — persona decay over long chats; fallback models badalne par aur zyada.
5. **"Replies are slow / laggy stream"** — TTFT and mid-stream stalls.

RoliChat ke code me in paancho ke liye partial mitigations hain (craft rules, awareness rules, turn director, repeat guard, recency anchor, adaptive rhythm), lekin **P0.1/P0.2/P0.4/P0.5** inhe user ke experience me weak bana dete hain.

---

## 8. Prioritized Roadmap

### Phase 0 — 1–2 hafte: "Feel-breaking bugs" (low risk, high perceived gain)

Goal: reply turant dikhe, badle nahi, memory edit ho sake, ek chat doosri chat ko block na kare.

1. **Streaming contract fix (P0.1)**
   - First visible text = first token/phrase, complete sentence ka wait nahi.
   - `reply_final` === streamed text (ya explicit patch event); cleanup before stream.
   - Stop-before-first-sentence behavior fix + tests.
2. **Concurrency keys (P0.6)**
   - Lock per conversation; free non-history endpoints; keep `turnId` idempotency.
3. **Memory correctness (P0.5 part)**
   - Forget vs edit-lock decouple; edit triggers summary invalidation/re-summary.
   - Summary pre-reply fold/retry; remove silent mid-history drop risk; add telemetry.
4. **Provider latency quick wins (P0.2)**
   - Hedged first-token request for #1/#2 candidates; health-based ordering; separate internal request budget.
5. **Hinglish + prompt conflict fix (P0.4 part)**
   - Language rule vs length envelope contradiction remove; compress awareness rules; Hinglish eval set.
6. **Premium prompt examples fix (P0.3 part)**
   - Premium path me voice examples truncate na karo; behavior tests add karo.

**Exit metrics:** first-visible p50 < 1.8s / p95 < 4s; 0 silent final-text changes; edit after forget works; cross-story 409 = 0; prompt fixed budget reduced ≥ 20%; 372+ tests green.

### Phase 1 — 3–6 hafte: Table-stakes parity

1. **Memory v2 product layer (P1.4)**
   - Facts schema (scope: conversation/character/global; source; auto/manual; pinned/rating), CRUD/search endpoints, memory usage in API/SSE, recall explainability.
2. **Creator & user control (P1.1)**
   - Alternate greetings, persisted author's note, custom prompt (user/character level), lorebook keyword entries, `roleplayNotes` always saved + copied on remix.
3. **Branching/retry (P1.3)**
   - Branch model; edit = fork; regenerate any assistant message; variants preserved.
4. **Persona + language (P1.2)**
   - Multi-persona CRUD + per-conversation selection; `preferredLanguage` wired to prompt/TTS/defaults.
5. **Voice v2 (P1.5)**
   - Sentence-streamed TTS playback, cache, language-aware voice routing fix for explicit Groq voices, voice notes.
6. **One-tap public chat (P1.8)** + **relationship progression meaning (P1.7)**.
7. **Premium model parity (P0.3 rest)** — pinned flagship/strong fallback for Plus; eval benchmark.

**Exit metrics:** memory fact edit/pin/delete usage tracked; Hinglish eval pass ≥ 90%; voice time-to-first-audio < 2s; public→first-message conversion measurable; regenerate/retry success > 99%.

### Phase 2 — 2–3 mahine: Differentiation & retention

1. Proactive messages + character journal (opt-in, rate-limited).
2. Voice calls / STT push-to-talk / custom voice design (provider-cost aware).
3. Group chats with participant-scoped memory.
4. Branch tree UI support + arc/chapter markers + style controls (dialogue vs narration, length dial).
5. Memory import/export + scoped "forget about X" + explainable recall ("yaad hai kyunki…").
6. Observability: per-reply TTFT/fallback/token/memory-hit dashboard + A/B eval harness on `replyTelemetry`.

---

## 9. Kya Nahi Badalna (Guardrails)

Earlier workstream ke constraints abhi bhi binding hain — inhe is audit ke naam par mat todo:

- **No safe-version safety filters import:** no `ageGate.ts`, overbroad character/name/anime blocks, age-descriptor heuristics, blanket under-18 `age_restricted`, broad sexual suppression, `purge-restricted-chats.cjs`, `ChatArchive`, seed character removal, avatar restrictions, ya safe `completeReply` hold-until-floor top-up.
- **Original raw behavior preserve:** 18+ only + consent + no coercion/incapacitation + under-18 non-explicit boundaries waise hi rahen.
- **Additive & backward compatible:** existing response shapes/errors jo tests assert karte hain, unhe preserve karo; legacy memory response me `pinnedFacts` sirf requested par ho.
- **Tests:** har change ke baad `npm run build` + `npm test` green (currently 372/372); prompt changes ke liye `npm run report:prompt` diff review.
- **No silent behavior rewrite under "optimization":** prompt compression wording-only ho, instruction remove na ho; streaming cleanup never delete visible text.

---

## 10. Measurement Plan (Audit Ko Verify Kaise Karein)

| Metric | Kaise measure | Target |
|---|---|---|
| First-visible latency (TTFT) | SSE first `reply_delta` timestamp − request start; provider attempt logs | p50 ≤ 1.8s, p95 ≤ 4s |
| Stream integrity | Concat(all `reply_delta`) vs `reply_final` diff count | 100% match (or explicit patch count 0) |
| Fallback rate / time | `providerStats` + per-reply attempt log | fallback < 10%; no > 8s first attempt without hedge |
| Prompt size | `npm run report:prompt` + real BPE sample (o200k) | fixed budget ≤ 2000 real BPE; compact target achievable |
| Hinglish quality | 15-prompt eval: language/script match, length envelope, repetition, user-agency | ≥ 90% pass |
| Memory reliability | Probe questions after 50+ turns; summary failure rate; edit-after-forget test | recall hit ≥ 85%; summary failure < 1% |
| Concurrency | Two conversations same character parallel send/edit | no 409 on different thread; no duplicate reply |
| Voice | `/speak` time-to-first-audio; cache hit-rate | first audio ≤ 2s for first sentence |
| Engagement | regenerate rate, swipe usage, D1/D7, msgs/session, memory tab usage | baseline → +10–20% after Phase 1 |

---

## 11. Appendix — Key File Map

| File | Role in chat feel |
|---|---|
| `src/routes/chat.ts` | Main pipeline: context assembly, SSE, cleanup, memory, variants, conversations, TTS `/speak`, concurrency locks |
| `src/lib/providers/completeReply.ts` | Sentence-buffered streaming, ceiling clamp, cutoff continuation |
| `src/lib/providers/index.ts` | Prompt builder, refusal guard, provider chain, fallback, summarization prompts |
| `src/lib/providers/replyPolicy.ts` | Word envelopes, adaptive rhythm, token budgets |
| `src/lib/providers/turnDirector.ts` | Deterministic shape steers & repetition heuristics |
| `src/lib/providers/replyPolish.ts` | Post-stream formatting/closer/speaker-label cleanup |
| `src/lib/providers/engines.ts` | Strawberry vs Choco Hazelnut configs |
| `src/lib/providers/tts.ts` | Voice catalog, language detection, provider routing, blocking synthesis |
| `src/lib/hazelnutContext.ts` | Compact token budget + local recall selection |
| `src/lib/conversationAwareness.ts` | Grounding, language, no-invented-history prompt rules |
| `src/lib/roleplayInput.ts` | Narrator/director parsing + tail note |
| `src/lib/storyContext.ts` | Per-request story/persona/scene/boundaries/tone block |
| `src/lib/relationship.ts` | Relationship level counter formula |
| `src/routes/characters.ts` | Character fields, `roleplayNotes` gating, public/remix flow |
| `src/routes/auth.ts` | Persona fields + `preferredLanguage`/`defaultModel` storage |
| `prisma/schema.prisma` | User/Character/Conversation/Message/PinnedMemory schema |
| `TOKEN_REDUCTION.md` | Real BPE prompt counts, fixed-prompt dominance, historical latency evidence |
| `scripts/prompt-size.cjs` | `npm run report:prompt` source |

---

*Report generated from code + 2026 official competitor documentation. Competitor pricing/features change frequently; official links me latest details verify karein.*
