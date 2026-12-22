#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, validate, version } from './mcp.mjs';
import { execute } from './graph.mjs';
import { GraphError } from './errors.mjs';

const help = [
  'bgraph [stdio]                         啟動 MCP 標準輸入輸出服務',
  'bgraph serve --help                    查看 Streamable HTTP 選項',
  'bgraph init [--project-path 目錄]      初始化知識庫',
  'bgraph explore <查詢或入口/功能>       查詢節點與關係',
  'bgraph lint                            稽核知識庫',
  'bgraph write --title 標題 --type rule|entity|term|decision --status inferred|confirmed',
  '  --content 內文 或 --content-file 路徑（- 表示 stdin）',
  '  [--module 入口/功能] [--aliases 別名] [--code 符號] [--base-hash 雜湊]',
  'bgraph migrate <專案目錄>              匯入舊 .wiki',
  'init、explore、lint 和 write 可加 --project-path。別名和符號可重複指定。',
].join('\n');
const string = { type: 'string' };
const multiple = { type: 'string', multiple: true, default: [] };

/** 維持既有雙路徑參數，其他參數交由 Node 標準解析器驗證。 */
function serveOptions(argv) {
  const pairs = [],
    args = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--project-binding') {
      args.push(argv[i]);
      continue;
    }
    const pair = argv.slice(i + 1, i + 3);
    if (pair.length !== 2 || pair.some((s) => s.startsWith('--')))
      throw new GraphError('--project-binding 需提供專案及知識庫路徑。');
    pairs.push(pair);
    i += 2;
  }
  const { values } = parseArgs({
    args,
    options: {
      workspace: string,
      'credentials-file': string,
      'audit-file': string,
      'public-url': string,
      'local-project-root': multiple,
      'project-workspace': multiple,
      'codegraph-db': string,
      'allowed-host': multiple,
      'trusted-proxy': string,
      'allowed-origin': multiple,
      init: { type: 'boolean' },
      host: { ...string, default: '127.0.0.1' },
      port: { ...string, default: '8000' },
      'max-request-bytes': { ...string, default: '1048576' },
    },
  });
  for (const key of ['port', 'max-request-bytes']) {
    values[key] = Number(values[key]);
    if (!Number.isSafeInteger(values[key]) || values[key] < 1 || (key === 'port' && values[key] > 65535))
      throw new GraphError('無效的 ' + key);
  }
  return { ...values, 'project-binding': pairs };
}

/** 直接呼叫與 MCP 共用的服務，成功只輸出一個 JSON 物件。 */
async function main([command = 'stdio', ...args]) {
  if (command === '--version' || command === '-v') return console.log(version);
  if (command === '--help' || command === '-h') return console.log(help);
  if (command === 'serve') {
    if (args.includes('--help'))
      return console.log(
        'bgraph serve --workspace 目錄 --credentials-file 檔案 --audit-file 檔案 --public-url URL [--host 127.0.0.1] [--port 8000] [--init] [--local-project-root 目錄] [--project-workspace 目錄] [--project-binding 專案 知識庫] [--allowed-host 主機] [--allowed-origin 來源] [--codegraph-db 檔案] [--max-request-bytes 位元組]',
      );
    const { serve } = await import('./http.mjs');
    await serve(serveOptions(args));
    return;
  }
  if (command === 'stdio' && !args.length) {
    await createServer(execute).connect(new StdioServerTransport());
    return;
  }
  if (command === 'migrate' && args.length === 1 && !args[0].startsWith('-')) {
    console.log(JSON.stringify(await execute('migrate', {}, { root: resolve(args[0], '.bgraph') })));
    return;
  }
  if (!['init', 'write', 'explore', 'lint'].includes(command)) throw new GraphError(help);
  const options = { 'project-path': string };
  if (command === 'write')
    Object.assign(options, {
      title: string,
      type: string,
      status: string,
      module: string,
      aliases: multiple,
      code: multiple,
      'base-hash': string,
      content: string,
      'content-file': string,
    });
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  if (positionals.length !== (command === 'explore' ? 1 : 0)) throw new GraphError(help);
  const input = Object.fromEntries(Object.entries(values).map(([k, v]) => [k.replaceAll('-', '_'), v]));
  if (command === 'explore') input.query = positionals[0];
  if (input.content_file !== undefined) {
    if (input.content !== undefined) throw new GraphError('請擇一使用 --content 或 --content-file。');
    input.content = readFileSync(input.content_file === '-' ? 0 : input.content_file, 'utf8');
    delete input.content_file;
  }
  const name = 'business_' + command;
  if (command !== 'init') validate(name, input, 'stdio');
  console.log(JSON.stringify(await execute(name, input)));
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
