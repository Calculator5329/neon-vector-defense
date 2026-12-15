/**
 * firestore.indexes.json must cover the queries the code runs. The emulator never
 * enforces indexes, so a missing one only shows in production as a failed query.
 * This scans the query builders in functions/src and src for the two kinds that need
 * the file: collection-group queries (no automatic index) and collection queries on a
 * field the file overrides (an override replaces the automatic single-field indexes).
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

interface IndexField { fieldPath: string; order?: string; arrayConfig?: string }
interface CompositeIndex { collectionGroup: string; queryScope: string; fields: IndexField[] }
interface FieldOverride { collectionGroup: string; fieldPath: string; indexes: Array<{ order?: string; arrayConfig?: string; queryScope: string }> }

const file = JSON.parse(readFileSync('firestore.indexes.json', 'utf8')) as { indexes: CompositeIndex[]; fieldOverrides: FieldOverride[] };

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'generated' ? [] : sources(path);
    return /\.(ts|tsx)$/.test(name) ? [readFileSync(path, 'utf8')] : [];
  });
}

const serverCode = sources('functions/src').join('\n');
const clientCode = sources('src').join('\n');

/** Each `collectionGroup('g')` chain in the server code: its equality/range fields and its orderBy. */
function collectionGroupQueries(): Array<{ group: string; fields: string[]; orderBy: string[] }> {
  const out: Array<{ group: string; fields: string[]; orderBy: string[] }> = [];
  for (const match of serverCode.matchAll(/collectionGroup\('(\w+)'\)((?:\s*\.(?:where|orderBy|limit)\([^)]*\))*)/g)) {
    const chain = match[2];
    const fields = [...new Set([...chain.matchAll(/\.where\('(\w+)'/g)].map((m) => m[1]))];
    const orderBy = [...chain.matchAll(/\.orderBy\('(\w+)'/g)].map((m) => m[1]);
    if (fields.length || orderBy.length) out.push({ group: match[1], fields, orderBy });
  }
  return out;
}

/** Collection-scope equality queries: `db.collection(...'g'...).where('f'` and `fs.collection(db, ..., 'g'), fs.where('f'`. */
function collectionQueries(): Array<{ group: string; field: string }> {
  const out: Array<{ group: string; field: string }> = [];
  for (const m of serverCode.matchAll(/db\.collection\([`'](?:[^`']*\/)?(\w+)[`']\)\.where\('(\w+)'/g)) out.push({ group: m[1], field: m[2] });
  for (const m of clientCode.matchAll(/fs\.collection\(db,[^)]*'(\w+)'\),\s*fs\.where\('(\w+)'/g)) out.push({ group: m[1], field: m[2] });
  return out;
}

function override(group: string, field: string): FieldOverride | undefined {
  return file.fieldOverrides.find((row) => row.collectionGroup === group && row.fieldPath === field);
}

describe('firestore.indexes.json', () => {
  test('the scan finds the queries it is meant to guard', () => {
    const groups = collectionGroupQueries().map((q) => `${q.group}.${q.fields.join('+')}`);
    assert.ok(groups.includes('scores.runId'), groups.join(', '));
    assert.ok(groups.includes('scores.uid'), groups.join(', '));
    assert.ok(collectionQueries().some((q) => q.group === 'scores' && q.field === 'runId'));
  });

  test('every collection-group query has an index', () => {
    for (const query of collectionGroupQueries()) {
      const label = `collectionGroup('${query.group}') on ${[...query.fields, ...query.orderBy].join(', ')}`;
      if (query.fields.length === 1 && query.orderBy.every((field) => field === query.fields[0])) {
        const row = override(query.group, query.fields[0]);
        assert.ok(row?.indexes.some((index) => index.queryScope === 'COLLECTION_GROUP' && index.order), `${label} needs a COLLECTION_GROUP field override`);
        continue;
      }
      const wanted = new Set([...query.fields, ...query.orderBy]);
      const composite = file.indexes.find((index) => index.collectionGroup === query.group
        && index.queryScope === 'COLLECTION_GROUP'
        && index.fields.length === wanted.size
        && index.fields.every((field) => wanted.has(field.fieldPath))
        && query.orderBy.every((field) => index.fields[index.fields.length - 1].fieldPath === field));
      assert.ok(composite, `${label} needs a COLLECTION_GROUP composite index ending on its orderBy field`);
    }
  });

  test('a field override keeps the collection-scope index the code queries', () => {
    for (const query of collectionQueries()) {
      const row = override(query.group, query.field);
      if (!row) continue; // automatic single-field indexes still apply
      assert.ok(
        row.indexes.some((index) => index.queryScope === 'COLLECTION' && index.order),
        `${query.group}.${query.field} is overridden, so the override must list its COLLECTION index`,
      );
    }
  });
});
