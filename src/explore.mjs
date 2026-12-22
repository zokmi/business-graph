import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const impactTypes = new Set(['depends_on', 'overrides', 'exception_to']);

/** 使用固定字序，避免系統語系影響模組排序及最短路徑。 */
function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 建立正反向鄰接表，保留不同型別的平行邊。 */
function graph(pages) {
  const bySlug = new Map(pages.map((p) => [p.slug, p]));
  const forward = new Map(pages.map((p) => [p.slug, []]));
  const reverse = new Map(pages.map((p) => [p.slug, []]));
  for (const { slug, edges } of pages) {
    for (const { type, resolved } of edges) {
      if (!bySlug.has(resolved)) continue;
      forward.get(slug).push({ slug: resolved, type });
      reverse.get(resolved).push({ slug, type });
    }
  }
  for (const edges of [...forward.values(), ...reverse.values()]) {
    edges.sort((a, b) => compare(a.slug, b.slug) || compare(a.type, b.type));
  }
  return { bySlug, forward, reverse };
}

/** 廣度優先取得最短路徑，反向僅沿影響邊走訪且每節點只列一次。 */
function walk(adjacency, seeds, depth, reverse = false) {
  const queue = [...new Set(seeds)].sort().map((slug) => ({ slug, via: [] }));
  const distance = new Map(queue.map(({ slug }) => [slug, 0]));
  const steps = [];
  for (const { slug: source, via } of queue) {
    if (via.length >= depth) continue;
    const path = [...via, source];
    for (const { slug, type } of adjacency.get(source)) {
      if (reverse && !impactTypes.has(type)) continue;
      if (!distance.has(slug)) {
        distance.set(slug, path.length);
        queue.push({ slug, via: path });
      } else if (reverse || distance.get(slug) !== path.length) continue;
      steps.push({ source, slug, type, via: path.slice(1) });
    }
  }
  return steps;
}

/** 以唯讀模式查詢外部索引，索引缺失或損壞時不誤報符號不存在。 */
function locations(file, pages) {
  const found = new Map();
  const symbols = new Set(pages.flatMap((p) => p.code));
  if (!file || !symbols.size) return { found, complete: false };
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const columns = 'SELECT file_path,start_line,end_line FROM nodes WHERE ';
    const exact = db.prepare(columns + 'qualified_name=? LIMIT 1');
    const simple = db.prepare(columns + 'lower(name)=lower(?) LIMIT 2');
    for (const symbol of symbols) {
      let row = exact.get(symbol);
      if (!row) {
        const matches = simple.all(symbol);
        if (matches.length === 1) row = matches[0];
      }
      if (row) found.set(symbol, `${row.file_path}:${row.start_line}-${row.end_line}`);
    }
    return { found, complete: true };
  } catch {
    return { found, complete: false };
  } finally {
    db?.close();
  }
}

/** 中日文字元各算一個 token，其餘每四個字元估算一個。 */
function cost({ body }) {
  const cjk = body.match(/[㐀-䶿一-鿿豈-﫿぀-ヿ]/gu)?.length ?? 0;
  return cjk + Math.ceil(([...body].length - cjk) / 4);
}

/** 以當地日曆日期計算更新間隔，不受夏令時間影響。 */
function age({ updated }) {
  const today = new Date();
  const midnight = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return updated ? (midnight - Date.parse(updated)) / 86400000 : NaN;
}

/** 完整顯示節點及整頁更新必須保留的資料。 */
function fullPage(p, suffix = '') {
  const { title, slug, type, aliases, code, module, status, updated, base_hash } = p;
  const metadata = { type, aliases, code };
  if (module) metadata.module = module;
  return [
    `### ${title} · slug: ${slug} · ${status || '狀態未知'} · 更新於 ${updated || '日期未知'} · base_hash: ${base_hash}${suffix}`,
    '寫回時請保留下列中繼資料，除非本次要修改。',
    '```json\n' + JSON.stringify(metadata) + '\n```',
    p.body,
  ].join('\n\n');
}

