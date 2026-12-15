// The portal builds' age question, asked when an action first needs the answer rather
// than at boot. A send that needs it calls askAgeToPost(); the AgeQuestionHost in
// AgeGate.tsx shows the question while one is open and closes it on an answer or on
// "not now". The hosted build answers at entry, so there askAgeToPost never asks.
import { asksAgeLater, canSubmitScore } from './consent';

/** What a send that needs an age answer may do: post it, keep it on this device
 *  (under 13), or wait because the question is still unanswered ("not now"). */
export type PostAccess = 'post' | 'local' | 'later';

let open: Promise<void> | null = null;
let close: (() => void) | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of [...listeners]) fn();
}

/** The access a send has right now, without asking. */
export function postAccess(): PostAccess {
  if (canSubmitScore()) return 'post';
  return asksAgeLater() ? 'later' : 'local';
}

export function ageQuestionOpen(): boolean {
  return open !== null;
}

/** Subscribe to the question opening or closing (useSyncExternalStore shape). */
export function onAgeQuestion(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Closes the open question; the host calls it on an answer or on "not now". */
export function closeAgeQuestion(): void {
  const done = close;
  open = null;
  close = null;
  notify();
  done?.();
}

/** Resolves with the send's access, asking the question first when it is unanswered.
 *  Two sends that ask at once share one question. */
export async function askAgeToPost(): Promise<PostAccess> {
  if (postAccess() !== 'later') return postAccess();
  if (!open) {
    open = new Promise((resolve) => { close = resolve; });
    notify();
  }
  await open;
  return postAccess();
}
