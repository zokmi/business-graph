import { createHash, randomUUID } from 'node:crypto';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { parse } from 'yaml';
import { GraphConflictError, GraphError } from './errors.mjs';

const types = ['rule', 'entity', 'decision', 'term'];
const relations = ['depends_on', 'overrides', 'exception_to', 'relates_to'];
const reserved = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;
const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** 以既有服務的 LF 正規化規則計算樂觀鎖。 */
function digest(text) {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('hex').slice(0, 16);
}

/** 連結依型別與目標去重，含冒號的標題保留原文。 */
function edgesOf(body) {
  const unique = new Map();
  for (const [, value] of body.matchAll(/\[\[([^\[\]]+)\]\]/g)) {
    const raw = value.trim();
    const prefix = raw.split(':', 1)[0];
    const known = relations.includes(prefix);
    const typed = raw.includes(':') && (known || prefix === 'implemented_by' || /^[a-z_]+:\S/.test(raw));
    const target = typed ? raw.slice(prefix.length + 1).trim() : raw;
    const edge = { type: typed && known ? prefix : 'relates_to', target };
    if (!target) edge.error = '連結目標不可為空。';
    else if (typed && prefix === 'implemented_by') edge.error = 'implemented_by 請改寫進 code 欄位。';
    else if (typed && !known) edge.error = '無法辨識關係 ' + prefix;
    unique.set(JSON.stringify(edge), edge);
  }
  return [...unique.values()];
}

/** 驗證中繼資料，舊頁缺少型別時只在匯入流程補為 rule。 */
function metadata(data, legacy = false) {
  if (typeof data?.title !== 'string' || !data.title.trim()) throw new GraphError('缺少 title');
  const type = legacy ? 'rule' : data.type;
  if (!types.includes(type)) throw new GraphError('type 只接受 ' + types.join('、'));
  const { status, updated } = data;
  if (!['confirmed', 'inferred'].includes(status))
    throw new GraphError('status 只接受 confirmed、inferred');
  if (
    typeof updated !== 'string' ||
    !/^\d{4}-\d\d-\d\d$/.test(updated) ||
    updated.startsWith('0000') ||
    !Number.isFinite(Date.parse(updated)) ||
    new Date(updated).toISOString().slice(0, 10) !== updated
  ) {
    throw new GraphError('updated 必須是有效的 YYYY-MM-DD');
  }
  const meta = { title: data.title.trim(), type, status, updated };
  for (const key of ['aliases', 'code']) {
    const items = legacy && key === 'code' ? [] : (data[key] ?? []);
    if (
      !Array.isArray(items) ||
      items.some((item) => !['string', 'number', 'boolean'].includes(typeof item))
    ) {
      throw new GraphError(key + ' 必須是純量陣列');
    }
    meta[key] = items.map((item) => String(item).trim()).filter(Boolean);
  }
  return meta;
}

/** 每個 YAML 字串獨立加引號，避免布林字樣及標點造成資料型別改變。 */
function header(meta) {
  const lines = ['---', 'title: ' + JSON.stringify(meta.title), 'type: ' + meta.type];
  for (const key of ['aliases', 'code']) {
    if (meta[key].length) lines.push(key + ': ' + JSON.stringify(meta[key]));
  }
  lines.push('status: ' + meta.status, 'updated: ' + meta.updated, '---');
  return lines.join('\n') + '\n';
}

/** 不穿越符號連結或 Windows junction。 */
function checked(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new GraphError('節點與目錄不可使用符號連結。');
  return stat;
}

/** 模組由兩段可跨平台的名稱組成。 */
function validModule(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  return (
    parts.length === 2 &&
    parts.every((part) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(part) && !reserved.test(part))
  );
}

/** 掃描實際檔名，禁止同一知識庫跨模組或跨大小寫重名。 */
function inventory(root) {
  const nodes = join(root, 'nodes');
  const pending = checked(root) && checked(nodes) ? [nodes] : [];
  const files = new Map();
  const ignored = [];
  while (pending.length) {
    const dir = pending.pop();
    const module = relative(nodes, dir).split(sep).join('/') || null;
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = checked(path);
      if (!stat) throw new GraphError('掃描時目錄內容已變更。');
      if (stat.isDirectory()) {
        pending.push(path);
      } else if (stat.isFile() && /^.+\.md$/i.test(name)) {
        if (module && !validModule(module)) {
          ignored.push(module + '/' + name);
          continue;
        }
        const slug = name.slice(0, -3);
        const key = slug.toUpperCase();
        if (files.has(key)) throw new GraphError('節點檔名重複：' + slug);
        files.set(key, { slug, module, path: relative(root, path).split(sep).join('/') });
      }
    }
  }
  return { files, ignored: ignored.sort() };
}

