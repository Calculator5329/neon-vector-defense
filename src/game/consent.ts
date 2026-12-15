// Shared consent + age-gate foundation. Single source of truth for the privacy
// contract every write/score path must honor. Framework-light (no React/router):
// the answer stored in localStorage, plus a tiny pub/sub so the UI and storage
// layers can react without prop-drilling.
//
// Every tab follows the stored answer: each gate re-reads it (so a tab whose storage
// event has not arrived yet still decides on the latest answer), a setter changes only
// its own field of what is stored now, and listeners hear changes made in other tabs.
// When storage cannot be read, the in-memory state governs this session.
//
// Contract (do not drift):
//   localStorage 'nvd-consent-v1' = { ageBand, birthYear?, sell, gpc, ts }
//   consentTier() === 'full'  iff  ageBand==='adult' && sell!=='optout' && !gpc
//   canWriteAnalytics()       requires full consent and a non-portal build
//   canSubmitScore()          === ageBand==='adult'        (under-13 may PLAY, never post)
//   the replay submitted with a score is gated on canSubmitScore (score-tier), NOT
//   canWriteAnalytics, so a privacy-conscious adult (opted out of sale / GPC on) can still
//   post a verifiable score. The live replay mirror (replayStreams, streamed at wave
//   boundaries) is NOT read by verification, so it is analytics-tier (canWriteAnalytics):
//   an opted-out or GPC adult is signed in only when they post a score.
//   under-13 => permanent restricted COPPA-safe path; 'unknown' => restricted until answered.
//   The hosted build asks at entry; portal builds ask at the first post (asksAgeLater).

import { ANALYTICS_ENABLED, IS_PORTAL_BUILD } from './portal';

const KEY = 'nvd-consent-v1';

/** Minimum age to post to a public leaderboard / persist a callsign (US COPPA line is <13). */
export const ADULT_MIN_AGE = 13;

export type AgeBand = 'unknown' | 'under13' | 'adult';
export type SellChoice = 'unset' | 'optout' | 'ok';
export type ConsentTier = 'full' | 'restricted';

export interface ConsentState {
  ageBand: AgeBand;
  /** retained only to recompute the band; never sent off-device */
  birthYear?: number;
  /** 1-12, retained only to compute the age band more accurately */
  birthMonth?: number;
  sell: SellChoice;
  /** Global Privacy Control signal observed from the browser */
  gpc: boolean;
  /** last time the user changed a consent value (or first init) */
  ts: number;
}

function defaults(): ConsentState {
  return { ageBand: 'unknown', sell: 'unset', gpc: false, ts: 0 };
}

/** True when the browser is asserting Global Privacy Control. */
function detectGpc(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (navigator as unknown as { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
}

function sanitize(raw: unknown): ConsentState {
  if (!raw || typeof raw !== 'object') return defaults();
  const o = raw as Partial<ConsentState>;
  const ageBand: AgeBand =
    o.ageBand === 'under13' || o.ageBand === 'adult' ? o.ageBand : 'unknown';
  const sell: SellChoice =
    o.sell === 'optout' || o.sell === 'ok' ? o.sell : 'unset';
  const birthYear =
    typeof o.birthYear === 'number' && Number.isFinite(o.birthYear) ? o.birthYear : undefined;
  const birthMonth =
    typeof o.birthMonth === 'number' && Number.isFinite(o.birthMonth) && o.birthMonth >= 1 && o.birthMonth <= 12
      ? Math.floor(o.birthMonth)
      : undefined;
  return {
    ageBand,
    birthYear,
    birthMonth,
    sell,
    gpc: o.gpc === true,
    ts: typeof o.ts === 'number' && Number.isFinite(o.ts) ? o.ts : 0,
  };
}

function parse(raw: string | null): ConsentState {
  try {
    return raw ? sanitize(JSON.parse(raw)) : defaults();
  } catch {
    return defaults();
  }
}

/** The raw stored value, or undefined when storage cannot be read. */
function readStored(): string | null | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : undefined;
  } catch {
    return undefined;
  }
}

/** What `cache` was last read from or written as; a different stored value means another
 *  tab wrote (or erased) the answer. */
let storedRaw = readStored();
let cache = parse(storedRaw ?? null);
// GPC is sticky-once-true: a header observed this load OR persisted earlier stays on.
cache.gpc = cache.gpc || detectGpc();

/** Adopt the stored answer if another tab changed it. Returns true when it did. */
function sync(): boolean {
  const raw = readStored();
  if (raw === undefined || raw === storedRaw) return false;
  storedRaw = raw;
  const next = parse(raw);
  next.gpc = next.gpc || cache.gpc || detectGpc();
  const changed = JSON.stringify(next) !== JSON.stringify(cache);
  cache = next;
  return changed;
}

