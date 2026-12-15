// Loader hook for unit tests: every Firebase SDK entry point resolves to the in-memory
// fake next to it. Register it before importing the module under test:
//   register('./fakes/firebase-hooks.mjs', import.meta.url);
const FAKE = new URL('./firebase.mjs', import.meta.url).href;
const SDK = new Set(['firebase/app', 'firebase/app-check', 'firebase/auth', 'firebase/firestore', 'firebase/functions']);

export async function resolve(specifier, context, next) {
  if (SDK.has(specifier)) return { url: FAKE, shortCircuit: true };
  return next(specifier, context);
}