/** 依一跳關係與預算分配全文，僅提供首段時不暴露更新雜湊。 */
function neighbors(g, hits, budget, blocks) {
  const seen = new Set(hits.map((p) => p.slug));
  const full = [],
    brief = [],
    expanded = [...hits];
  let remaining = budget - hits.reduce((sum, p) => sum + cost(p), 0);
  for (const [map, label] of [
    [g.forward, '被命中頁引用'],
    [g.reverse, '引用了命中頁'],
  ]) {
    for (const hit of hits) {
      for (const { slug } of map.get(hit.slug)) {
        if (seen.has(slug)) continue;
        seen.add(slug);
        const p = g.bySlug.get(slug);
        const tokens = cost(p);
        if (tokens <= remaining) {
          full.push(fullPage(p, `（${label}）`));
          expanded.push(p);
          remaining -= tokens;
        } else {
          const module = p.module ? ' · module: ' + p.module : '';
          brief.push(
            `### ${p.title}（${label}）${module}\n\n` + p.body.trim().split(/\r?\n\s*\r?\n/, 1)[0],
          );
        }
      }
    }
  }
  if (full.length) blocks.push('## 關聯頁面', ...full);
  if (brief.length)
    blocks.push(
      '## 關聯頁面（預算不足，僅列首段）',
      '請先呼叫 business_explore 取得完整內容與 base_hash，只讀過首段不得直接覆寫。',
      ...brief,
    );
  return expanded;
}

/** 附加正向路徑與反向影響範圍，精確命中的標題或別名優先作為影響起點。 */
function paths(g, hits, query, depth, blocks) {
  const slugs = hits.map((p) => p.slug);
  const lines = [];
  for (const seed of [...slugs].sort()) {
    const steps = walk(g.forward, [seed], depth);
    if (steps.length) lines.push(seed);
    for (const { source, slug, type, via } of steps) {
      lines.push('  '.repeat(via.length + 1) + `${source} --${type}--> ${slug}`);
    }
  }
  if (lines.length) blocks.push('## 關係路徑', lines.join('\n'));
  const exact = hits.filter((p) =>
    [p.title, ...p.aliases].some((t) => t.toLowerCase() === query.toLowerCase()),
  );
  const impacted = walk(g.reverse, exact.length ? exact.map((p) => p.slug) : slugs, depth, true);
  if (impacted.length) {
    impacted.sort((a, b) => compare(a.slug, b.slug));
    blocks.push(
      `影響半徑：${impacted.length} 個節點會受本次命中的節點影響`,
      impacted
        .map(
          ({ slug, type, via }) => `  ${slug} (${type}${via.length ? '，經 ' + via.join(' → ') : ''})`,
        )
        .join('\n'),
    );
  }
}

/** 在內文前標示可信度，待辦僅引用完整命中頁的更新雜湊。 */
function notices(hits, cfg, low, query, count, blocks, todos) {
  if (!hits.length) {
    todos.push(
      `知識圖中查無「${query}」的記錄。僅在釐清可重用的業務知識後用 business_write 建立新頁，不收錄 issue 資訊、工作紀錄或純技術細節。`,
    );
    if (count >= cfg.miss_threshold)
      todos.push(`「${query}」已是第 ${count} 次查無結果，屬高價值知識缺口。`);
    return;
  }
  if (low) {
    blocks.push('⚠ 本次命中的信心不高，內容可能不符合需求。');
    todos.push(`若本次命中的內容未回答「${query}」，且已釐清可重用的業務知識，用 business_write 補上。`);
  }
  for (const p of hits) {
    const name = `〈${p.slug}〉`;
    if (p.parse_error) blocks.push(`⚠ ${name} 的 front matter 解析失敗，請勿當作已確認內容引用。`);
    if (p.status === 'inferred') {
      blocks.push(`⚠ ${name} 為推測內容（status: inferred），引用前請向業務確認。`);
      todos.push(`${name} 確認後用 business_write 改為 confirmed（base_hash: ${p.base_hash}）。`);
    }
    if (age(p) > cfg.stale_days) {
      blocks.push(`⚠ ${name} 已 ${age(p)} 天未更新，內容可能已與現況不符。`);
      todos.push(`確認現況後用 business_write 更新${name}（base_hash: ${p.base_hash}）。`);
    }
    for (const edge of p.edges) {
      if (!edge.resolved)
        todos.push(`${name} 的 [[${edge.target}]] 未解析，請更正引用或用 business_write 補上。`);
    }
  }
}

