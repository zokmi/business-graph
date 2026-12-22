import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, renameSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execute } from '../src/graph.mjs';

/** 建立暫存知識庫，每個測試獨立保存索引。 */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bgraph-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (tool, args) => execute('business_' + tool, args, { root });
  const db = () => new DatabaseSync(join(root, 'index.db'));
  return { root, run, db };
}
const rule = { type: 'rule', title: 'Return', content: 'See [[depends_on:限額]].', status: 'confirmed' };

test('大寫搜尋運算字當作一般詞元', async (t) => {
  const { run } = fixture(t);
  await run('write', rule);
  for (const word of ['AND', 'OR', 'NOT']) {
    assert.match((await run('explore', { query: 'Retur ' + word + ' Tax' })).result, /Return/);
  }
});

test('舊頁移入模組保留雜湊、別名關係和原始未命中紀錄', async (t) => {
  const { root, run, db } = fixture(t);
  const before = await run('write', rule);
  assert.deepEqual(before.dangling, ['限額']);
  await run('explore', { query: 'unseen' });
  await run('write', { ...rule, title: 'Limit', aliases: ['限額'], content: 'Limit rules.' });
  mkdirSync(join(root, 'nodes/sales/refunds'), { recursive: true });
  renameSync(join(root, 'nodes/Return.md'), join(root, 'nodes/sales/refunds/Return.md'));
  const result = await run('explore', { query: 'sales/refunds' });
  assert.ok(result.result.includes(before.base_hash));
  const index = db();
  try {
    assert.equal(index.prepare('SELECT target_slug FROM edges').get().target_slug, 'Limit');
    assert.equal(index.prepare('SELECT count FROM misses WHERE query_norm=?').get('unseen').count, 1);
    assert.equal(
      index.prepare('SELECT path FROM nodes WHERE slug=?').get('Return').path,
      'nodes/sales/refunds/Return.md',
    );
  } finally {
    index.close();
  }
});

test('索引提交失敗後保留已寫入頁面及新版雜湊，下次讀取自行同步', async (t) => {
  const { root, run, db } = fixture(t);
  const original = await run('write', rule);
  const index = db();
  try {
    index.exec(
      "CREATE TRIGGER fail_insert BEFORE INSERT ON nodes BEGIN SELECT RAISE(ABORT,'test'); END",
    );
    const changed = await run('write', { ...rule, base_hash: original.base_hash, content: 'Updated.' });
    assert.equal(changed.indexed, false);
    assert.equal(changed.dangling, null);
    assert.match(readFileSync(join(root, 'nodes/Return.md'), 'utf8'), /Updated/);
    assert.equal(index.prepare('SELECT content_hash FROM nodes').get().content_hash, original.base_hash);
    index.exec('DROP TRIGGER fail_insert');
    assert.ok((await run('explore', { query: 'Updated' })).result.includes(changed.base_hash));
  } finally {
    index.close();
  }
});

test('索引版本不符時拒絕異動，保留原有索引和 Markdown', async (t) => {
  const { root, run, db } = fixture(t);
  const before = await run('write', rule);
  const index = db();
  index.exec("UPDATE meta SET value='999' WHERE key='schema_version'");
  index.close();
  const file = join(root, 'nodes/Return.md');
  const data = readFileSync(file);
  await assert.rejects(
    run('write', { ...rule, content: 'Changed', base_hash: before.base_hash }),
    /版本/,
  );
  assert.deepEqual(readFileSync(file), data);
});
