import { appendFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { once } from 'node:events';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer, validate } from './mcp.mjs';
import { execute } from './graph.mjs';
import { GraphError, GraphConflictError } from './errors.mjs';
import { authenticate, configure, validateFile } from './http-config.mjs';

/** 記錄固定欄位，不保存使用者查詢、本文、憑證及例外內容。 */
function audit(file, subject, tool, outcome, args, result) {
  try {
    validateFile(file);
    const after = tool === 'business_write' ? result?.base_hash : null;
    const event = {
      timestamp: new Date().toISOString(),
      subject,
      tool,
      outcome,
      slug: result?.slug ?? null,
      before_hash: after ? (args.base_hash ?? null) : null,
      after_hash: after ?? null,
    };
    appendFileSync(file, JSON.stringify(event) + '\n', { flush: true, mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** 綁定本次請求的主體，授權完成後才解析專案與呼叫業務工具。 */
function dispatcher(config, { subject, role }) {
  return async (name, args) => {
    if (
      !['business_explore', 'business_lint'].includes(name) &&
      !(role === 'write' && ['business_write', 'business_init'].includes(name))
    ) {
      audit(config.audit, subject, name, 'denied', args);
      throw new GraphError('此主體沒有使用此工具的權限。');
    }
    try {
      const root = config.route(args.project_path, name === 'business_init');
      const result = await execute(name, args, {
        root,
        codegraph: root === config.root ? config.codegraph : null,
      });
      if (!audit(config.audit, subject, name, 'success', args, result)) {
        result.audit_warning = '操作已完成，但操作紀錄未能確認保存，請聯絡管理者，不要直接重送寫入。';
      }
      return result;
    } catch (err) {
      const outcome =
        err instanceof GraphConflictError
          ? 'conflict'
          : err instanceof GraphError
            ? /逾時/.test(err.message)
              ? 'timeout'
              : 'rejected'
            : 'error';
      audit(config.audit, subject, name, outcome, args);
      if (err instanceof GraphError) throw err;
      throw new GraphError('工具執行失敗，請查驗現況後再決定是否重試。');
    }
  };
}

/** 每分鐘依 IP 計量，限制同時記錄的來源數。 */
function ipQuota(limit) {
  const counts = new Map();
  let reset = Date.now() + 60000;
  return (ip) => {
    if (Date.now() >= reset) {
      counts.clear();
      reset = Date.now() + 60000;
    }
    if (counts.size >= 4096 && !counts.has(ip)) return false;
    const count = (counts.get(ip) ?? 0) + 1;
    counts.set(ip, count);
    return count <= limit;
  };
}

/** 處理請求邊界與逐次 Bearer 驗證。每筆請求使用獨立無狀態 MCP 傳輸。 */
async function handle(req, res, config, quota) {
  const { host, origin, authorization } = req.headersDistinct;
  const send = (status, error) => {
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(error ? { error } : { status: 'ok' }));
  };
  let ip = req.socket.remoteAddress;
  if (config.trustedProxy && ip === config.trustedProxy) {
    const real = req.headersDistinct['x-real-ip'];
    if (real?.length !== 1 || !isIP(real[0])) return send(400, '代理未提供唯一來源位址。');
    ip = real[0];
  }
  if (!quota.requests(ip)) return send(429, '請稍後重試。');
  const health = req.url === '/healthz' && req.method === 'GET';
  const principal =
    !health && authorization?.length === 1 ? authenticate(config.credentials, authorization[0]) : null;
  if (!principal && !quota.anonymous(ip)) return send(429, '請稍後重試。');
  if (host?.length !== 1 || !config.hosts.includes(host[0])) return send(421, '不允許的主機。');
  if (origin && (origin.length !== 1 || !config.origins.includes(origin[0])))
    return send(403, '不允許的來源。');
  if (Number(req.headers['content-length']) > config.limit) return send(413, '請求本文超過大小限制。');
  if (health) return send(200);
  if (req.url !== '/mcp') return send(404, '找不到端點。');
  if (!principal) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    return send(401, '無效的憑證。');
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(405, '無狀態服務僅接受 POST。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > config.limit) return send(413, '請求本文超過大小限制。');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return send(400, '無效的 JSON。');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, '無效的 MCP 請求。');
  // SDK 在 dispatch 之前拒絕的參數也需稽核。只記錄已知工具名稱，不記錄輸入。
  if (body.method === 'tools/call' && body.params) {
    const { name, arguments: args = {} } = body.params;
    if (['business_write', 'business_lint', 'business_explore', 'business_init'].includes(name)) {
      try {
        validate(name, args, config.mode);
      } catch {
        audit(config.audit, principal.subject, name, 'invalid_arguments', {});
      }
    }
  }
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const mcp = createServer(dispatcher(config, principal), config.mode);
  res.once('close', () => {
    mcp.close().catch(() => {});
  });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, body);
}

/** 驗證設定、啟動 HTTP 服務並回傳可正常關閉的伺服器。 */
export async function serve(options) {
  const config = configure(options);
  const quota = { requests: ipQuota(600), anonymous: ipQuota(120) };
  const server = httpServer({ requestTimeout: 30000 }, (req, res) => {
    handle(req, res, config, quota).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.listen(config.port, config.host);
  await once(server, 'listening');
  return server;
}
