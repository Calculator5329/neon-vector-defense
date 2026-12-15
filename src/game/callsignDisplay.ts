// How a stored board or replay callsign is shown. All builds share the boards, and rows
// from before generated names (and runs docs from older clients) may hold typed names.
// Portal builds show a generated name in place of one outside the vocabulary, derived
// from the run ID so a board row and its replay show the same stand-in; the hosted site
// shows stored names as they are. Stored rows are never rewritten.
import { callsignForSeed, isGeneratedCallsign } from './callsign';
import { IS_PORTAL_BUILD } from './portal';

/** The name to show for a stored one. `seed` is the run ID, or the player ID for a row
 *  that carries no run ID. */
export function shownCallsign(stored: unknown, seed: unknown, portalBuild: boolean = IS_PORTAL_BUILD): string {
  const name = typeof stored === 'string' && stored ? stored : '???';
  if (!portalBuild || isGeneratedCallsign(name)) return name;
  return callsignForSeed(typeof seed === 'string' && seed ? seed : name);
}
