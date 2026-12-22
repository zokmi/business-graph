import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GraphError } from './errors.mjs';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

/** 保留舊版索引及未命中統計。以 SQLite 寫鎖序列化各程序的掃描、驗證和寫入。 */
export function transaction(root, action) {
  const file = join(root, 'index.db');
  for (const suffix of ['', '-shm', '-wal', '-journal']) {
    const info = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) throw new GraphError('索引必須是普通檔案。');
  }
  const db = new DatabaseSync(file, { timeout: 10000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(schema);
    const version = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
    if (version && version.value !== '1')
      throw new GraphError('索引版本不相容，請先備份並移開衍生索引。');
    if (!version) db.exec("INSERT INTO meta VALUES ('schema_version','1')");
    const result = action(db);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

/** 索引和查詢使用相同的漢字切分，讓中文詞組保持相鄰。 */
function segment(text) {
  return text
    .replace(/\p{Script=Han}/gu, ' $& ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 依檔名、別名、唯一標題的優先順序解析跨模組關係。 */
function resolveEdges(pages) {
  const slugs = new Map(),
    aliases = new Map(),
    titles = new Map();
  for (const page of pages) {
    slugs.set(page.slug.toLowerCase(), page.slug);
    const title = page.title.toLowerCase();
    titles.set(title, titles.has(title) ? null : page.slug);
    for (const name of page.aliases) {
      const key = name.toLowerCase();
      const previous = aliases.get(key);
      if (!previous || page.slug.toLowerCase() < previous.toLowerCase()) aliases.set(key, page.slug);
    }
  }
  for (const page of pages)
    for (const edge of page.edges) {
      const key = edge.target.toLowerCase();
      edge.resolved = slugs.get(key) ?? aliases.get(key) ?? titles.get(key) ?? null;
    }
}

/** 只替換變更的索引列。每次重新解析關係，以涵蓋目標改名及新增別名。 */
export function synchronize(db, pages) {
  resolveEdges(pages);
  const current = new Map(pages.map((p) => [p.slug, p]));
  const changed = new Map(current);
  const remove = ['aliases', 'code_anchors', 'nodes'].map((table) =>
    db.prepare('DELETE FROM ' + table + ' WHERE slug=?'),
  );
  const removeFts = db.prepare('DELETE FROM nodes_fts WHERE rowid=?');
  const removeEdges = db.prepare('DELETE FROM edges WHERE source_slug=?');
  for (const row of db.prepare('SELECT id,slug,path,content_hash FROM nodes').all()) {
    const page = current.get(row.slug);
    if (page && row.path === page.path && row.content_hash === page.base_hash) {
      changed.delete(row.slug);
      continue;
    }
    removeFts.run(row.id);
    removeEdges.run(row.slug);
    for (const statement of remove) statement.run(row.slug);
  }
  const put = db.prepare(
    'INSERT INTO nodes (slug,title,node_type,aliases_text,body,path,content_hash,status,updated_at,indexed_at,parse_error) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  const fts = db.prepare('INSERT INTO nodes_fts(rowid,title,aliases_text,body) VALUES(?,?,?,?)');
  const alias = db.prepare('INSERT OR IGNORE INTO aliases(slug,alias) VALUES(?,?)');
  const code = db.prepare('INSERT OR IGNORE INTO code_anchors(slug,symbol) VALUES(?,?)');
  const link = db.prepare(
    'INSERT OR REPLACE INTO edges(source_slug,edge_type,target_raw,target_slug) VALUES(?,?,?,?)',
  );
  for (const p of changed.values()) {
    const names = p.aliases.join(' ');
    const { lastInsertRowid } = put.run(
      p.slug,
      p.title,
      p.type,
      names,
      p.body,
      p.path,
      p.base_hash,
      p.status,
      p.updated,
      new Date().toISOString(),
      p.parse_error,
    );
    fts.run(lastInsertRowid, segment(p.title), segment(names), segment(p.body));
    for (const name of p.aliases) alias.run(p.slug, name);
    for (const symbol of p.code) code.run(p.slug, symbol);
  }
  for (const p of pages)
    for (const edge of p.edges) {
      if (!edge.error) link.run(p.slug, edge.type, edge.target, edge.resolved);
    }
  return {
    misses: db
      .prepare('SELECT query_norm AS query,count FROM misses ORDER BY count DESC,query_norm')
      .all(),
    /** 僅組合可索引詞元，避免將使用者輸入當作 FTS 查詢語法。 */
    search(query) {
      const tokens = query.match(/[\p{L}\p{N}]+/gu) ?? [];
      if (!tokens.length) return [];
      const match = tokens
        .map((t) => (/\p{Script=Han}/u.test(t) ? '"' + segment(t) + '"' : '"' + t + '"*'))
        .join(' OR ');
      return db
        .prepare(
          'SELECT slug,-bm25(nodes_fts,10,5,1) AS score FROM nodes_fts JOIN nodes ON nodes.id=nodes_fts.rowid WHERE nodes_fts MATCH ? ORDER BY score DESC,slug LIMIT 8',
        )
        .all(match)
        .map(({ slug, score }) => ({ page: current.get(slug), score }));
    },
    /** 同一查詢的反覆未命中次數跨程序保存。 */
    record(query, hits) {
      if (hits.length) return 0;
      return db
        .prepare(
          'INSERT INTO misses(query_norm,count,last_seen) VALUES(?,1,?) ON CONFLICT(query_norm) DO UPDATE SET count=count+1,last_seen=excluded.last_seen RETURNING count',
        )
        .get(query.trim().toLowerCase().replace(/\s+/g, ' '), new Date().toISOString()).count;
    },
  };
}
