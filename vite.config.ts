import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react-swc';
import { cpSync } from 'node:fs';
import { join } from 'node:path';

// Only a missing sibling checkout ("Cannot find package 'agent-handles' ...").
// A file missing inside a present checkout reports "Cannot find module
// '<path>' ..." and must still fail the dev server loudly.
function isMissingAgentHandles(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && error.code === 'ERR_MODULE_NOT_FOUND'
    && error.message.startsWith("Cannot find package 'agent-handles'");
}

// agent-handles (stable UI identities, registry check, dev-only drive API) is a
// file: link to a sibling checkout. A fresh clone without that checkout still
// builds and runs; it just skips the plugin.
async function optionalAgentHandles(): Promise<Plugin[]> {
  try {
    const { default: agentHandles } = await import('agent-handles/vite');
    return [agentHandles()];
  } catch (error) {
    if (!isMissingAgentHandles(error)) throw error;
    console.info('[lantern7] Optional agent-handles plugin unavailable; continuing without it.');
    return [];
  }
}

// Build-freshness tag: baked into the bundle as __BUILD_TAG__ AND emitted as
// /build-tag.json. Installed/PWA clients compare the two on focus and offer a
// reload toast when a newer deploy exists (see src/buildFreshness.ts).
const BUILD_TAG = Date.now().toString(36);
const PORTAL = process.env.VITE_PORTAL === 'crazygames' || process.env.VITE_PORTAL === 'poki'
  ? process.env.VITE_PORTAL
  : 'none';

const PORTAL_NO_ADMIN = '\0nvd-portal-no-admin';

const BASE_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'none'",
  "script-src 'self' https://apis.google.com https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob:",
  "media-src 'self'",
  "connect-src 'self' https://*.googleapis.com https://accounts.google.com https://*.firebaseio.com wss://*.firebaseio.com https://*.firebaseapp.com https://*.cloudfunctions.net",
  "frame-src https://www.google.com/recaptcha/ https://apis.google.com https://accounts.google.com https://*.firebaseapp.com",
  "manifest-src 'self'",
  "worker-src 'self'",
];

const PORTAL_CSP = {
  crazygames: BASE_CSP.map((directive) => {
    if (directive.startsWith('script-src')) return `${directive} https://sdk.crazygames.com`;
    if (directive.startsWith('connect-src')) return `${directive} https://sdk.crazygames.com https://*.crazygames.com`;
    return directive;
  }).join('; '),
  poki: BASE_CSP.map((directive) => {
    if (directive.startsWith('script-src')) return `${directive} https://game-cdn.poki.com https://poki-gdn.com https://*.poki-gdn.com`;
    if (directive.startsWith('connect-src')) return `${directive} https://game-cdn.poki.com https://poki-gdn.com https://*.poki-gdn.com https://*.poki.com`;
    return directive;
  }).join('; '),
} as const;

// Split stable vendor code into its own long-cached chunks so a game-code change
// doesn't bust the React/Firestore cache, and the player's first load can fetch in
// parallel. firebase/auth is deliberately NOT merged into the eager firebase chunk:
// it is reached only via the lazy admin chunk (src/game/adminAuth.ts) and the
// dynamic import in src/game/anonAuth.ts (player sign-in right before the first
// server write), so players never download it on first paint.
export default defineConfig(async () => ({
  base: './',
  // honor an externally assigned port (preview/CI harnesses set PORT)
  server: { port: Number(process.env.PORT) || 5173 },
  plugins: [
    react(),
    ...(await optionalAgentHandles()),
    {
      name: 'nvd-build-tag',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'build-tag.json', source: JSON.stringify({ tag: BUILD_TAG }) });
      },
    },
    {
      // App.tsx never routes a portal build to the admin console. Resolve its lazy
      // import to an empty module so the dashboard and its admin-only Firestore
      // readers stay out of the player upload.
      name: 'nvd-portal-no-admin',
      apply: 'build',
      enforce: 'pre' as const,
      resolveId(source, importer) {
        if (PORTAL !== 'none' && source === './AdminDashboard' && importer?.endsWith('/src/App.tsx')) return PORTAL_NO_ADMIN;
        return null;
      },
      load(id) {
        return id === PORTAL_NO_ADMIN ? 'export default function AdminDashboard() { return null; }' : null;
      },
    },
    {
      name: 'nvd-portal-csp',
      apply: 'build',
      generateBundle(_options, bundle) {
        // Keep validation, omit its developer-only index from the portal archive.
        if (PORTAL !== 'none') delete bundle['testid-registry.json'];
      },
      writeBundle({ dir }) {
        if (PORTAL === 'none' || !dir) return;
        // Keep local admin reports and simulation exports out of player uploads.
        // Portal builds register no service worker, so sw.js is left out too.
        for (const entry of ['art', 'audio', 'fonts', 'favicon.svg', 'icon-192.png', 'icon-512.png', 'site.webmanifest']) {
          cpSync(join('public', entry), join(dir, entry), { recursive: true });
        }
      },
      transformIndexHtml() {
        if (PORTAL === 'none') return [];
        return [{
          tag: 'meta',
          injectTo: 'head-prepend' as const,
          attrs: {
            'http-equiv': 'Content-Security-Policy',
            content: PORTAL_CSP[PORTAL],
          },
        }];
      },
    },
  ],
  define: {
    __BUILD_TAG__: JSON.stringify(BUILD_TAG),
    // Firebase reads the Vite environment object. Keep even unused helper
    // URLs out of portal uploads, where external resources need review.
    ...(PORTAL === 'none' ? {} : { 'import.meta.env.VITE_AI_HELP_URL': '""' }),
  },
  build: {
    copyPublicDir: PORTAL === 'none',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('/@firebase/auth') || id.includes('/firebase/auth')) return undefined;
          // firestore is reached only via the dynamic import in firestoreLazy.ts;
          // merging it into the eager 'firebase' chunk would defeat that laziness
          if (id.includes('/@firebase/firestore') || id.includes('/firebase/firestore')) return undefined;
          if (id.includes('/@firebase/') || id.includes('/firebase/')) return 'firebase';
          if (id.includes('/react-dom/') || id.includes('/react/') || id.includes('/scheduler/')) return 'react';
          return undefined;
        },
      },
    },
  },
}));
