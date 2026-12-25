import type { GenParams } from "./index";
import { clampReplyToWordCeiling, endsAfterInterruptedDialogue, replySentenceEnds } from "./replyPolicy";
import { dropRepeatedSentences } from "./replyRepeat";

type Message = { role: "system" | "user" | "assistant"; content: string };
type Stream = (messages: Message[], onToken: (text: string) => void, signal?: AbortSignal, params?: GenParams) => Promise<string>;

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Kept as a pure text helper for callers/tests that need to append a
 * continuation without duplicating the opening. The old automatic "depth
 * top-up" that used this to pad short replies to a word floor has been
 * removed: short, natural replies stream and finish as they are.
 */
export function depthContinuationSuffix(previous: string, next: string): string {
  return withoutRepeats(previous, rawDepthContinuationSuffix(previous, next));
}

function withoutRepeats(previous: string, suffix: string): string {
  if (!suffix.trim()) return "";
  const novel = dropRepeatedSentences(suffix, [previous], { trim: false, allowEmpty: true });
  if (!novel.trim()) return "";
  return /^\s/.test(novel) || /\s$/.test(previous) || /^[,.;:!?]/.test(novel) ? novel : ` ${novel}`;
}

function rawDepthContinuationSuffix(previous: string, next: string): string {
  next = next.trimStart();
  if (!next) return "";
  if (next.startsWith(previous)) return next.slice(previous.length);

  // Strip a repeated tail if the model echoed a little context before
  // continuing. Requiring a meaningful overlap avoids guessing joins.
  for (let n = Math.min(previous.length, next.length); n >= 8; n--) {
    const overlap = next.slice(0, n);
    const wholeEnding = /[.!?。！？।॥]["'”’)*_\]]*$/.test(overlap) && countWords(overlap) >= 3;
    if ((n >= 24 || wholeEnding) && previous.endsWith(overlap)
      && (n === previous.length || /\s/.test(previous[previous.length - n - 1]))) return next.slice(n);
  }

  const fresh = next.trimStart();
  if (!fresh) return "";
  return `${/\s$/.test(previous) || /^[,.;:!?]/.test(fresh) ? "" : " "}${fresh}`;
}

/** Only close paired reply formatting, never rewrite its content. */
function formatClosers(text: string): string {
  const stack: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { i++; continue; }
    if (ch === "*" || ch === '"') {
      if (stack[stack.length - 1] === ch) stack.pop(); else stack.push(ch);
    } else if (ch === "“") stack.push("”");
    else if (ch === "”" && stack[stack.length - 1] === ch) stack.pop();
  }
  return stack.reverse().join("");
}

const SENTENCE_FINISH_GRACE_WORDS = 35;

function endsWithCompleteSentence(text: string): boolean {
  if (!text) return false;
  const ends = replySentenceEnds(text, true);
  return ends.length > 0 && ends[ends.length - 1] === text.length;
}

/**
 * Append-only streaming emitter with a sentence-aware word ceiling.
 *
 * Every character passed to onToken is also part of `text`; nothing already
 * visible is ever retracted or rewritten. Words stream immediately until the
 * reply has emitted a complete sentence past the hold threshold (`maxWords / 2`),
 * after which subsequent sentences are buffered and emitted whole only if they
 * finish inside `maxWords`. If a single long sentence started before the
 * threshold and crosses `maxWords`, it is allowed to finish at its natural
 * sentence boundary (bounded by a grace cap) instead of being chopped
 * mid-sentence and given a fake full stop.
 */
class ReplyEmitter {
  private emitted = "";
  private pendingWs = "";
  private holdBuf = "";
  private buffering = false;
  private started = false;
  private inWord = false;
  private wordCount = 0;
  private readonly holdStart: number;
  truncated = false;
  seenRaw = "";

  constructor(
    private readonly maxWords: number,
    private readonly onToken: (text: string) => void
  ) {
    this.holdStart = maxWords > 0 ? Math.max(0, Math.floor(maxWords * 0.5)) : 0;
  }