/** 掃描既有節點，單頁讀取或格式錯誤列入 failed，不中斷其他頁。 */
export function scanNodes(root) {
  const { files, ignored } = inventory(root);
  const pages = [];
  const failed = [];
  for (const entry of files.values()) {
    const page = {
      ...entry,
      title: entry.slug,
      type: null,
      status: null,
      updated: null,
      aliases: [],
      code: [],
      body: '',
      base_hash: '',
      edges: [],
      parse_error: null,
    };
    try {
      const text = decoder.decode(readFileSync(join(root, entry.path))).replace(/\r\n?/g, '\n');
      page.base_hash = digest(text);
      const match = frontMatter.exec(text);
      page.body = text.slice(match?.[0].length ?? 0).trim();
      if (!match) throw new GraphError('缺少 front matter');
      Object.assign(page, metadata(parse(match[1], { prettyErrors: false, maxAliasCount: 50 })));
      page.edges = edgesOf(page.body);
    } catch (error) {
      page.parse_error = error.code ? '無法讀取檔案' : error.message;
      failed.push(page.slug);
    }
    pages.push(page);
  }
  return { pages, ignored, failed: failed.sort() };
}

/** 在同目錄暫存後原子發布，新檔用硬連結保證不取代已存在的檔案。 */
function save(path, data, replace = false) {
  const temp = join(dirname(path), '.' + randomUUID() + '.tmp');
  try {
    writeFileSync(temp, data, { flag: 'wx', mode: 0o600, flush: true });
    if (replace) renameSync(temp, path);
    else linkSync(temp, path);
  } finally {
    try {
      unlinkSync(temp);
    } catch (error) {
      if (error.code !== 'ENOENT') process.emitWarning('無法清理節點暫存檔。');
    }
  }
}

/** 由呼叫端持有工作區鎖，先檢查雜湊再更新原檔，禁止透過更新移動節點。 */
export function writeNode(root, args) {
  const now = new Date();
  const updated = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const meta = metadata({ ...args, updated });
  const slug = meta.title.replace(/[/\\:*?"<>|]+/g, '-').trim();
  if (reserved.test(slug) || /[\x00-\x1f]/.test(slug) || /^\.+$/.test(slug)) {
    throw new GraphError('title 無法轉為合法檔名。');
  }
  const { content, module, base_hash } = args;
  if (typeof content !== 'string' || !content.trim()) throw new GraphError('內容不可為空。');
  for (const edge of edgesOf(content)) if (edge.error) throw new GraphError(edge.error);
  if (module != null && !validModule(module))
    throw new GraphError('module 必須是入口/功能，例如 sales/refunds。');
  const { files } = inventory(root);
  const existing = files.get(slug.toUpperCase());
  let path;
  if (existing) {
    if (existing.slug !== slug) throw new GraphError('節點檔名大小寫衝突。');
    if (module != null && module !== existing.module) throw new GraphError('不可變更既有節點模組。');
    if (base_hash == null) throw new GraphError('更新既有頁必須提供 base_hash。');
    path = join(root, existing.path);
    const text = decoder.decode(readFileSync(path));
    const hash = digest(text);
    if (hash !== base_hash)
      throw new GraphConflictError('base_hash 與現況不符，目前為 ' + hash + '\n\n' + text);
  } else {
    if (base_hash != null) throw new GraphError('新頁不可提供 base_hash。');
    if (!module && [...files.values()].some((file) => file.module))
      throw new GraphError('新增節點必須指定 module。');
    let directory = join(root, 'nodes');
    mkdirSync(directory, { recursive: true });
    for (const part of module?.split('/') ?? []) {
      if (readdirSync(directory).some((name) => name.toLowerCase() === part && name !== part)) {
        throw new GraphError('模組目錄大小寫衝突。');
      }
      directory = join(directory, part);
      if (!checked(directory)) mkdirSync(directory);
    }
    path = join(directory, slug + '.md');
  }
  const text = header(meta) + '\n' + content.trim() + '\n';
  save(path, text, Boolean(existing));
  return { slug, created: !existing, base_hash: digest(text) };
}

/** 由呼叫端持鎖，僅新增有效的舊版頁面並保留原件及已存在的設定。 */
export function migrate(repo) {
  const legacy = join(repo, '.wiki');
  const source = join(legacy, 'pages');
  const root = join(repo, '.bgraph');
  const result = { moved: [], skipped: [], config_moved: false };
  if (!checked(legacy) || !checked(source)?.isDirectory()) return result;
  const { files } = inventory(root);
  mkdirSync(join(root, 'nodes'), { recursive: true });
  for (const name of readdirSync(source).sort()) {
    if (!/^.+\.md$/i.test(name)) continue;
    const slug = name.slice(0, -3);
    const path = join(source, name);
    const key = slug.toUpperCase();
    let content;
    if (!files.has(key) && checked(path)?.isFile()) {
      try {
        const text = decoder.decode(readFileSync(path));
        const match = frontMatter.exec(text);
        if (match) {
          const meta = metadata(parse(match[1], { maxAliasCount: 50 }), true);
          content = header(meta) + text.slice(match[0].length);
        }
      } catch {
        // 不可讀或舊版欄位無效的頁面一律保留原件，交由使用者判讀。
      }
    }
    if (content === undefined) {
      result.skipped.push(slug);
      continue;
    }
    save(join(root, 'nodes', name), content);
    files.set(key, true);
    result.moved.push(slug);
  }
  const config = join(legacy, 'wiki.toml');
  const target = join(root, 'bgraph.toml');
  if (checked(config)?.isFile() && !checked(target)) {
    save(target, readFileSync(config));
    result.config_moved = true;
  }
  return result;
}
