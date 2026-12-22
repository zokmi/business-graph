import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = resolve('src/cli.mjs');
/** 建立獨立 Git 邊界，避免測試碰觸實際專案。 */
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'bgraph-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, '.git'));
  mkdirSync(join(cwd, 'child'));
  return {
    cwd,
    run: async (...args) =>
      JSON.parse(
        (await promisify(execFile)(process.execPath, [cli, ...args], { cwd: join(cwd, 'child') }))
          .stdout,
      ),
  };
}
const args = [
  'write',
  '--title',
  'Refund Limit',
  '--type',
  'rule',
  '--status',
  'confirmed',
  '--content',
  'Customers can claim refunds.',
  '--aliases',
  '退款上限',
  '--module',
  'sales/refunds',
];

test('CLI 首次建立、中文查詢、模組、並行更新、設定與稽核', async (t) => {
  const { cwd, run } = fixture(t);
  const created = await run(...args);
  assert.equal(created.created, true);
  assert.equal(created.indexed, true);
  for (const q of ['退款', 'sales/refunds', 'refun'])
    assert.match((await run('explore', q)).result, /Refund Limit/);
  const changed = await Promise.allSettled(
    ['one', 'two'].map((s) =>
      run(...args.map((x) => (x.startsWith('Customers') ? s : x)), '--base-hash', created.base_hash),
    ),
  );
  assert.equal(changed.filter((x) => x.status === 'fulfilled').length, 1);
  assert.match(changed.find((x) => x.status === 'rejected').reason.stderr, /base_hash/);
  assert.equal(typeof (await run('lint')).result, 'string');
  writeFileSync(join(cwd, '.bgraph/bgraph.toml'), 'stale_days = -1');
  await assert.rejects(run('lint'), /stale_days/);
});
test('stdio SDK 與 CLI 共用 Markdown，拒絕無效參數', async (t) => {
  const { cwd, run } = fixture(t);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli], cwd }));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((x) => x.name).sort(), [
      'business_explore',
      'business_lint',
      'business_write',
    ]);
    await run(...args);
    const result = await client.callTool({ name: 'business_explore', arguments: { query: '退款' } });
    assert.match(result.structuredContent.result, /Refund Limit/);
    assert.equal(
      (await client.callTool({ name: 'business_write', arguments: { title: 'invalid' } })).isError,
      true,
    );
  } finally {
    await client.close();
  }
});
test('初始化拒絕非空未知目錄，未知命令失敗', async (t) => {
  const { run, cwd } = fixture(t);
  mkdirSync(join(cwd, '.bgraph'));
  writeFileSync(join(cwd, '.bgraph/keep'), 'keep');
  await assert.rejects(run('init'));
  await assert.rejects(run('typo'));
});
