#!/usr/bin/env node
/**
 * 把 data/projects.json 与 analysis/*.md 汇总为静态站的数据载荷，
 * 注入 docs/index.html 的 `<script id="site-data" type="application/json">` 标签。
 *
 * 页面源码（布局 / 样式 / 交互）直接写在 docs/index.html 中，本脚本只负责刷新数据，
 * 让页面保持单文件、可离线打开，也方便在星数刷新后重新生成。
 *
 * 数据链路: README.md → scripts/extract.mjs → data/projects.json → 本脚本 → docs/index.html
 *
 * 用法: node scripts/build-site.mjs
 */
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_FILE = path.join(ROOT, 'data', 'projects.json');
const ANALYSIS_DIR = path.join(ROOT, 'analysis');
const OUT_FILE = path.join(ROOT, 'docs', 'index.html');

const DATA_TAG_RE = /(<script id="site-data" type="application\/json">)[\s\S]*?(<\/script>)/;

/** 拆分分类标题：「一、🤖 Agent 框架（110+ 项目，最热赛道）」→ 图标 / 名称 / 备注 */
function parseCategoryTitle(raw) {
  let rest = String(raw || '').replace(/^[一二三四五六七八九十]+、\s*/, '');
  let note = '';
  const paren = rest.match(/^(.+?)（([^（）]+)）\s*$/);
  if (paren) {
    rest = paren[1];
    note = paren[2].trim();
  }
  let emoji = '✦';
  const em = rest.match(
    /^(\p{Extended_Pictographic}(?:\uFE0F)?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F)?)*)\s*/u
  );
  if (em) {
    emoji = em[1];
    rest = rest.slice(em[0].length);
  }
  return { emoji, name: rest.trim(), note };
}

/** 精简项目字段，去掉页面用不到的 line / meta / stars_raw 等 */
function normalizeProjects(rawProjects) {
  return rawProjects.map((p) => ({
    name: p.name || '',
    url: p.url || '',
    repo: p.repo || '',
    stars: typeof p.stars === 'number' && p.stars > 0 ? Math.round(p.stars) : 0,
    lang: p.lang && p.lang !== '—' ? p.lang : '',
    org: p.org || '',
    tier: p.tier || '',
    cat: p.category_index || 0,
    desc: p.desc || '',
  }));
}

function buildCategories(rawProjects, projects) {
  const titles = new Map();
  for (const p of rawProjects) {
    if (p.category_index && p.category && !titles.has(p.category_index)) {
      titles.set(p.category_index, p.category);
    }
  }
  const acc = new Map();
  for (const p of projects) {
    if (!acc.has(p.cat)) {
      acc.set(p.cat, { id: p.cat, count: 0, stars: 0, top: '', _topStars: -1 });
    }
    const c = acc.get(p.cat);
    c.count += 1;
    c.stars += p.stars || 0;
    if ((p.stars || 0) > c._topStars) {
      c._topStars = p.stars || 0;
      c.top = p.name;
    }
  }
  return [...acc.values()]
    .sort((a, b) => a.id - b.id)
    .map((c) => {
      const t = parseCategoryTitle(titles.get(c.id) || `赛道 ${c.id}`);
      return {
        id: c.id,
        emoji: t.emoji,
        name: t.name,
        note: t.note,
        count: c.count,
        stars: c.stars,
        top: c.top,
      };
    });
}

/** 读取 analysis/ 下的全部周报，最新在前 */
function loadReports() {
  if (!existsSync(ANALYSIS_DIR)) return [];
  return readdirSync(ANALYSIS_DIR)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .sort()
    .reverse()
    .map((f) => {
      const date = f.slice(0, 10);
      let md = readFileSync(path.join(ANALYSIS_DIR, f), 'utf8').replace(/\r\n/g, '\n').trim();
      const title = ((md.match(/^#\s+(.+)$/m) || [])[1] || `Agent 生态周报 · ${date}`).trim();
      const coverage = ((md.match(/覆盖区间\*\*：\s*([^\n]+)/) || [])[1] || '')
        .replace(/\*\*/g, '')
        .trim();
      // 去掉与面板标题重复的一级标题
      md = md.replace(/^#\s+.*\n?/, '').trim();
      return { date, title, coverage, md };
    });
}

/** 从最新一期周报中解析「绝对增量 Top N」表格，用于「本周飙升」 */
function parseMovers(reports) {
  if (!reports.length) return [];
  const md = reports[0].md;
  const sec = md.split(/\n(?=###\s)/).find((s) => /^###\s+绝对增量/.test(s));
  if (!sec) return [];
  const tableLines = sec
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|'));
  if (tableLines.length < 3) return [];
  return tableLines
    .slice(2)
    .map((line) => {
      const cells = line
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => c.trim().replace(/\*\*/g, ''));
      if (cells.length < 5 || !cells[0]) return null;
      return {
        name: cells[0],
        from: cells[1],
        to: cells[2],
        delta: cells[3],
        rate: cells[4],
      };
    })
    .filter(Boolean);
}

function main() {
  if (!existsSync(DATA_FILE)) {
    console.error(`找不到 ${DATA_FILE}，请先运行 node scripts/extract.mjs`);
    process.exit(1);
  }
  if (!existsSync(OUT_FILE)) {
    console.error(`找不到 ${OUT_FILE}：请先保留页面模板（docs/index.html）再运行本脚本`);
    process.exit(1);
  }

  const data = JSON.parse(readFileSync(DATA_FILE, 'utf8'));
  const rawProjects = data.projects || [];
  const projects = normalizeProjects(rawProjects);
  const categories = buildCategories(rawProjects, projects);
  const reports = loadReports();
  const movers = parseMovers(reports);

  const withStars = projects.filter((p) => p.stars > 0);
  const totalStars = withStars.reduce((sum, p) => sum + p.stars, 0);
  const asOf =
    rawProjects
      .map((p) => p.stars_as_of)
      .filter(Boolean)
      .sort()
      .pop() || '';

  const payload = {
    meta: {
      generatedAt: data.generatedAt || '',
      asOf,
      total: projects.length,
      totalStars,
      withStars: withStars.length,
      avgStars: withStars.length ? Math.round(totalStars / withStars.length) : 0,
      categories: categories.length,
      reports: reports.length,
    },
    categories,
    projects,
    reports,
    movers,
  };

  let html = readFileSync(OUT_FILE, 'utf8');
  if (!DATA_TAG_RE.test(html)) {
    console.error('docs/index.html 中缺少 <script id="site-data" type="application/json"> 数据标签');
    process.exit(1);
  }
  const json = JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  html = html.replace(DATA_TAG_RE, (_, open, close) => open + json + close);
  mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  writeFileSync(OUT_FILE, html, 'utf8');

  const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
  console.log(
    `✔ docs/index.html 已更新：${projects.length} 个项目 / ${categories.length} 条赛道 / ${reports.length} 篇周报 / ${movers.length} 条飙升（${kb} KB）`
  );
}

main();