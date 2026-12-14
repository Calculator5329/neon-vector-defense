// Runtime URLs share the built module's directory, even on a nested SPA route.
// Vite rewrites HTML/CSS assets itself, but not strings passed to img/Audio/fetch.
const base = import.meta.env?.BASE_URL ?? '/';
const parentDirectory = '../';
const appBase = base === './' ? new URL(parentDirectory, import.meta.url).pathname : base;
const portalBuild = import.meta.env?.VITE_PORTAL === 'crazygames' || import.meta.env?.VITE_PORTAL === 'poki';

/**
 * Resolves an app path (`'sw.js'`, `'/art/x.webp'`) or an in-app link (`'?view=privacy'`,
 * `'/?run=r_x'`) against the app's directory. In portal builds a link keeps the
 * document the portal loaded (`index.html`) and its query (Poki reads `game_id`,
 * `site_id` and more from it), setting only the keys passed; a key passed empty
 * (`'?view='`) is removed. The hosted build and asset paths resolve as before.
 */
export function appUrl(path = ''): string {
  const relative = path.replace(/^\/+/, '');
  if (portalBuild && relative.startsWith('?') && typeof location !== 'undefined') return portalLink(relative);
  return `${appBase}${relative}`;
}

function portalLink(query: string): string {
  const here = location.pathname.startsWith(appBase) ? location.pathname.slice(appBase.length) : '';
  const document = /^[^/]+\.html$/.test(here) ? here : '';
  const params = new URLSearchParams(location.search);
  for (const [key, value] of new URLSearchParams(query)) {
    if (value) params.set(key, value);
    else params.delete(key);
  }
  const search = params.toString();
  return `${appBase}${document}${search ? `?${search}` : ''}`;
}
