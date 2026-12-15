#!/usr/bin/env node
'use strict';

// 把 LLM 的结构化结果发布成 GitHub Review：
//   - P0/P1 且行号在 diff 内的 → 行内评论（可回复、可 Resolve，直接挂在 Files changed 里）
//   - 其它 / 行号不合法 → 合并进 Review 正文，信息不丢
//   - 仅在 GitHub 拒绝行号时降级为正文。无效结果直接失败。
// 需要的环境变量：GH_TOKEN、REPO、PR_NUMBER、GITHUB_API_URL（Actions 自带）
// DRY_RUN=1 时只生成本地 payload，不发请求（用于本地验证）。

const fs = require('fs');
const { extractJson } = require('./llm-json');

const { plain, marker } = require('./review-text');
const head = process.env.HEAD_SHA;
const DRY_RUN = process.env.DRY_RUN === '1';
const token = process.env.GH_TOKEN;
const repo = process.env.REPO;
const prNumber = Number(process.env.PR_NUMBER);
const apiBase = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
const maxInline = Number(process.env.MAX_INLINE_COMMENTS || 15);
const inlineSeverities = new Set(
  String(process.env.INLINE_SEVERITIES || 'P0,P1')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
);

const response = JSON.parse(fs.readFileSync(process.env.LLM_RESPONSE_PATH || 'llm_response.json', 'utf8'));
const content = response?.choices?.[0]?.message?.content;
const parsed = extractJson(content);
if (typeof parsed?.summary !== 'string' || !parsed.summary.trim() ||
    !['COMMENT', 'BLOCK'].includes(parsed.verdict) || !Array.isArray(parsed.comments) ||
    parsed.comments.some(c => !c || typeof c.path !== 'string' || !Number.isInteger(c.line) ||
      !/^P[0-3]$/.test(c.severity) || typeof c.title !== 'string' || !c.title.trim() ||
      typeof c.body !== 'string' || !c.body.trim())) {
  throw new Error('Invalid AI review JSON. No review posted.');
}

const lineMap = JSON.parse(fs.readFileSync(process.env.REVIEW_LINES_PATH || 'review_lines.json', 'utf8'));
const allowed = new Set();
for (const [path, list] of Object.entries(lineMap)) {
  for (const line of list) allowed.add(`${path}:${line}`);
}

function oneLine(text, limit = 300) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit) + '…' : flat;
}

// 正文里展示位置时统一格式，非法行号不要显示成 NaN
function whereOf(item) {
  if (item.path && item.line) return `${plain(item.path)}:${item.line}`;
  return plain(item.path) || '未给出路径';
}

const inline = [];
const overflow = [];     // 级别够但超过行内条数上限
const suggestions = [];  // 位置合法但级别不高（P2/P3），不挂行内，只进正文
const misplaced = [];    // 行号/路径不在本次 diff 内

{
  const comments = [...parsed.comments].sort((a, b) => a.severity.localeCompare(b.severity));
  const seen = new Set();
  for (const item of comments) {
    if (!item || typeof item !== 'object') continue;
    const path = String(item.path || '').trim();
    const { line, severity } = item;
    const title = oneLine(plain(item.title), 80) || '未命名问题';
    const body = plain(item.body.trim()).slice(0, 4000);
    const key = `${path}:${line}`;
    const anchorOk = line !== null && allowed.has(key);
    const entry = { path, line, severity, title, body, anchorOk };

    if (!anchorOk) {
      misplaced.push(entry);
      continue;
    }
    if (seen.has(key)) continue;            // 去重必须先于条数上限，否则重复项会挤掉新问题
    seen.add(key);
    if (!inlineSeverities.has(severity)) {
      suggestions.push(entry);
      continue;
    }
    if (inline.length >= maxInline) {
      overflow.push({ ...entry, overLimit: true });
      continue;
    }
    inline.push(entry);
  }
}

const severities = [...inline, ...suggestions, ...overflow, ...misplaced].map((item) => item.severity);
const verdict = severities.includes('P0') ? '存在 P0 问题，建议阻断合并'
  : severities.includes('P1') || parsed.verdict === 'BLOCK' ? '建议修改后再合并'
  : '在已审范围内未发现阻断性问题';
const body = ['## AI Review', '', '**' + verdict + '**', '',
  plain(parsed.summary.trim()).slice(0, 6000), '', fs.readFileSync('review_scope.txt', 'utf8')];

