import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { GraphError } from './errors.mjs';

export const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const instructions = readFileSync(new URL('./instructions.md', import.meta.url), 'utf8');
const string = { type: 'string' };
const strings = { type: 'array', items: string };

/** 共用工具宣告及驗證規則。固定工作區不接受用戶端路徑。 */
function definitions(mode) {
  const tools = [];
  const add = (name, description, properties, required = []) => {
    if (mode !== 'fixed') properties.project_path = { ...string, description: '目標專案的絕對路徑' };
    tools.push({
      name,
      description,
      inputSchema: { type: 'object', properties, required, additionalProperties: false },
      annotations: { readOnlyHint: ['business_explore', 'business_lint'].includes(name) },
    });
  };
  add('business_explore', '用業務關鍵字或完整模組路徑查詢節點、關係與影響範圍。', { query: string }, [
    'query',
  ]);
  add(
    'business_write',
    '新增或整頁更新業務知識。新增時指定模組，更新須帶查詢所得的 base_hash。',
    {
      title: string,
      type: { ...string, enum: ['rule', 'entity', 'decision', 'term'] },
      content: { ...string, description: '完整 Markdown 內文，不含 front matter。' },
      status: { ...string, enum: ['confirmed', 'inferred'] },
      aliases: strings,
      code: strings,
      base_hash: string,
      module: { ...string, description: '入口/功能，例如 sales/refunds。更新時省略。' },
    },
    ['title', 'type', 'content', 'status'],
  );
  add('business_lint', '稽核知識庫並列出修正建議。', {});
  if (mode === 'local')
    add('business_init', '經使用者同意後建立 Git 專案的知識庫。', {}, ['project_path']);
  return tools;
}

/** 阻止額外參數與錯誤型別進入處理程序。 */
export function validate(name, args, mode) {
  const schema = definitions(mode).find((tool) => tool.name === name)?.inputSchema;
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args))
    throw new GraphError('工具或參數無效。');
  for (const key of schema.required) if (!Object.hasOwn(args, key)) throw new GraphError('缺少 ' + key);
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw new GraphError('遠端工具不接受未宣告的參數。');
    const field = schema.properties[key];
    if (value === null && !schema.required.includes(key)) continue;
    const valid =
      field.type === 'array'
        ? Array.isArray(value) && value.every((v) => typeof v === 'string')
        : typeof value === 'string' && (!field.enum || field.enum.includes(value));
    if (!valid) throw new GraphError(key + ' 格式錯誤。');
  }
}

/** 由 SDK 處理協定協商、JSON-RPC 和傳輸，兩種模式共用結構化回應。 */
export function createServer(dispatch, mode = 'stdio') {
  const server = new Server(
    { name: 'business-graph', version },
    {
      capabilities: { tools: {} },
      instructions:
        instructions +
        (mode === 'local' ? '\n請提供專案絕對 project_path，建立前須先取得使用者同意。' : ''),
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: definitions(mode) }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const args = params.arguments ?? {};
      validate(params.name, args, mode);
      const result = await dispatch(params.name, args);
      return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const text =
        error instanceof GraphError || mode !== 'stdio' ? error.message : '工具執行失敗，請檢查知識庫。';
      return { isError: true, content: [{ type: 'text', text }] };
    }
  });
  return server;
}
