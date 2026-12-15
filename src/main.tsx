import { appUrl } from './appUrl';
import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { applyAccessibility } from './game/settings';
import { applyAccent } from './game/palette';
import { loadRemoteBalance } from './game/balanceConfig';
import { loadRemoteDailyOverride } from './game/dailyChallenge';
import { loadRemoteWeeklyGauntlet, loadRemoteWeeklyOverride } from './game/weeklyChallenge';
import { pruneStaleLocalData } from './game/localDataCleanup';
import { needsAgeGate, onConsentChange } from './game/consent';
import { IS_PORTAL_BUILD, portal } from './game/portal';
import { DEMO_MODE, PERF_MAP } from './appShared';

// Portal builds: the SDK loads and loading starts at boot, before the first render. Nothing
// waits on it: the script loads async, and a hung or blocked SDK only leaves portal
// services (events, ads) off. Loading finishes when the menu first shows (App.tsx).
if (IS_PORTAL_BUILD) {
  portal.loadingStart();
  void portal.init();
}

// apply persisted accessibility prefs + cosmetic accent palette before first paint
applyAccessibility();
applyAccent();
pruneStaleLocalData();

/** Hosted builds: runs `fn` once the age gate is answered (at once if it already is).
 *  Nothing reaches Firebase, writes its IndexedDB heartbeat, or installs the service
 *  worker before then; perf and demo runs skip the gate, so they start at once. */
function afterAgeGate(fn: () => void): void {
  if (!needsAgeGate() || PERF_MAP !== null || DEMO_MODE) {
    fn();
    return;
  }
  const stop = onConsentChange(() => {
    if (needsAgeGate()) return;
    stop();
    fn();
  });
}

// Remote balance and challenge overrides (fire-and-forget; built-in fallbacks until they
// resolve). Portal builds read them at boot, before any age answer: they are public reads,
// and a score verifies only against the live balance snapshot.
const loadRemoteConfig = () => {
  void loadRemoteBalance();
  void loadRemoteDailyOverride();
  void loadRemoteWeeklyOverride();
  void loadRemoteWeeklyGauntlet();
};
if (IS_PORTAL_BUILD) loadRemoteConfig();
else afterAgeGate(loadRemoteConfig);

// Top-level error boundary: in a sandboxed portal iframe a normally-safe API can throw
// synchronously, and React 19 unmounts the whole tree on any render throw → blank screen,
// the worst outcome on a discovery-driven portal. Contain it to a recoverable fallback.
class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Unhandled render error', error, info);
  }
  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    // Inline styles only — CSS may itself have failed to load.
    return (
      <div style={{
        position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column',
        alignItems: 'center', justifyContent: 'center', gap: '16px',
        background: '#05070f', color: '#cfd9ff', fontFamily: 'system-ui, sans-serif',
        textAlign: 'center', padding: '24px',
      }}>
        <div style={{ fontSize: '20px', letterSpacing: '2px', color: '#4bcffa' }}>SIGNAL LOST</div>
        <div style={{ fontSize: '14px', opacity: 0.8, maxWidth: '420px', lineHeight: 1.5 }}>
          Something went wrong loading the grid. A reload usually clears it.
        </div>
        <button
          data-testid="app.error-boundary.reload"
          onClick={() => location.reload()}
          style={{
            marginTop: '4px', padding: '10px 28px', borderRadius: '8px', cursor: 'pointer',
            background: 'linear-gradient(#3ad6ff,#4bcffa)', color: '#021018', border: 'none',
            fontFamily: 'system-ui, sans-serif', fontWeight: 700, letterSpacing: '2px',
          }}
        >RELOAD</button>
      </div>
    );
  }
}

// Last-resort logging so an async throw never silently kills features (and never crashes).
window.addEventListener('error', (e) => console.warn('window error', e.error ?? e.message));
window.addEventListener('unhandledrejection', (e) => console.warn('unhandled rejection', e.reason));

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

// The offline service worker and its Cache Storage wait for the age gate and the page
// load. Portal hosts serve and cache the build themselves, so portal builds register none.
if (!IS_PORTAL_BUILD && 'serviceWorker' in navigator && import.meta.env.PROD) {
  const register = () => {
    void navigator.serviceWorker.register(appUrl('sw.js')).catch((error) => {
      console.warn('Service worker registration failed', error);
    });
  };
  afterAgeGate(() => {
    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });
  });
}
