import { createHash, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse } from 'smol-toml';
import { GraphError } from './errors.mjs';

/** 拒絕不明欄位、重複主體或摘要。不得將解析器含憑證的訊息傳給呼叫端。 */
function principals(path) {
  try {
    const data = parse(readFileSync(path, 'utf8'));
    const rows = data.principals;
    if (Object.keys(data).length !== 1 || !Array.isArray(rows) || !rows.length) throw Error();
    const subjects = new Set();
    const hashes = new Set();
    for (const row of rows) {
      const { subject, role, token_sha256: hash } = row;
      if (
        Object.keys(row).sort().join(',') !== 'role,subject,token_sha256' ||
        typeof subject !== 'string' ||
        !subject ||
        subject.trim() !== subject ||
        /[\x00-\x1f\x7f]/.test(subject) ||
        subjects.has(subject) ||
        !['read', 'write'].includes(role) ||
        typeof hash !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(hash) ||
        hashes.has(hash.toLowerCase())
      )
        throw Error();
      subjects.add(subject);
      hashes.add(hash.toLowerCase());
    }
    return rows;
  } catch {
    throw new GraphError('無法讀取有效的遠端憑證設定。');
  }
}

/** 每次請求重新讀取憑證，立即反映撤銷或調整權限。 */
export function authenticate(path, header) {
  const token = /^Bearer ([^\s]+)$/i.exec(header)?.[1];
  if (!token) return null;
  const digest = createHash('sha256').update(token).digest();
  let principal = null;
  try {
    for (const row of principals(path)) {
      if (timingSafeEqual(digest, Buffer.from(row.token_sha256, 'hex'))) {
        principal = { subject: row.subject, role: row.role };
      }
    }
  } catch {
    return null;
  }
  return principal;
}

/** 僅允許具體 DNS 名稱或 IP。 */
function validHost(host) {
  return (
    typeof host === 'string' &&
    host.length <= 253 &&
    (isIP(host) ||
      host
        .replace(/\.$/, '')
        .split('.')
        .every((part) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(part)))
  );
}

/** 外部網址預設要求 TLS，HTTP 僅限回送位址。 */
function validateUrl(value, originOnly = false) {
  try {
    if (
      typeof value !== 'string' ||
      /[\s\\?#@\x00-\x1f\x7f]/.test(value) ||
      !/^https?:\/\/[^/]+/.test(value)
    )
      throw Error();
    const url = new URL(value);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (
      !validHost(hostname) ||
      url.port === '0' ||
      value.split('/')[2].endsWith(':') ||
      (originOnly && value.split('/').length !== 3) ||
      (url.protocol === 'http:' &&
        hostname !== 'localhost' &&
        hostname !== '::1' &&
        !(isIP(hostname) === 4 && hostname.startsWith('127.')))
    )
      throw Error();
    return url;
  } catch {
    throw new GraphError('必須是明確的 HTTPS 網址，HTTP 僅允許 loopback。');
  }
}

/** 檢查完整目錄邊界，避免同名前綴及跨磁碟誤判。 */
function inside(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

/** 找到最近既存祖先來解析完整絕對路徑。 */
function absolute(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new GraphError('必須指定絕對路徑。');
  const full = resolve(path);
  if (existsSync(full)) return realpathSync.native(full);
  if (dirname(full) === full) throw new GraphError('無法解析根目錄。');
  return join(absolute(dirname(full)), basename(full));
}

/** 稽核與營運檔不得透過連結覆寫其他檔案。 */
export function validateFile(path) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1)) throw new GraphError('必須指定獨立檔案。');
}

/** 檢查知識庫檔案與服務檔案的隔離以及既有知識庫完整性。 */
function checkWorkspace(root, files, initialize) {
  const nodes = join(root, 'nodes');
  const protectedPaths = [
    'bgraph.toml',
    'index.db',
    'index.db-wal',
    'index.db-shm',
    'index.db-journal',
    'workspace.lock',
  ].map((name) => join(root, name));
  for (const path of files) {
    if (inside(nodes, path) || [root, ...protectedPaths].some((p) => !relative(p, path))) {
      throw new GraphError('憑證、操作紀錄與程式碼索引不得佔用知識庫檔案。');
    }
  }
  for (const path of [root, nodes, ...protectedPaths]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new GraphError('知識庫不得使用連結路徑。');
    }
  }
  if (initialize && (!existsSync(root) || !readdirSync(root).length))
    mkdirSync(nodes, { recursive: true });
  if (!statSync(nodes, { throwIfNoEntry: false })?.isDirectory()) {
    throw new GraphError('workspace 必須直接指向已包含 nodes 的知識庫目錄。');
  }
  readdirSync(nodes);
  const config = join(root, 'bgraph.toml');
  if (existsSync(config)) {
    try {
      parse(readFileSync(config, 'utf8'));
    } catch {
      throw new GraphError('無法讀取知識庫設定。');
    }
  }
}

