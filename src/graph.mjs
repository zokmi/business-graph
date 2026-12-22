import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { parse } from 'smol-toml';
import { GraphError } from './errors.mjs';
import { transaction, synchronize } from './index.mjs';
import { scanNodes, writeNode, migrate } from './nodes.mjs';
import { explore, lint } from './explore.mjs';

/** 限制本機探索在最近的 Git 工作樹之內。遠端呼叫不得經此函式改選專案。 */
function workspace(path) {
  const location = realpathSync(resolve(path || '.'));
  const start = statSync(location).isDirectory() ? location : dirname(location);
  const dirs = [];
  let git;
  for (let dir = start; dir !== homedir() && dir !== dirname(dir); dir = dirname(dir)) {
    dirs.push(dir);
    if (existsSync(join(dir, '.git'))) {
      git = dir;
      break;
    }
  }
  const candidates = git ? dirs : [start];
  const base = candidates.find((dir) => existsSync(join(dir, '.bgraph'))) ?? git ?? start;
  const codegraph = candidates
    .map((dir) => join(dir, '.codegraph', 'codegraph.db'))
    .find((p) => existsSync(p));
  return { root: join(base, '.bgraph'), codegraph };
}

/** 設定採白名單，避免設定欄位拼錯後默默套用預設值。 */
function config(root) {
  const cfg = {
    stale_days: 90,
    recall_budget: 8000,
    miss_threshold: 3,
    low_confidence_score: 2,
    explore_depth: 2,
  };
  const file = join(root, 'bgraph.toml');
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return cfg;
  if (!info.isFile()) throw new GraphError('bgraph.toml 必須是一般檔案。');
  let settings;
  try {
    settings = parse(readFileSync(file, 'utf8'));
  } catch {
    throw new GraphError('無法讀取 bgraph.toml。');
  }
  for (const [key, value] of Object.entries(settings)) {
    if (
      !Object.hasOwn(cfg, key) ||
      !Number.isFinite(value) ||
      value <= 0 ||
      (key !== 'low_confidence_score' && !Number.isSafeInteger(value))
    )
      throw new GraphError('bgraph.toml 設定錯誤：' + key);
    cfg[key] = value;
  }
  return cfg;
}

/** 初始化僅接受空目錄或既有知識庫，排除符號連結。 */
function prepare(root, create) {
  const nodes = join(root, 'nodes');
  if (create) mkdirSync(root, { recursive: true });
  const info = lstatSync(root, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isDirectory()) throw new GraphError('知識庫根必須是實體目錄。');
  const folder = lstatSync(nodes, { throwIfNoEntry: false });
  if (folder?.isDirectory()) return true;
  if (folder || readdirSync(root).length) throw new GraphError('缺少 nodes 目錄，請檢查既有資料。');
  if (create) mkdirSync(nodes, { recursive: true });
  return create;
}

/** 執行 CLI 或 MCP 工作。Markdown 寫入成功以後即使提交索引失敗，也回報新雜湊。 */
export async function execute(name, args = {}, bound) {
  const { root, codegraph } = bound ?? workspace(args.project_path);
  const writing = name === 'business_write';
  if (!prepare(root, writing || name === 'business_init' || name === 'migrate')) {
    return { result: '本專案尚未建立知識圖。第一次呼叫 business_write 就會自動建立。' };
  }
  if (name === 'business_init') return { result: 'Git 專案的 .bgraph 已就緒。' };
  const cfg = config(root);
  let saved;
  try {
    return transaction(root, (db) => {
      if (name === 'migrate') return migrate(dirname(root));
      const scan = scanNodes(root);
      const index = synchronize(db, scan.pages);
      const ctx = { ...scan, ...index, root, cfg, codegraph: codegraph ?? null };
      if (name === 'business_explore') return explore(ctx, args.query);
      if (name === 'business_lint') return lint(ctx);
      if (!writing) throw new GraphError('未知工具。');
      saved = writeNode(root, args);
      const { pages } = scanNodes(root);
      synchronize(db, pages);
      const page = pages.find((p) => p.slug === saved.slug);
      if (!page || page.parse_error || page.base_hash !== saved.base_hash)
        throw new GraphError('索引驗證失敗。');
      return {
        ...saved,
        indexed: true,
        dangling: [...new Set(page.edges.filter((e) => !e.resolved).map((e) => e.target))].sort(),
      };
    });
  } catch (error) {
    if (saved)
      return {
        ...saved,
        indexed: false,
        dangling: null,
        warning: 'Markdown 已保存，但索引同步失敗。下次呼叫會重試，請勿重送。',
      };
    if (error.errcode === 5) throw new GraphError('知識庫正被另一個作業使用，等待逾時。');
    throw error;
  }
}