function save(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = JSON.stringify(cache);
    localStorage.setItem(KEY, raw);
    storedRaw = raw;
  } catch { /* storage full or blocked — non-fatal, in-memory state still governs this session */ }
}

// ---- pub/sub (router-free reactivity for the UI) ----
type Listener = (state: ConsentState) => void;
const listeners = new Set<Listener>();

/** Subscribe to consent changes. Returns an unsubscribe fn. */
export function onConsentChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

function emit(): void {
  const snapshot = consentState();
  for (const fn of [...listeners]) {
    try { fn(snapshot); } catch { /* a bad listener must not break consent writes */ }
  }
}

/** Re-read the stored answer before a decision. A change another tab made is told to
 *  listeners after the current call, so a gate read during a render never re-enters it. */
function current(): ConsentState {
  if (sync()) queueMicrotask(emit);
  return cache;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (event) => {
    const key = (event as StorageEvent).key;
    if ((key === KEY || key === null) && sync()) emit();
  });
}

// ---- getters ----

/** Immutable snapshot of the current consent state (GPC re-checked lazily). */
export function consentState(): ConsentState {
  gpcActive();
  return { ...cache };
}

export function ageBand(): AgeBand {
  return current().ageBand;
}

export function sellChoice(): SellChoice {
  return current().sell;
}

export function gpcActive(): boolean {
  // The navigator flag can resolve after first paint; fold a late true back in.
  if (!current().gpc && detectGpc()) { cache.gpc = true; save(); }
  return cache.gpc;
}

/** 'full' unlocks heavy analytics; anything else is the restricted/COPPA-safe path. */
export function consentTier(): ConsentTier {
  const gpc = gpcActive();
  return cache.ageBand === 'adult' && cache.sell !== 'optout' && !gpc
    ? 'full'
    : 'restricted';
}

/** Gate for heavy analytics writes: runCheckpoints, runAnalytics, telemetry AND the live replay mirror. */
export function canWriteAnalytics(): boolean {
  return ANALYTICS_ENABLED && consentTier() === 'full';
}

/** Gate for posting to any public leaderboard, persisting a callsign, AND the run replay
 *  (the replay backs score verification, so it is a score-tier — not analytics-tier — write). */
export function canSubmitScore(): boolean {
  return current().ageBand === 'adult';
}

/** True until the age question has been answered. The hosted build asks it at entry and
 *  blocks first paint; portal builds ask it later (asksAgeLater). */
export function needsAgeGate(): boolean {
  return current().ageBand === 'unknown';
}

/** Portal builds start unanswered and ask the age question at the first action that would
 *  sign in or post (a score, a freeplay bank, a Gauntlet Protocol leg).
 *  Until then the player is on the restricted path, like an under-13 player. */
export function asksAgeLater(): boolean {
  return IS_PORTAL_BUILD && current().ageBand === 'unknown';
}

// ---- setters ----

/**
 * Record the neutral age-gate answer from a birth year. Computes the band on-device.
 * Under-13 is a permanent restricted path: callers present this once at entry, and an
 * under-13 answer already stored (by this tab or another) is never lifted.
 * Invalid/empty years leave the band 'unknown' (gate stays up).
 */
export function setAgeFromBirthYear(birthYear: number): AgeBand {
  return setAgeFromBirthDate(birthYear, 12);
}

export function setAgeFromBirthDate(birthYear: number, birthMonth: number): AgeBand {
  const year = Math.floor(birthYear);
  const month = Math.floor(birthMonth);
  const now = new Date();
  const nowYear = now.getFullYear();
  const nowMonth = now.getMonth() + 1;
  current();
  if (cache.ageBand === 'under13') return cache.ageBand;
  // reject implausible years; gate remains unanswered
  if (!Number.isFinite(year) || !Number.isFinite(month) || year < 1900 || year > nowYear || month < 1 || month > 12) {
    return cache.ageBand;
  }
  let age = nowYear - year;
  if (month >= nowMonth) age -= 1;
  cache.birthYear = year;
  cache.birthMonth = month;
  cache.ageBand = age >= ADULT_MIN_AGE ? 'adult' : 'under13';
  cache.ts = Date.now();
  save();
  emit();
  return cache.ageBand;
}

/** Set the "sell/share my data" preference. 'optout' forces restricted tier. */
export function setSell(choice: SellChoice): void {
  if (choice !== 'unset' && choice !== 'optout' && choice !== 'ok') return;
  current();
  cache.sell = choice;
  cache.ts = Date.now();
  save();
  emit();
}

/** Convenience for a one-click "Do Not Sell/Share" control (CCPA). */
export function optOutOfSale(): void {
  setSell('optout');
}

/** Clear all consent state (e.g. a privacy "reset choices" affordance). Returns gate to 'unknown'. */
export function resetConsent(): void {
  cache = defaults();
  cache.gpc = detectGpc();
  save();
  emit();
}