/** 解析已驗證專案所在的 Git 根與最接近的知識庫，不跨巢狀 Git 邊界。 */
function locate(path, roots) {
  const message = 'project_path 必須指向允許的專案目錄或檔案。';
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    path.split(/[\\/]/).includes('..') ||
    !roots.some((root) => inside(root, path))
  )
    throw new GraphError(message);
  let real;
  try {
    real = realpathSync.native(path);
  } catch {
    throw new GraphError(message);
  }
  if (!roots.some((root) => inside(root, real))) throw new GraphError(message);
  let nearest;
  for (
    let dir = statSync(real).isDirectory() ? real : dirname(real);
    roots.some((root) => inside(root, dir));
    dir = dirname(dir)
  ) {
    if (!nearest && existsSync(join(dir, '.bgraph'))) nearest = join(dir, '.bgraph');
    if (existsSync(join(dir, '.git'))) return { real, git: dir, nearest };
    if (dir === dirname(dir)) break;
  }
  return { real, nearest };
}

/** 驗證啟動參數，建立只可在已授權範圍選擇知識庫的路由。 */
export function configure(options) {
  const { host = '127.0.0.1', port = 8000, 'max-request-bytes': limit = 1048576 } = options;
  if (
    !validHost(host) ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535 ||
    !Number.isSafeInteger(limit) ||
    limit <= 0
  )
    throw new GraphError('無效的監聽或請求上限設定。');
  const trustedProxy = options['trusted-proxy'];
  if (trustedProxy !== undefined && !isIP(trustedProxy)) throw new GraphError('代理必須是明確的 IP 位址。');
  const url = validateUrl(options['public-url']);
  const hosts = options['allowed-host']?.length ? options['allowed-host'] : [url.host];
  const origins = options['allowed-origin']?.length ? options['allowed-origin'] : [url.origin];
  for (const value of hosts) validateUrl('https://' + value, true);
  for (const value of origins) validateUrl(value, true);
  const local = (options['local-project-root'] ?? []).map(absolute);
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'];
  if (
    local.length &&
    (!loopback.includes(host) ||
      !loopback.includes(url.hostname) ||
      local.some((path) => !statSync(path).isDirectory()))
  ) {
    throw new GraphError('本機專案探索只能使用 loopback 位址及既有目錄。');
  }
  const root = options.workspace ? absolute(options.workspace) : null;
  const codegraph = options['codegraph-db'] ? absolute(options['codegraph-db']) : null;
  if (!root && (!local.length || options.init || codegraph))
    throw new GraphError('必須指定 workspace。');
  const projects = (options['project-workspace'] ?? []).map(absolute);
  if (projects.some((path) => basename(path) !== '.bgraph'))
    throw new GraphError('專案須指向 .bgraph。');
  if (projects.length && root && basename(root) === '.bgraph') projects.push(root);
  const workspaces = new Set(root ? [root, ...projects] : projects);
  const bindings = (options['project-binding'] ?? [])
    .map(([project, target]) => [absolute(project), absolute(target)])
    .sort(([a], [b]) => b.length - a.length);
  const bound = bindings.map(([project]) => project);
  if (
    new Set(bound).size !== bound.length ||
    bindings.some(([dir, target]) => !statSync(dir).isDirectory() || !workspaces.has(target))
  )
    throw new GraphError('無效或重複的專案對應。');
  const roots = [...local, ...bound, ...projects.map(dirname)];
  const credentials = absolute(options['credentials-file']);
  const audit = absolute(options['audit-file']);
  const files = [credentials, audit, audit + '.lock', ...(codegraph ? [codegraph] : [])];
  if (files.some((file, i) => files.slice(i + 1).some((other) => !relative(file, other)))) {
    throw new GraphError('憑證、操作紀錄與程式碼索引不得共用路徑。');
  }
  files.forEach(validateFile);
  principals(credentials);
  if (codegraph && !existsSync(codegraph)) throw new GraphError('程式碼索引必須存在。');
  for (const dir of workspaces) checkWorkspace(dir, files, options.init && dir === root);

  /** 先核對明確對應，再依本機 Git 或已登記的知識庫路由。 */
  function route(path, init) {
    if (path == null && !init) {
      if (!root) throw new GraphError('請提供目前 Git 專案的絕對 project_path。');
      return root;
    }
    const { real, git, nearest } = locate(path, init ? local : roots);
    if (!init) {
      const binding = bindings.find(
        ([dir]) => inside(dir, real) && (!git || dir === git || !inside(dir, git)),
      );
      if (binding) return binding[1];
    }
    if (git && local.some((dir) => inside(dir, git))) {
      const graph = join(git, '.bgraph');
      if (!existsSync(graph) && !init)
        throw new GraphError('此 Git 專案沒有 .bgraph，請先向使用者確認是否新增知識庫。');
      checkWorkspace(graph, files, init);
      return graph;
    }
    if (!init && projects.includes(nearest)) return nearest;
    throw new GraphError('project_path 必須指向已登記的知識庫或允許的本機 Git 專案。');
  }
  return {
    host,
    port,
    limit,
    hosts,
    trustedProxy,
    origins,
    credentials,
    audit,
    codegraph,
    root,
    route,
    mode: local.length ? 'local' : roots.length ? 'routed' : 'fixed',
  };
}