if (inline.length > 0) {
  body.push('');
  body.push(`### 行内评论（${inline.length} 条，见 Files changed 对应行，可直接回复或 Resolve）`);
  for (const item of inline) {
    body.push(`- \`${whereOf(item)}\` **${item.severity}** ${item.title}`);
  }
}

// 位置准确但级别不高、或超出条数上限的，单独成组，避免和“定位失败”混在一起
const notes = [...suggestions, ...overflow];
if (notes.length > 0) {
  body.push('');
  body.push(`### 建议类发现（未挂行内评论，${notes.length} 条）`);
  for (const item of notes.slice(0, 20)) {
    const tag = item.overLimit ? '（超出行内条数上限）' : '';
    body.push(`- \`${whereOf(item)}\` **${item.severity}** ${item.title}${tag} — ${oneLine(item.body, 240)}`);
  }
  if (notes.length > 20) body.push(`- …其余 ${notes.length - 20} 条已省略`);
}

if (misplaced.length > 0) {
  body.push('');
  body.push(`### 未能定位到具体行的发现（${misplaced.length} 条）`);
  for (const item of misplaced.slice(0, 20)) {
    body.push(`- \`${whereOf(item)}\` **${item.severity}** ${item.title} — ${oneLine(item.body, 240)}`);
  }
  if (misplaced.length > 20) body.push(`- …其余 ${misplaced.length - 20} 条已省略`);
}

body.push('');
body.push('<!-- ai-review -->');
body.push('> AI 意见仅供参考，不计入人工审批。');

let reviewBody = body.join('\n');
if (reviewBody.length > 60000) {
  reviewBody = reviewBody.slice(0, 60000) + '\n\n> 内容过长已截断。';
}

const payload = {
  event: 'COMMENT',
  commit_id: head,
  body: reviewBody,
  comments: inline.map((item) => ({
    path: item.path,
    line: item.line,
    side: 'RIGHT',
    body: `${marker}\n**${item.severity}** ${item.title}\n\n${item.body}`,
  })),
};

fs.writeFileSync('review_payload.json', JSON.stringify(payload, null, 2));
const summaryLine = `inline=${inline.length} suggestions=${notes.length} misplaced=${misplaced.length} body_chars=${reviewBody.length} parsed=${!!parsed}`;
console.log(summaryLine);

if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `## AI Review\n\n${verdict}\n\n行内评论 ${inline.length} 条，建议类 ${notes.length} 条，未定位 ${misplaced.length} 条。\n`
  );
}

if (DRY_RUN) {
  console.log('DRY_RUN=1，跳过 GitHub API 请求。payload 已写入 review_payload.json');
  process.exit(0);
}

if (!token || !repo || !prNumber || !/^[a-f0-9]{40}$/.test(head)) {
  console.error('缺少 GH_TOKEN / REPO / PR_NUMBER，无法发布 review');
  process.exit(1);
}

const url = apiBase + '/repos/' + repo + '/pulls/' + prNumber;
const headers = {
  Authorization: 'Bearer ' + token,
  Accept: 'application/vnd.github+json',
  'Content-Type': 'application/json',
};

async function postReview(nextPayload) {
  const current = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!current.ok) throw new Error('Could not verify current PR');
  const pr = await current.json();
  if (pr.head.sha !== head || pr.state !== 'open' || pr.draft) {
    console.warn('PR changed. Discarding stale review.');
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, 'PR 已变化，未发布。\\n');
    return;
  }
  const res = await fetch(url + '/reviews', {
    method: 'POST', headers, redirect: 'error',
    body: JSON.stringify(nextPayload), signal: AbortSignal.timeout(60000),
  });
  if (res.status === 422 && nextPayload.comments.length) {
    const details = inline.map(c => '- ' + plain(whereOf(c)) + ' ' + oneLine(c.body, 450));
    return postReview({ ...payload, comments: [],
      body: (reviewBody + '\\n\\n行内定位失败，详情如下\\n' + details.join('\\n')).slice(0, 60000) });
  }
  if (!res.ok) throw new Error('Review POST failed');
  console.log('Posted comment-only review for ' + head);
}

postReview(payload).catch(() => {
  console.error('Could not verify the PR or publish AI review.');
  process.exitCode = 1;
});