  get text(): string {
    return this.emitted;
  }

  push(chunk: string) {
    if (!chunk) return;
    this.seenRaw += chunk;
    if (this.truncated) return;

    if (this.maxWords <= 0) {
      this.emitted += chunk;
      this.onToken(chunk);
      return;
    }

    let out = "";
    const append = (text: string) => {
      if (!text) return;
      this.emitted += text;
      out += text;
    };

    const flushOut = () => {
      if (out) {
        const send = out;
        out = "";
        this.onToken(send);
      }
    };

    const drainHold = () => {
      while (this.holdBuf.length > 0 && !this.truncated) {
        const ends = replySentenceEnds(this.holdBuf, false);
        const safeEnd = ends.find(end => !endsAfterInterruptedDialogue(this.emitted + this.holdBuf.slice(0, end)));
        if (safeEnd !== undefined) {
          const piece = this.holdBuf.slice(0, safeEnd);
          const words = countWords(piece);
          if (this.wordCount + words <= this.maxWords) {
            append(piece);
            this.wordCount += words;
            this.holdBuf = this.holdBuf.slice(safeEnd);
            continue;
          }
          this.truncated = true;
          this.holdBuf = "";
          break;
        }
        if (this.wordCount + countWords(this.holdBuf) > this.maxWords) {
          this.truncated = true;
          this.holdBuf = "";
          break;
        }
        break;
      }
    };

    for (let i = 0; i < chunk.length; i++) {
      if (this.truncated) break;
      const ch = chunk[i];

      if (this.buffering) {
        this.holdBuf += ch;
        drainHold();
        continue;
      }

      if (/\s/.test(ch)) {
        if (!this.started) continue;
        this.pendingWs += ch;
        this.inWord = false;
        continue;
      }
      if (!this.started) {
        this.started = true;
        this.wordCount = 1;
        this.inWord = true;
        append(ch);
        continue;
      }
      if (!this.inWord) {
        // Check whether the already-emitted text ended on a real sentence
        // boundary right before this whitespace separator.
        const atSentenceBoundary = this.pendingWs.length > 0 && endsWithCompleteSentence(this.emitted);
        if (atSentenceBoundary && this.wordCount >= this.maxWords) {
          this.truncated = true;
          this.pendingWs = "";
          break;
        }
        if (atSentenceBoundary && this.wordCount >= this.holdStart) {
          this.buffering = true;
          this.holdBuf = this.pendingWs + ch;
          this.pendingWs = "";
          drainHold();
          continue;
        }
        if (this.wordCount >= this.maxWords + SENTENCE_FINISH_GRACE_WORDS) {
          this.truncated = true;
          this.pendingWs = "";
          break;
        }
        if (this.pendingWs) {
          append(this.pendingWs);
          this.pendingWs = "";
        }
        this.wordCount++;
        this.inWord = true;
        append(ch);
        continue;
      }
      append(ch);
    }
    flushOut();
  }

  /** Trailing whitespace held from the main pass is not part of visible text. */
  dropPendingWhitespace() {
    this.pendingWs = "";
  }

  /**
   * Flush any buffered in-progress sentence when a provider hits a token limit
   * (or right after pushing an already-clamped continuation) so cutoff
   * recovery sees the exact text generated so far and never concatenates a
   * continuation onto a stale buffered fragment.
   */
  flushHeldForContinuation() {
    this.pendingWs = "";
    if (!this.buffering || this.truncated || !this.holdBuf) return;
    const rem = this.holdBuf;
    this.holdBuf = "";
    const remWords = countWords(rem);
    if (this.maxWords <= 0 || this.wordCount + remWords <= this.maxWords) {
      this.emitted += rem;
      this.wordCount += remWords;
      this.onToken(rem);
      this.buffering = false;
      this.inWord = rem.length > 0 && !/\s$/.test(rem);
    } else {
      let bestEnd = 0;
      for (const end of replySentenceEnds(rem, true)) {
        const candidate = rem.slice(0, end);
        if (
          this.wordCount + countWords(candidate) <= this.maxWords &&
          !endsAfterInterruptedDialogue(this.emitted + candidate)
        ) {
          bestEnd = end;
        }
      }
      if (bestEnd > 0) {
        const accepted = rem.slice(0, bestEnd).replace(/\s+$/, "");
        if (accepted) {
          this.emitted += accepted;
          this.wordCount += countWords(accepted);
          this.onToken(accepted);
        }
      }
      this.truncated = true;
    }
  }

