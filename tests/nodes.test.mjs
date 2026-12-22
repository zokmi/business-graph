import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GraphConflictError, GraphError } from '../src/errors.mjs';
import { migrate, scanNodes, writeNode } from '../src/nodes.mjs';

/** 只清理本測試獨立建立的暫存目錄。 */
function setup(t) {
  const repo = mkdtempSync(join(tmpdir(), 'nodes-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const root = join(repo, '.bgraph');
  const nodes = join(root, 'nodes');
  mkdirSync(nodes, { recursive: true });
  return { repo, root, nodes };
}
const rule = {
  title: '申請: 規則',
  type: 'rule',
  status: 'confirmed',
  content: '[[depends_on: A]] [[A]] [[A]] [[ADR-3: X]]',
};

test('模組建立、中文與特殊 YAML 值、去重關係、原地更新及舊雜湊保護', (t) => {
  const { root, nodes } = setup(t);
  const args = { ...rule, aliases: ['yes', '#a', 'A: B'], code: ['Foo.Bar'], module: 'sales/refunds' };
  const saved = writeNode(root, args);
  const path = join(nodes, args.module, '申請- 規則.md');
  const original = readFileSync(path, 'utf8');
  assert.equal(saved.base_hash, createHash('sha256').update(original).digest('hex').slice(0, 16));
  assert.equal(saved.created, true);
  writeFileSync(path, original.replaceAll('\n', '\r\n'));
  const [p] = scanNodes(root).pages;
  assert.equal(p.path, 'nodes/sales/refunds/申請- 規則.md');
  assert.equal(p.module, args.module);
  assert.equal(p.title, args.title);
  assert.deepEqual(p.aliases, args.aliases);
  assert.deepEqual(p.code, args.code);
  assert.deepEqual(
    p.edges.map((e) => [e.type, e.target]),
    [
      ['depends_on', 'A'],
      ['relates_to', 'A'],
      ['relates_to', 'ADR-3: X'],
    ],
  );
  assert.equal(p.base_hash, saved.base_hash);
  assert.throws(() => writeNode(root, args), /base_hash/);
  const update = { ...rule, base_hash: saved.base_hash, content: '新版' };
  assert.throws(() => writeNode(root, { ...update, module: 'sales/new' }), /模組/);
  assert.equal(writeNode(root, update).created, false);
  assert.throws(() => writeNode(root, update), { constructor: GraphConflictError, message: /新版/ });
  assert.equal(scanNodes(root).pages[0].body, '新版');
  assert.throws(() => writeNode(root, { ...rule, title: 'B' }), /module/);
});

test('舊平鋪、大小寫衝突、無效頁與忽略清單', (t) => {
  const { nodes, root } = setup(t);
  writeNode(root, { ...rule, title: 'Example' });
  assert.throws(() => writeNode(root, { ...rule, title: 'example' }));
  mkdirSync(join(nodes, 'Sales'));
  assert.throws(() => writeNode(root, { ...rule, module: 'sales/refunds' }));
  writeFileSync(join(nodes, 'Sales', 'a.md'), 'A');
  writeFileSync(join(nodes, 'Bad.md'), '---\nfoo: 1\n---\nBroken');
  const result = scanNodes(root);
  assert.deepEqual(result.ignored, ['Sales/a.md']);
  assert.deepEqual(result.failed, ['Bad']);
  assert.equal(result.pages.find((p) => p.slug === 'Bad').body, 'Broken');
  mkdirSync(join(nodes, 'web', 'a'), { recursive: true });
  renameSync(join(nodes, 'Bad.md'), join(nodes, 'web', 'a', 'example.md'));
  assert.throws(() => scanNodes(root), /重複/);
});

test('無效欄位與路徑在寫入前拒絕', (t) => {
  const { root } = setup(t);
  for (const module of ['../x', 'a/b/c', '/a', 'a/CON', 'a/nul', 'a\\b', 'a//b', 'a/b-', 'a/COM1']) {
    assert.throws(() => writeNode(root, { ...rule, module }), GraphError);
  }
  for (const args of [
    { title: ' ' },
    { title: 'CON' },
    { content: ' ' },
    { status: 'unknown' },
    { type: 'none' },
    { content: '[[depends_on: ]]' },
    { content: '[[implemented_by:Foo]]' },
    { content: '[[oops:A]]' },
    { base_hash: 'wrong' },
  ]) {
    assert.throws(() => writeNode(root, { ...rule, ...args }));
  }
  assert.equal(scanNodes(root).pages.length, 0);
});

test('異常資料與無效編碼不阻擋有效頁面，日期及陣列欄位須符合格式', (t) => {
  const { nodes, root } = setup(t);
  const prefix = '---\ntitle: Test\ntype: rule\nstatus: confirmed\n';
  writeFileSync(join(nodes, 'Date.md'), prefix + 'updated: 2026-02-29\n---\nBad date');
  writeFileSync(join(nodes, 'List.md'), prefix + 'updated: 2026-01-01\ncode: Foo\n---\nBad list');
  writeFileSync(join(nodes, 'Encoding.md'), Buffer.from([0xff]));
  writeFileSync(join(nodes, 'Good.MD'), prefix + 'updated: 2024-02-29\n---\n[[foo:A]]');
  const { failed, pages } = scanNodes(root);
  assert.deepEqual(failed, ['Date', 'Encoding', 'List']);
  const good = pages.find((page) => page.slug === 'Good');
  assert.equal(good.parse_error, null);
  assert.match(good.edges[0].error, /foo/);
  writeNode(root, { ...rule, title: 'Good', base_hash: good.base_hash });
  assert.equal(scanNodes(root).pages.find((page) => page.slug === 'Good').path, 'nodes/Good.MD');
});

test('禁止經由連結目錄讀寫', (t) => {
  const { root, nodes, repo } = setup(t);
  symlinkSync(repo, join(nodes, 'web'), 'junction');
  assert.throws(() => scanNodes(root));
  assert.throws(() => writeNode(root, { ...rule, module: 'web/test' }));
});

test('匯入舊知識庫不更動來源、不覆蓋既有節點與設定', (t) => {
  const { root, nodes, repo } = setup(t);
  const dir = join(repo, '.wiki', 'pages');
  mkdirSync(dir, { recursive: true });
  const legacy = '---\ntitle: Example\nupdated: 2026-02-18\nstatus: inferred\n---\n[[example]]';
  writeFileSync(join(dir, 'Example.md'), legacy);
  writeFileSync(join(dir, 'Bad.md'), 'broken');
  writeFileSync(join(repo, '.wiki', 'wiki.toml'), 'stale_days = 30');
  const result = migrate(repo);
  assert.deepEqual(result.moved, ['Example']);
  assert.deepEqual(result.skipped, ['Bad']);
  assert.equal(result.config_moved, true);
  assert.equal(scanNodes(root).pages[0].type, 'rule');
  mkdirSync(join(nodes, 'sales', 'example'), { recursive: true });
  renameSync(join(nodes, 'Example.md'), join(nodes, 'sales', 'example', 'Example.md'));
  assert.deepEqual(migrate(repo).moved, []);
  assert.equal(existsSync(join(nodes, 'Example.md')), false);
  assert.equal(readFileSync(join(dir, 'Example.md'), 'utf8'), legacy);
});
