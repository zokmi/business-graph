import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { explore, lint } from '../src/explore.mjs';

/** 建立可覆寫關係與狀態的頁面。 */
function page(slug, extra = {}) {
  return {
    slug,
    title: slug,
    aliases: [],
    code: [],
    base_hash: 'hash-' + slug,
    type: 'rule',
    body: 'body-' + slug,
    edges: [],
    status: 'confirmed',
    module: null,
    ...extra,
  };
}

/** 模擬已解析的依賴。 */
function edge(target, type = 'depends_on') {
  return { target, type, resolved: target };
}

/** 模擬索引、計數器及查詢門檻。 */
function context(pages) {
  return {
    pages,
    ignored: [],
    failed: [],
    cfg: {
      explore_depth: 2,
      low_confidence_score: 2,
      stale_days: 90,
      recall_budget: 30,
      miss_threshold: 3,
    },
    codegraph: null,
    root: '',
    search: () => pages.map((page) => ({ page, score: 3 })),
    record: () => 3,
    misses: [],
    cooccurrences: [],
  };
}

test('精確模組依檔名排序，保留前八篇全文及其他標題', () => {
  const ctx = context(Array.from('IHGFEDCBA', (slug) => page(slug, { module: 'shop/cart' })));
  ctx.search = () => assert.fail('不應走全文搜尋');
  ctx.record = (_, slugs) => assert.deepEqual(slugs, [...'ABCDEFGH']);
  const { result } = explore(ctx, ' shop/cart ');
  assert.match(result, /shop\/cart/);
  assert.match(result, /body-A[\s\S]+body-H/);
  assert.match(result, /I/);
  assert.doesNotMatch(result, /body-I|信心不高/);
});

test('零命中累計與同步警示', () => {
  const ctx = context([]);
  ctx.ignored.push('misc/file.md');
  ctx.failed.push('Unreadable');
  const { result } = explore(ctx, 'x');
  for (const token of ['misc/file.md', 'Unreadable', 'business_write', '第 3 次']) {
    assert.ok(result.includes(token));
  }
});

test('推測與過期警告先於內文，待辦含雜湊和懸空連結', () => {
  const ctx = context([
    page('A', {
      status: 'inferred',
      updated: '2000-01-01',
      edges: [{ target: 'Lost', resolved: null, type: 'relates_to' }],
    }),
  ]);
  ctx.search = () => [{ page: ctx.pages[0], score: 1 }];
  const { result } = explore(ctx, 'A');
  assert.match(result, /信心不高[\s\S]*推測[\s\S]*未更新[\s\S]*body-A[\s\S]*hash-A/);
  assert.match(result, /Lost/);
});

test('循環關係保留平行邊，別名只以精確命中作影響起點，相關邊不傳遞影響', () => {
  const ctx = context([
    page('A', { aliases: ['target'], edges: [edge('B'), edge('B', 'overrides')] }),
    page('B', { edges: [edge('A')] }),
    page('C', { edges: [edge('B', 'exception_to')] }),
    page('D', { edges: [edge('A', 'relates_to')] }),
  ]);
  const { result } = explore(ctx, 'Target');
  assert.match(result, /A --depends_on--> B/);
  assert.match(result, /A --overrides--> B/);
  assert.match(result, /影響半徑：2 個節點/);
  assert.match(result, /C \(exception_to，經 B\)/);
  ctx.cfg.explore_depth = 0;
  assert.doesNotMatch(explore(ctx, 'A').result, /關係路徑|影響半徑/);
});

test('超出預算只顯示鄰居首段，避免洩漏尚未讀完的頁面雜湊', () => {
  const ctx = context([
    page('A', { edges: [edge('B')] }),
    page('B', { module: 'shop/cart', body: '第一段\n\n第二段' }),
  ]);
  ctx.search = () => [{ page: ctx.pages[0], score: 10 }];
  ctx.cfg.recall_budget = 1;
  const { result } = explore(ctx, 'A');
  assert.match(result, /shop\/cart[\s\S]*第一段/);
  assert.doesNotMatch(result, /第二段|hash-B/);
  ctx.cfg.recall_budget = 30;
  assert.match(explore(ctx, 'A').result, /hash-B[\s\S]*第二段/);
});

test('稽核揭示歧義、缺口與共現，忽略未達門檻的查詢', () => {
  const ctx = context([
    page('A', { title: 'Same', aliases: ['訂單出貨'] }),
    page('B', { title: 'Same' }),
    page('C', { body: '訂單出貨', edges: [{ resolved: null, target: 'Same' }] }),
  ]);
  ctx.misses = [
    { query: 'never', count: 2 },
    { query: 'often', count: 3 },
  ];
  const { result } = lint(ctx);
  assert.match(result, /同時符合多個頁面標題（A、B）/);
  assert.match(result, /often/);
  assert.doesNotMatch(result, /never/);
  assert.match(result, /〈C〉的內文提及〈A〉/);
  assert.match(result, /規則未連到實作/);
  assert.match(lint(context([])).result, /沒有發現/);
});

test('codegraph 唯讀查詢優先解析完整名稱，缺失索引不產生假警告', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'graph-symbols-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = context([page('A', { code: ['Service.pay', 'pay', 'unknown'] })]);
  ctx.codegraph = join(dir, 'symbols.db');
  assert.doesNotMatch(lint(ctx).result, /未解析的程式碼錨點/);
  const db = new DatabaseSync(ctx.codegraph);
  db.exec(`CREATE TABLE nodes(qualified_name,name,file_path,start_line,end_line);
    INSERT INTO nodes VALUES('Service.pay','pay','service.js',1,4),
      ('Other.pay','pay','other.js',2,5);`);
  db.close();
  assert.match(explore(ctx, 'A').result, /Service.pay — service.js:1-4\npay — 未解析/);
  assert.match(lint(ctx).result, /錨點 unknown/);
});
