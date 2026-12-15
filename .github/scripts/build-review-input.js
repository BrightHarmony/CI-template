#!/usr/bin/env node
'use strict';

// 把 git diff 转成「带新文件行号」的注释版 diff，并输出合法的 (path, line) 白名单。
// 目的：LLM 直接抄输入里可见的行号，避免它自己数行导致 GitHub 422 / 评论挂错位置。
// 排序：src 代码 > 其它代码文件 > .github 工作流 > 文档。超预算时先牺牲文档。
// 输出：
//   review_input.md   —— 给模型的输入（每行左侧是新文件行号）
//   review_lines.json —— { "path": [合法的 RIGHT 侧行号...] }
//   review_added.json —— { "path:line": "模型实际看到的新增行原文" }

const fs = require('fs');

const DIFF_PATH = process.env.DIFF_PATH || 'pr.diff';
const OUT_INPUT = process.env.REVIEW_INPUT_PATH || 'review_input.md';
const OUT_LINES = process.env.REVIEW_LINES_PATH || 'review_lines.json';
// 总预算按「行」算：1500 行大约 4~6 万字符，够覆盖常见 PR，又不至于把 token 打爆。
const MAX_TOTAL_LINES = Number(process.env.MAX_DIFF_LINES || 1500);
// 单文件预算，防止一个大文件吃掉全部额度
const MAX_FILE_LINES = Number(process.env.MAX_FILE_LINES || 400);
if (![MAX_TOTAL_LINES, MAX_FILE_LINES].every(n => Number.isSafeInteger(n) && n >= 3 && n <= 10000)) {
  throw new Error('Diff budgets must be integers between 3 and 10000');
}

const source = fs.readFileSync(DIFF_PATH, 'utf8').split('\n');
const sections = [];
let current = null;
let newLine = 0;

const num = (n) => String(n).padStart(5, ' ');

