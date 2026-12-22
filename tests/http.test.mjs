import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { serve } from '../src/http.mjs';

/** 建立測試用設定，不接觸安裝中的主機與知識庫。 */
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bgraph-http-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const auth = join(dir, 'credentials.toml');
  const audit = join(dir, 'audit.jsonl');
  function credentials(role) {
    writeFileSync(
      auth,
      `[[principals]]
subject="user"
role="${role}"
token_sha256="${createHash('sha256').update('test-token').digest('hex')}"
`,
    );
  }
  credentials('write');
  const options = {
    workspace: join(dir, 'graph'),
    init: true,
    port: 0,
    'public-url': 'http://localhost',
    'credentials-file': auth,
    'audit-file': audit,
  };
  return { dir, auth, audit, credentials, options };
}

/** 透過實際 loopback 連線送出 MCP 請求。 */
async function start(t, options) {
  const server = await serve(options);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return (name, args = {}, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: server.address().port,
          path: name ? '/mcp' : '/healthz',
          method: name ? 'POST' : 'GET',
          headers: {
            host: 'localhost',
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            authorization: 'Bearer test-token',
            ...headers,
          },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        },
      );
      req.on('error', reject);
      req.end(
        name
          ? JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name, arguments: args },
            })
          : undefined,
      );
    });
}

const page = {
  title: 'Refund',
  type: 'rule',
  content: 'Sensitive body',
  status: 'confirmed',
  module: 'sales/refunds',
};

test('MCP SDK 可初始化、列出工具、跨請求讀寫並重驗權限', async (t) => {
  const { options, credentials } = fixture(t);
  const allowed = ['localhost'];
  const server = await serve({ ...options, 'allowed-host': allowed });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = '127.0.0.1:' + server.address().port;
  allowed.push(address);
  const transport = new StreamableHTTPClientTransport(new URL('http://' + address + '/mcp'), {
    requestInit: { headers: { authorization: 'Bearer test-token' } },
  });
  const client = new Client({ name: 'graph-test', version: '1.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 3);
    const write = { name: 'business_write', arguments: page };
    assert.ok((await client.callTool(write)).structuredContent.base_hash);
    credentials('read');
    assert.ok((await client.callTool(write)).isError);
    const found = await client.callTool({ name: 'business_explore', arguments: { query: page.module } });
    assert.match(found.structuredContent.result, /Sensitive body/);
  } finally {
    await client.close();
  }
});

test('遠端逐請求驗證權限、拒絕衝突與未宣告欄位，稽核不記錄內文', async (t) => {
  const { options, audit, credentials, auth } = fixture(t);
  const call = await start(t, options);
  assert.equal((await call(null, {}, { authorization: '' })).status, 200);
  assert.equal((await call('business_lint', {}, { authorization: '' })).status, 401);
  const saved = JSON.parse((await call('business_write', page)).body).result;
  assert.ok(saved.structuredContent.base_hash);
  assert.match((await call('business_explore', { query: page.module })).body, /Sensitive body/);
  assert.ok(JSON.parse((await call('business_lint', { unexpected: 1 })).body).result.isError);
  const conflict = await call('business_write', { ...page, base_hash: '0'.repeat(64) });
  assert.ok(JSON.parse(conflict.body).result.isError);
  credentials('read');
  assert.ok(JSON.parse((await call('business_write', page)).body).result.isError);
  writeFileSync(auth, 'broken');
  assert.equal((await call('business_lint')).status, 401);
  const log = readFileSync(audit, 'utf8');
  assert.doesNotMatch(log, /Sensitive body|test-token/);
  assert.match(log, /denied/);
  assert.match(log, /invalid_arguments/);
  assert.match(log, /conflict/);
});

test('匿名健康檢查達上限後限流，保留已授權的查詢能力', async (t) => {
  const { options } = fixture(t);
  const call = await start(t, options);
  for (let i = 0; i < 120; i++) assert.equal((await call()).status, 200);
  assert.equal((await call()).status, 429);
  assert.equal((await call('business_lint')).status, 200);
});

test('只採信明確登記代理覆寫的單一來源位址，代理後各 IP 獨立計量', async (t) => {
  const { options } = fixture(t);
  const call = await start(t, { ...options, 'trusted-proxy': '127.0.0.1' });
  const probe = (ip) => call(null, {}, { 'x-real-ip': ip });
  for (let i = 0; i < 120; i++) assert.equal((await probe('192.0.2.1')).status, 200);
  assert.equal((await probe('192.0.2.1')).status, 429);
  assert.equal((await probe('192.0.2.2')).status, 200);
  assert.equal((await probe('invalid')).status, 400);
});

test('主機來源和本文大小在執行工具前檢查', async (t) => {
  const { options } = fixture(t);
  const call = await start(t, { ...options, 'max-request-bytes': 256 });
  assert.equal((await call('business_lint', {}, { host: 'elsewhere' })).status, 421);
  assert.equal((await call('business_lint', {}, { origin: 'http://other' })).status, 403);
  assert.equal((await call('business_explore', { query: '中'.repeat(128) })).status, 413);
});

test('拒絕不安全設定及非空未知目錄，保留資料', async (t) => {
  const { options, dir, auth } = fixture(t);
  await assert.rejects(serve({ ...options, 'public-url': 'http://example.org' }));
  await assert.rejects(serve({ ...options, 'audit-file': auth }));
  await assert.rejects(serve({ ...options, 'local-project-root': [dir], host: '0.0.0.0' }));
  const unknown = join(dir, 'unknown');
  mkdirSync(unknown);
  writeFileSync(join(unknown, 'old'), 'old');
  await assert.rejects(serve({ ...options, workspace: unknown }));
  assert.equal(readFileSync(join(unknown, 'old'), 'utf8'), 'old');
});

test('本機路由需明確同意才可建庫，巢狀 Git 專案獨立且不能越界', async (t) => {
  const { dir, options, credentials } = fixture(t);
  const repo = join(dir, 'project');
  const nested = join(repo, 'nested');
  for (const path of [repo, nested]) mkdirSync(join(path, '.git'), { recursive: true });
  const call = await start(t, {
    ...options,
    workspace: null,
    init: false,
    'local-project-root': [repo],
  });
  const args = { project_path: repo };
  assert.match((await call('business_lint', args)).body, /確認/);
  credentials('read');
  assert.ok(JSON.parse((await call('business_init', args)).body).result.isError);
  credentials('write');
  assert.ok(JSON.parse((await call('business_init', { project_path: dir })).body).result.isError);
  assert.ok(!JSON.parse((await call('business_init', args)).body).result.isError);
  assert.ok(!JSON.parse((await call('business_write', { ...args, ...page })).body).result.isError);
  assert.match((await call('business_lint', { project_path: nested })).body, /確認/);
  assert.match((await call('business_explore', { ...args, query: page.module })).body, /Sensitive body/);
});

test('明確綁定的專案只能選擇已登記的知識庫', async (t) => {
  const { options, dir } = fixture(t);
  const project = join(dir, 'project');
  const target = join(dir, 'shared', '.bgraph');
  mkdirSync(project);
  mkdirSync(join(target, 'nodes'), { recursive: true });
  const call = await start(t, {
    ...options,
    'project-workspace': [target],
    'project-binding': [[project, target]],
  });
  const saved = await call('business_write', { ...page, project_path: project });
  assert.ok(!JSON.parse(saved.body).result.isError);
  assert.doesNotMatch((await call('business_explore', { query: page.module })).body, /Sensitive body/);
  assert.match(
    (await call('business_explore', { query: page.module, project_path: project })).body,
    /Sensitive body/,
  );
});
