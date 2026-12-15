/** Firestore rejects `undefined` anywhere in a document tree.
 * Objects can omit those fields; arrays need stable indexes, so use null there.
 * Only plain objects are rebuilt: SDK values (Timestamp, field-value sentinels,
 * references, Bytes) pass through as they are, or they would be flattened into
 * plain maps and stored as the wrong type. */
export function sanitizeFirestoreData<T>(value: T): T {
  if (value === undefined) return null as T;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeFirestoreData(item)) as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) out[key] = sanitizeFirestoreData(entry);
    }
    return out as T;
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