// git 在 +++ 行的路径可能带 core.quotepath 的引号转义（如 "b/\344\270\255.js"），
// 用的是 C 风格八进制转义而不是 JSON 的 \uXXXX，所以要按字节解码再转 UTF-8，
// 否则 path 与 GitHub API 对不上，白名单匹配失败、所有评论都会掉进 misplaced。
function decodeQuotedGitPath(quoted) {
  const bytes = [];
  for (let i = 0; i < quoted.length; i += 1) {
    const ch = quoted[i];
    if (ch !== '\\') {
      bytes.push(ch.charCodeAt(0));
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(quoted.slice(i + 1));
    if (octal) {
      bytes.push(parseInt(octal[0], 8) & 0xff);
      i += octal[0].length;
      continue;
    }
    const escapeMap = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
    const escaped = quoted[i + 1] || '';
    bytes.push(escapeMap[escaped] !== undefined ? escapeMap[escaped] : escaped.charCodeAt(0));
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

// 解析 "+++ b/path[\t时间戳]"：先去掉 tab 后缀，再处理引号转义，最后剥 b/ 前缀
function parseTargetPath(header) {
  let target = header.split('\t')[0].trim();
  if (target.startsWith('"')) {
    const end = target.lastIndexOf('"');
    target = decodeQuotedGitPath(end > 0 ? target.slice(1, end) : target.slice(1));
  }
  return target.replace(/^b\//, '');
}

for (const raw of source) {
  if (raw.startsWith('diff --git ')) {
    current = null;
    continue;
  }

  if (!current && raw.startsWith('+++ ')) {
    const target = parseTargetPath(raw.slice(4));
    if (target === '/dev/null') {   // 删除文件没有新文件侧，跳过
      current = null;
      continue;
    }
    current = { path: target, entries: [] };
    sections.push(current);
    continue;
  }

  if (!current) continue;

  const hunk = /^@@ -(\d+)(?:,(\d+))? +\+(\d+)(?:,(\d+))? @@/.exec(raw);
  if (hunk) {
    newLine = Number(hunk[3]);
    current.entries.push({ text: raw, line: null });
    continue;
  }

  const tag = raw[0];
  if (tag === '+') {
    current.entries.push({ text: `+${num(newLine)} | ${raw.slice(1)}`, line: newLine, added: raw.slice(1) });
    newLine += 1;
  } else if (tag === '-') {
    // 删除行在新文件里不存在，只展示不给行号
    current.entries.push({ text: `-${' '.repeat(5)} | ${raw.slice(1)}`, line: null });
  } else if (tag === ' ') {
    current.entries.push({ text: ` ${num(newLine)} | ${raw.slice(1)}`, line: newLine });
    newLine += 1;
  }
  // 其余（\ No newline at end of file、Binary files ... differ 等）忽略
}

// 代码优先，避免文档把 token 预算吃光、src/ 的改动反而看不见。
// 同时覆盖 C++、JS/TS 与 Python 的常见源码目录和扩展名。
function priority(path) {
  if (/(^|\/)(src|app|lib|pkg|packages|services)\//.test(path)) return 0;
  if (/\.(cpp|cc|cxx|hpp|h|hh|hxx|cmake|js|mjs|cjs|jsx|ts|tsx|json|toml|py|pyi|html|css)$/.test(path)) return 1;
  if (path.startsWith('.github/')) return 2;
  return 3;
}

const ordered = sections
  .filter((section) => section.entries.length > 0)
  .sort((a, b) => priority(a.path) - priority(b.path) || a.path.localeCompare(b.path));

const out = [];
const lineMap = Object.create(null);
const evidence = Object.create(null);
let total = 0;
let truncated = false;

function remaining() {
  return MAX_TOTAL_LINES - total;
}

function push(text) {
  out.push(text);
  total += 1;
}

// 文件清单不占 diff 预算，但能让模型知道本次改了哪些文件
out.push('### 本次改动的文件');
for (const section of ordered) {
  const anchors = section.entries.filter((entry) => entry.line !== null).length;
  const state = section.entries.length > MAX_FILE_LINES ? `（超单文件预算，只展示前 ${MAX_FILE_LINES} 行）` : '';
  out.push(`- ${section.path}：正文 ${anchors} 行${state}`);
}
out.push('');

for (const section of ordered) {
  // 至少要凑够「文件头 + 1 行内容」才值得展示，否则直接放弃该文件
  if (remaining() < 2) {
    truncated = true;
    break;
  }
  const usable = Math.max(0, Math.min(MAX_FILE_LINES, remaining() - 1));
  if (usable < 1) {
    truncated = true;
    continue;   // 空章节只留文件头会误导模型，直接跳过
  }
  const shown = section.entries.slice(0, usable);
  const cut = shown.length < section.entries.length;

  push(`### FILE ${section.path}`);
  for (const entry of shown) {
    push(entry.text);
    if (entry.added !== undefined) evidence[section.path + ':' + entry.line] = entry.added;
    if (entry.line !== null) {
      if (!lineMap[section.path]) lineMap[section.path] = [];
      lineMap[section.path].push(entry.line);
    }
  }

  if (cut) {
    truncated = true;
    if (remaining() >= 2) {
      push('');
      push(`> （${section.path} 其余 ${section.entries.length - shown.length} 行超出预算，未展示）`);
    }
    // 预算已耗尽时不再追加提示，交给末尾的全局说明
  }
}

if (truncated) {
  out.push('');
  out.push('> 注：diff 超过审查预算，未展示的改动不在本次审查范围内，请勿臆测。');
}

for (const path of Object.keys(lineMap)) {
  const list = Array.from(new Set(lineMap[path])).sort((a, b) => a - b);
  if (list.length === 0) delete lineMap[path];
  else lineMap[path] = list;
}

fs.writeFileSync(OUT_INPUT, out.join('\n') + '\n');
fs.writeFileSync(OUT_LINES, JSON.stringify(lineMap, null, 2));
fs.writeFileSync('review_added.json', JSON.stringify(evidence));

const anchors = Object.values(lineMap).reduce((sum, list) => sum + list.length, 0);
console.log(`review input: ${Object.keys(lineMap).length} files, ${total} lines, ${anchors} commentable lines, truncated=${truncated}`);