/** 依完整模組路徑或全文關鍵字查詢，附上關係、影響、程式碼位置及待辦。 */
export function explore(ctx, query) {
  const { pages, cfg, ignored, failed } = ctx;
  const key = query.trim();
  const modulePages = pages
    .filter((p) => p.module && p.module === key)
    .sort((a, b) => compare(a.slug, b.slug));
  const scored = modulePages.length ? [] : ctx.search(query);
  const hits = modulePages.length ? modulePages.slice(0, 8) : scored.map((h) => h.page);
  const count = ctx.record(
    query,
    hits.map((p) => p.slug),
  );
  const blocks = [],
    todos = [];
  if (ignored.length) blocks.push(`⚠ 下列路徑未進入索引：${ignored.join('、')}。請檢查模組目錄格式。`);
  if (failed.length) blocks.push(`⚠ 下列頁面讀取或 front matter 解析失敗：${failed.join('、')}。`);
  notices(hits, cfg, scored[0]?.score < cfg.low_confidence_score, key, count, blocks, todos);
  blocks.push('## 命中');
  if (!hits.length) blocks.push('查無相關記錄。');
  else {
    const g = graph(pages);
    blocks.push(...hits.map((p) => fullPage(p)));
    if (modulePages.length > 8)
      blocks.push(
        '## 同模組其餘節點（請以標題查詢）',
        modulePages
          .slice(8)
          .map((p) => '- ' + p.title)
          .join('\n'),
      );
    const expanded = neighbors(g, hits, cfg.recall_budget, blocks);
    paths(g, hits, key, cfg.explore_depth, blocks);
    const { found } = locations(ctx.codegraph, expanded);
    const anchors = expanded.filter((p) => p.code.length);
    if (anchors.length) blocks.push('## 程式碼錨點');
    for (const p of anchors)
      blocks.push('### ' + p.slug, p.code.map((s) => `${s} — ${found.get(s) ?? '未解析'}`).join('\n'));
  }
  if (todos.length)
    blocks.push(
      '---\n📝 待辦（本次 recall 觸發）',
      todos.map((line, i) => `${i + 1}. ${line}`).join('\n'),
    );
  return { result: blocks.join('\n\n') + '\n' };
}

/** 僅在本專案 Git 邊界查詢節點變更，停用選用的外部監控指令。 */
function changes(root) {
  if (!root) return [];
  for (let dir = root; dir !== dirname(dir) && dir !== homedir(); dir = dirname(dir)) {
    if (!existsSync(join(dir, '.git'))) continue;
    const result = spawnSync(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--',
        join(root, 'nodes'),
      ],
      { cwd: dir, encoding: 'utf8', timeout: 10000, windowsHide: true },
    );
    if (result.status === 0) return result.stdout.split(/\r?\n/).filter(Boolean);
    break;
  }
  return [];
}

/** 只比對長度達四字的標題與別名，限制全庫掃描成本與回報量。 */
function mentions(pages) {
  if (pages.length > 2000) return [`頁數 ${pages.length} 超過上限 2000，本次略過共現線索檢查。`];
  const lines = [];
  for (const target of pages) {
    const terms = [target.title, ...target.aliases].filter((t) => [...t].length >= 4);
    if (!terms.length) continue;
    for (const p of pages) {
      if (p === target || !terms.some((t) => p.body.includes(t))) continue;
      if (p.edges.some((e) => e.resolved === target.slug)) continue;
      if (lines.length === 50) return [...lines, '已達回報上限 50 組，另有更多組未列出。'];
      lines.push(`〈${p.slug}〉的內文提及〈${target.slug}〉但未以 [[ ]] 連結。請核對兩頁。`);
    }
  }
  return lines;
}

