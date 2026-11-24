import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const launcher = fileURLToPath(new URL('../scripts/start-local-mcp.mjs', import.meta.url));
const doctor = fileURLToPath(new URL(
  '../plugins/business-graph/skills/business-graph-doctor/doctor.mjs', import.meta.url,
));

test('doctor 驗證目前專案，並指出已就緒的服務拒絕其他專案的原因', {
  skip: process.platform !== 'win32',
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'business-graph-doctor-'));
  const probes = [];
  const server = createHttpServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/healthz') return response.end('{"status":"ok"}');
    if (request.headers.authorization !== 'Bearer fixture-token') {
      response.statusCode = 401;
      return response.end('{}');
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks));
    let result = { tools: [{ name: 'business_explore' }, { name: 'business_lint' }] };
    if (method === 'tools/call') {
      probes.push(params);
      result = params.arguments.project_path === directory
        ? { content: [{ type: 'text', text: '{}' }], isError: false }
        : { content: [{ type: 'text', text: 'project_path 必須指向允許的專案目錄或檔案。' }], isError: true };
    }
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }).listen(0, '127.0.0.1');
  context.after(async () => {
    await promisify(server.close.bind(server))();
    await rm(directory, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const { port } = server.address();
  await writeFile(join(directory, '.claude.json'), JSON.stringify({ mcpServers: {
    'business-graph': {
      url: `http://127.0.0.1:${port}/mcp`,
      headersHelper: `"${process.execPath}" "${launcher}" --headers ${port} "${directory}" "${process.execPath}"`,
    },
  } }));
  const runDoctor = (...args) => exec(process.execPath, [doctor, ...args], {
    cwd: directory,
    env: { ...process.env, CLAUDE_CONFIG_DIR: directory, BUSINESS_GRAPH_MCP_TOKEN: 'fixture-token' },
  });

  await runDoctor();
  await assert.rejects(runDoctor('other repo'), { stderr: /--local-project-root/ });
  assert.deepEqual(probes, [directory, join(directory, 'other repo')].map((project_path) => ({
    name: 'business_lint', arguments: { project_path },
  })));
});

test('同時啟動共用一個後端，重跑沿用已就緒的服務', {
  skip: process.platform !== 'win32',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'business-graph-start-'));
  const backend = join(directory, 'backend.cjs');
  const starts = join(directory, 'starts.txt');
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await promisify(reservation.close.bind(reservation))();
  await writeFile(backend, `
    const http = require('node:http');
    require('node:fs').appendFileSync(${JSON.stringify(starts)}, process.pid + '\\n');
    setTimeout(() => {
      http.createServer((req, res) => {
        if (req.url === '/stop') {
          res.end();
          return process.exit(0);
        }
        res.setHeader('content-type', 'application/json');
        if (req.url === '/healthz') return res.end('{"status":"ok"}');
        if (req.headers.authorization !== 'Bearer fixture-token') {
          res.statusCode = 401;
          return res.end('{}');
        }
        res.end('{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"business_explore"}]}}');
      }).listen(${port}, '127.0.0.1');
    }, 500);
  `);
  const start = (options = [], token = 'fixture-token') => exec(process.execPath,
    [launcher, ...options, String(port), directory, process.execPath, backend],
    { env: { ...process.env, BUSINESS_GRAPH_MCP_TOKEN: token } });
  try {
    await Promise.all([start(), start(), start()]);
    const { stdout } = await start(['--headers']);
    assert.deepEqual(JSON.parse(stdout), { Authorization: 'Bearer fixture-token' });
    await assert.rejects(start([], 'incorrect-token'), { stderr: /HTTP 401/ });
    assert.equal((await readFile(starts, 'utf8')).trim().split('\n').length, 1);
    await fetch(`http://127.0.0.1:${port}/stop`).catch(() => {});
    await start();
    assert.equal((await readFile(starts, 'utf8')).trim().split('\n').length, 2);
  } finally {
    await fetch(`http://127.0.0.1:${port}/stop`).catch(() => {});
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
