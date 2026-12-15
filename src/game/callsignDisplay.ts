// How names from a public board row or replay doc are shown. Those docs are written by
// clients, so their text is never shown as written. A callsign outside the generated
// vocabulary (rows from before generated names, run docs from older clients) shows as a
// generated stand-in derived from the run ID, so a board row and its replay show the same
// one. Map and difficulty names are looked up by id in the game's own lists. Stored rows
// are never rewritten.
import { callsignForSeed, isGeneratedCallsign } from './callsign';
import { ALL_MAPS, DIFFICULTIES } from './maps';

/** The name to show for a stored one. `seed` is the run ID, or the player ID for a row
 *  that carries no run ID. */
export function shownCallsign(stored: unknown, seed: unknown): string {
  if (isGeneratedCallsign(stored)) return stored;
  if (typeof seed === 'string' && seed) return callsignForSeed(seed);
  return typeof stored === 'string' && stored ? callsignForSeed(stored) : '???';
}

/** The game's name for a map id; a neutral label for an id it does not know. */
export function shownMapName(id: unknown): string {
  return ALL_MAPS.find((m) => m.id === id)?.name ?? 'Unknown sector';
}

/** The game's name for a difficulty id; a neutral label for an id it does not know. */
export function shownDifficultyName(id: unknown): string {
  return DIFFICULTIES.find((d) => d.id === id)?.name ?? 'Unknown protocol';
}

/** A map or difficulty name kept in a doc that carries no id (the pinned spotlight):
 *  shown only when it is one of the game's own names. */
export function shownKnownName(stored: unknown, kind: 'map' | 'difficulty'): string {
  const names: readonly { name: string }[] = kind === 'map' ? ALL_MAPS : DIFFICULTIES;
  return names.find((entry) => entry.name === stored)?.name ?? (kind === 'map' ? 'Unknown sector' : 'Unknown protocol');
}