/** 稽核懸空引用，在標題歧義時提供可用的明確目標。 */
function dangling(pages) {
  const lines = [];
  for (const p of pages) {
    const targets = new Set(p.edges.filter((e) => !e.resolved).map((e) => e.target));
    for (const target of targets) {
      const matches = pages.filter((other) => other.title === target).map((other) => other.slug);
      lines.push(
        `〈${p.slug}〉引用的 [[${target}]] ` +
          (matches.length > 1
            ? `同時符合多個頁面標題（${matches.join('、')}），請改用明確的 slug 或 alias。`
            : '不存在。請用 business_write 建立該頁或更正引用。'),
      );
    }
  }
  return lines;
}

/** 傳回可直接處理的稽核清單，不自動更動節點。 */
export function lint(ctx) {
  const { cfg, ignored, failed, misses } = ctx;
  const pages = [...ctx.pages].sort((a, b) => compare(a.slug, b.slug));
  const sections = [];
  /** 僅列出有待辦的項目。 */
  function section(title, lines) {
    if (lines.length) sections.push('## ' + title + '\n- ' + lines.join('\n- '));
  }
  const { reverse } = graph(pages);
  section(
    `過期頁（超過 ${cfg.stale_days} 天未更新）`,
    pages
      .filter((p) => age(p) > cfg.stale_days)
      .map(
        (p) =>
          `〈${p.slug}〉最後更新於 ${p.updated}。確認後用 business_write 更新（base_hash: ${p.base_hash}）。`,
      ),
  );
  section(
    '未確認頁',
    pages
      .filter((p) => p.status === 'inferred')
      .map(
        (p) =>
          `〈${p.slug}〉為 inferred。向業務確認後用 business_write 改為 confirmed（base_hash: ${p.base_hash}）。`,
      ),
  );
  section('懸空連結', dangling(pages));
  section(
    '孤兒頁（需人工判讀）',
    pages
      .filter((p) => !reverse.get(p.slug).length)
      .map(
        (p) =>
          `〈${p.slug}〉沒有任何頁面引用，請判斷是否用 business_write 補上連結或合併（base_hash: ${p.base_hash}）。`,
      ),
  );
  section(
    '知識缺口',
    misses
      .filter((m) => m.count >= cfg.miss_threshold)
      .map(
        (m) =>
          `「${m.query}」已查無結果 ${m.count} 次。僅在釐清可重用的業務知識後用 business_write 補上。`,
      ),
  );
  section('共現線索（需人工判讀）', mentions(pages));
  section('未提交的變更', changes(ctx.root));
  section(
    '未進索引的檔案',
    ignored.map((f) => f + '。請檢查 nodes/<portal>/<feature>/<slug>.md 的目錄格式。'),
  );
  section('讀取或 front matter 解析失敗', failed);
  const { found, complete } = locations(ctx.codegraph, pages);
  if (complete)
    section(
      '未解析的程式碼錨點',
      pages.flatMap((p) =>
        p.code
          .filter((s) => !found.has(s))
          .map(
            (s) =>
              `〈${p.slug}〉的錨點 ${s} 在 codegraph 索引中查無。核對後用 business_write 更新 code（base_hash: ${p.base_hash}）。`,
          ),
      ),
    );
  section(
    '規則未連到實作',
    pages
      .filter((p) => p.type === 'rule' && !p.code.length)
      .map(
        (p) =>
          `〈${p.slug}〉缺少程式碼錨點。若已有實作，用 business_write 補上 code（base_hash: ${p.base_hash}）。`,
      ),
  );
  return { result: (sections.join('\n\n') || '稽核完成，沒有發現需要處理的項目。') + '\n' };
}