  finish(): string {
    this.pendingWs = "";
    if (this.buffering && !this.truncated && this.holdBuf) {
      const rem = this.holdBuf.replace(/\s+$/, "");
      this.holdBuf = "";
      if (rem) {
        const remWords = countWords(rem);
        if (this.wordCount + remWords <= this.maxWords) {
          this.emitted += rem;
          this.wordCount += remWords;
          this.onToken(rem);
        } else {
          let bestEnd = 0;
          for (const end of replySentenceEnds(rem, true)) {
            const candidate = rem.slice(0, end);
            if (
              this.wordCount + countWords(candidate) <= this.maxWords &&
              !endsAfterInterruptedDialogue(this.emitted + candidate)
            ) {
              bestEnd = end;
            }
          }
          if (bestEnd > 0) {
            const accepted = rem.slice(0, bestEnd).replace(/\s+$/, "");
            if (accepted) {
              this.emitted += accepted;
              this.wordCount += countWords(accepted);
              this.onToken(accepted);
            }
          }
          this.truncated = true;
        }
      }
    }
    if (this.maxWords > 0 && this.truncated && this.emitted) {
      const closers = formatClosers(this.emitted);
      if (closers) {
        this.emitted += closers;
        this.onToken(closers);
      }
    }
    return this.emitted;
  }
}

/**
 * Streams a reply and returns the reconciled final text.
 *
 * Visible text is published as soon as provider chunks arrive — never held
 * back for a complete sentence or a word minimum, and never padded with a
 * second provider call. The returned `text` is exactly the concatenation of
 * everything passed to `onToken`. The only second call is bounded recovery
 * when the provider itself reports a token cutoff (`finishReason ===
 * "length"`) below the hard ceiling; `minWords` is soft guidance for the
 * prompt/clamp, not a gate.
 */
export async function streamCompleteReply(stream: Stream, messages: Message[], onToken: (text: string) => void, signal?: AbortSignal, params?: GenParams) {
  let reason = "unknown";
  const capture = (value: string) => { reason = value; };
  const maxWords = params?.maxWords ?? 0;
  const minWords = params?.minWords ?? 0;

  const emitter = new ReplyEmitter(maxWords, onToken);

  const completed = await stream(messages, emitter.push.bind(emitter), signal, { ...params, onFinish: capture });
  const rawText = maxWords > 0 ? completed.trimStart() : completed;

  // Defensive reconciliation for providers that return text without (or with
  // only part of) their chunk callbacks: append whatever the client has not
  // seen yet, never duplicating or retracting what already streamed.
  if (completed) {
    if (!emitter.text) {
      emitter.push(completed);
    } else if (completed.startsWith(emitter.seenRaw)) {
      emitter.push(completed.slice(emitter.seenRaw.length));
    } else if (completed.startsWith(emitter.text) && completed.length > emitter.text.length) {
      emitter.push(completed.slice(emitter.text.length));
    }
  }

  // If a mid-sentence buffer is waiting for punctuation when the provider hit
  // its token limit, flush it cleanly before computing continuation state so
  // recovery continues from the real tail instead of leaving a stale fragment
  // inside holdBuf.
  if (reason === "length" && !emitter.truncated) {
    emitter.flushHeldForContinuation();
  }

  let text = emitter.text;
  let continuations = 0;

  // If the model ignored the prompt and already ran past the tier ceiling,
  // the saved/final reply is capped locally. Do not ask for an additional
  // continuation merely because the provider itself stopped on max_tokens.
  if (reason === "length" && maxWords > 0 && (emitter.truncated || countWords(rawText) > maxWords)) reason = "stop";

  // Held separator whitespace from the primary pass was never visible; drop
  // it so a continuation's own leading space is not doubled.
  emitter.dropPendingWhitespace();

  // Bounded same-provider cutoff recovery only. Never a minimum-length top-up.
  while (reason === "length" && text.trim() && !signal?.aborted && continuations < 2 && (!maxWords || countWords(text) < maxWords)) {
    continuations++;
    const anchor = text.slice(-160);
    const recovery: Message[] = [
      ...messages,
      { role: "assistant", content: text },
      { role: "system", content: `The previous output hit a token limit. Finish that same reply, without starting another scene or taking the user's turn. Begin by copying the exact tail below (including its spacing), then continue directly from its final character. Finish the pending thought and stop promptly. Do not explain the interruption.\n<reply_tail>${anchor}</reply_tail>` },
    ];
    reason = "unknown";
    try {
      // Buffer recovery so an echoed prefix never appears twice on screen.
      let recoveryChunks = "";
      const returned = await stream(recovery, (chunk) => { recoveryChunks += chunk; }, signal, {
        ...params, maxTokens: params?.continuationMaxTokens !== undefined
          ? Math.min(1024, Math.max(64, params.continuationMaxTokens))
          : Math.min(1024, Math.max(512, params?.maxTokens ?? 512)), onFinish: capture,
      });
      if (signal?.aborted) break;
      const next = returned || recoveryChunks;
      const suffix = withoutRepeats(text, continuationSuffix(text, next, anchor));
      if (!suffix) {
        if (reason === "stop" || reason === "length") reason = "length";
        break;
      }
      const combined = maxWords > 0 ? clampReplyToWordCeiling(text + suffix, maxWords, minWords) : text + suffix;
      const accepted = combined.startsWith(text) ? combined.slice(text.length) : "";
      if (!accepted) {
        if (reason === "stop" || reason === "length") reason = maxWords > 0 && countWords(text) >= maxWords ? "stop" : "length";
        break;
      }
      emitter.dropPendingWhitespace();
      emitter.push(accepted);
      emitter.flushHeldForContinuation();
      const after = emitter.text;
      if (!after.startsWith(text) || after.length === text.length) {
        if (reason === "stop" || reason === "length") reason = maxWords > 0 && countWords(text) >= maxWords ? "stop" : "length";
        break;
      }
      text = after;
      if (reason === "length" && maxWords > 0 && (countWords(text) >= maxWords || emitter.truncated)) reason = "stop";
    } catch {
      // Keep already-visible content; do not replace it with another provider.
      reason = "length";
      break;
    }
  }

  text = emitter.finish();
  const finishReason = signal?.aborted ? "cancelled" : reason;
  params?.onFinish?.(finishReason);
  return { text, finishReason, continuations };
}

export function continuationSuffix(previous: string, next: string, anchor = previous.slice(-160)): string {
  if (next.startsWith(previous)) return next.slice(previous.length);
  const start = next.indexOf(anchor);
  if (start >= 0 && next.slice(0, start).trim() === "") return next.slice(start + anchor.length);
  // Some models strip leading whitespace from the requested tail.
  const trimmed = anchor.trimStart();
  if (trimmed && next.trimStart().startsWith(trimmed)) return next.trimStart().slice(trimmed.length);
  // Accept a shorter exact overlap, but never guess how to join an unfinished
  // word. An unanchored continuation stays flagged as incomplete for the UI.
  for (let n = Math.min(previous.length, next.length); n >= 24; n--) {
    if (previous.endsWith(next.slice(0, n))) return next.slice(n);
  }
  return "";
}
