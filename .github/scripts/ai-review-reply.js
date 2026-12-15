#!/usr/bin/env node
'use strict';

// 人类在 AI 的行内评论线程里回复后，再判一次原意见是否仍然成立，并把裁决贴回同一线程。
// 与 ai-review.yml 完全解耦：不 checkout PR 分支、不重跑 diff、不改历史评论。
//
// 子命令：
//   prepare  校验事件（父评论 / 线程根 / 自动裁决次数），拼 reply_request.json
//   post     解析 LLM 响应并回帖；无法解析时请人工判断，网络故障如实报告
// DRY_RUN=1 时只写本地 payload，不请求 GitHub 接口（本地验证用）。
//
// 需要的环境变量：
//   EVENT_PATH（默认 GITHUB_EVENT_PATH）、GH_TOKEN、REPO、PR_NUMBER、
//   GITHUB_API_URL（Actions 自带）、MAX_AUTO_REPLIES（默认 2）、
//   GITHUB_STEP_SUMMARY（Actions 自带）。
// post 额外读取 LLM_RESPONSE_PATH（默认 llm_response.json）。

const fs = require('fs');
const path = require('path');
const { extractJson } = require('./llm-json');

const { plain, marker } = require('./review-text');
const { rulesForBase, policyFirst, withReviewSkill } = require('./reviewer-rules');
const MARKER = '<!-- ai-review-reply -->';

const VERDICT_LABELS = { ACCEPT: '撤回', REJECT: '坚持', UNCLEAR: '待确认' };
const CONFIDENCE_VALUES = ['high', 'medium', 'low'];

function maxAutoReplies() {
  const value = Number(process.env.MAX_AUTO_REPLIES || 2);
  return Number.isInteger(value) && value >= 0 ? value : 2;
}

function apiBase() {
  return (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
}

function isDryRun() {
  return process.env.DRY_RUN === '1';
}

function reviewBotLogins() {
  // GITHUB_TOKEN 发布的评论作者固定是 github-actions[bot]，需要换机器人时用环境变量覆盖。
  return new Set(
    String(process.env.REVIEW_BOT_LOGIN || 'github-actions[bot]')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function isBot(user) {
  if (!user) return false;
  if (user.type === 'Bot') return true;
  return /\[bot\]$/i.test(String(user.login || ''));
}

function isReviewBot(user) {
  if (!isBot(user)) return false;
  return reviewBotLogins().has(String(user.login || '').toLowerCase());
}

function oneLine(text, limit = 400) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit) + '…' : flat;
}

// hunk 截断到 60 行（前后各 30 行），避免大文件把 token 打爆
function truncateHunk(hunk, maxLines = 60) {
  const lines = String(hunk || '').split('\n');
  if (lines.length <= maxLines) return lines.join('\n');
  const half = Math.floor(maxLines / 2);
  const omitted = lines.length - half * 2;
  return [
    ...lines.slice(0, half),
    `…（hunk 中间省略 ${omitted} 行）…`,
    ...lines.slice(-half),
  ].join('\n');
}

function writeGithubOutput(pairs) {
  if (!process.env.GITHUB_OUTPUT) return;
  const lines = Object.entries(pairs)
    .map(([key, value]) => `${key}=${String(value).replace(/\r?\n/g, ' ')}`)
    .join('\n');
  fs.appendFileSync(process.env.GITHUB_OUTPUT, lines + '\n');
}

function writeSummary(text) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
}

async function ghFetch(requestPath, options = {}) {
  const token = process.env.GH_TOKEN;
  const res = await fetch(`${apiBase()}${requestPath}`, {
    ...options,
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'ai-review-reply-workflow',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_error) { /* 非 JSON 响应按文本处理 */ }
  return { ok: res.ok, status: res.status, json, text };
}

// 分页取全 PR 行内评论，用于统计本线程已自动裁决次数。
// 按创建时间倒序取，保证最近的回复（也就是本线程的机器回复）一定落在前几页，
// 避免大 PR 评论数超过 10 页时漏数导致上限失效。
async function fetchAllComments(repo, prNumber, request = ghFetch) {
  const all = [];
  for (let page = 1; page <= 10; page += 1) {
    const res = await request(`/repos/${repo}/pulls/${prNumber}/comments?per_page=100&page=${page}&sort=created&direction=desc`);
    if (!res.ok || !Array.isArray(res.json)) return null;
    all.push(...res.json);
    if (res.json.length < 100) return all;
  }
  return null; // Incomplete pagination cannot prove the reply budget.
}

function alreadyAnswered(comments, rootId, commentId) {
  return comments.some(c => c.in_reply_to_id === rootId && isReviewBot(c.user) &&
    c.body?.includes('<!-- source-comment:' + commentId + ' -->'));
}

function countAutoReplies(comments, rootId) {
  return comments.filter((item) => item.in_reply_to_id === rootId && isBot(item.user)).length;
}

// 沿 in_reply_to_id 一路向上找到线程根（AI 发起的那条行内评论）
async function findThreadRoot(comment, request = ghFetch, repo, prNumber, maxDepth = 10) {
  let current = comment;
  const seen = new Set();
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (!current || !current.in_reply_to_id) return current || null;
    if (seen.has(current.id)) return null;
    seen.add(current.id);
    // 单条行内评论的端点是 /pulls/comments/{id}，不带 pull_number：
    // 带 PR 号的 /pulls/{pr}/comments/{id} 不存在，线上实测一律 404。
    const res = await request(`/repos/${repo}/pulls/comments/${current.in_reply_to_id}`);
    if (!res.ok || !res.json || typeof res.json !== 'object') return null;
    current = res.json;
  }
  return null;
}

// 判断一条评论是否属于该线程（沿父链能回到 root）
function isInThread(comment, rootId, byId) {
  let current = comment;
  const seen = new Set();
  while (current && !seen.has(current.id)) {
    if (current.id === rootId) return true;
    seen.add(current.id);
    current = current.in_reply_to_id ? byId.get(current.in_reply_to_id) : null;
  }
  return false;
}

// 线程中间的历史回复取最近 3 条，标上作者类型，供模型判断对话走势
// 根评论与当前人类回复已在 prompt 里单独给出，这里不重复
function buildThreadContext({ root, humanReply, allComments, recentLimit = 3 }) {
  const byId = new Map(allComments.map((item) => [item.id, item]));
  const thread = allComments
    .filter((item) => item.id !== root.id && item.id !== humanReply.id)
    .filter((item) => isInThread(item, root.id, byId))
    .sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
  return thread.slice(-recentLimit)
    .map((item) => `- ${isBot(item.user) ? 'AI' : `人类（${item.user && item.user.login ? item.user.login : 'unknown'}）`}：${oneLine(item.body, 400)}`)
    .join('\n');
}

function buildRequestBody({ repo, prNumber, root, humanReply, threadText, system, rules }) {
  const user = [
    `仓库 ${repo}，PR #${prNumber}。`,
    '',
    `AI 原始行内意见（${root.path || '未知路径'}:${root.line || '?'}）：`,
    String(root.body || '').trim(),
    '',
    `对应的 diff hunk（${root.path || '未知路径'}）：`,
    '```diff',
    truncateHunk(root.diff_hunk),
    '```',
    '',
    '该线程最近的对话（时间正序）：',
    threadText || '（无）',
    '',
    `人类的最新回复（作者 ${humanReply.user && humanReply.user.login ? humanReply.user.login : 'unknown'}）：`,
    String(humanReply.body || '').trim(),
    '',
    '请按系统提示输出 JSON。',
  ].join('\n');

  return { messages: [
    { role: 'system', content: withReviewSkill(system) },
    { role: 'user', content: policyFirst(rules, user) },
  ] };
}

// 统一回帖格式：marker 用于统计次数，标题写清裁决结论
function composeReplyBody(parsed) {
  const rawVerdict = String((parsed && parsed.verdict) || '').trim().toUpperCase();
  const verdict = VERDICT_LABELS[rawVerdict] ? rawVerdict : 'UNCLEAR';
  const rawConfidence = String((parsed && parsed.confidence) || '').trim().toLowerCase();
  const confidence = CONFIDENCE_VALUES.includes(rawConfidence) ? rawConfidence : 'low';
  let reply = String((parsed && parsed.reply) || '').trim();
  if (!reply) reply = '模型未给出裁决正文，请人工判断这条意见是否仍然成立。';
  // prompt 要求 200 字内；这里再兜一次，避免模型无视限制刷屏
  if (reply.length > 600) reply = reply.slice(0, 600) + '…';

  return [
    MARKER,
    `🤖 **AI 复核 · 裁决：${VERDICT_LABELS[verdict]}（置信度 ${confidence}）**`,
    '',
    plain(reply),
    '',
    `<sub>由 AI 复核自动生成；本线程自动裁决上限 ${maxAutoReplies()} 次。若判断有误请直接人工 resolve。</sub>`,
  ].join('\n');
}

function fallbackReplyBody() {
  return [
    MARKER,
    '🤖 **AI 复核暂时不可用**',
    '',
    '请人工判断这条意见是否仍然成立。',
  ].join('\n');
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_error) {
    return null;
  }
}

function resolvePath(workDir, target) {
  return path.isAbsolute(target) ? target : path.join(workDir, target);
}

function skip(reason, detail) {
  console.log(`跳过 AI 复核：${detail}（reason=${reason}）`);
  writeGithubOutput({ proceed: 'false', reason });
  writeSummary(`## AI Review Reply\n\n已跳过：${detail}\n`);
  return { proceed: false, reason };
}

async function prepare(options = {}) {
  const workDir = options.workDir || '.';
  const repo = options.repo || process.env.REPO;
  const prNumber = options.prNumber || Number(process.env.PR_NUMBER);
  const eventPath = options.eventPath || process.env.EVENT_PATH || process.env.GITHUB_EVENT_PATH;
  const request = options.ghFetch || ghFetch;
  const promptPath = options.promptPath || process.env.PROMPT_PATH || path.join(__dirname, '../prompts/ai-review-reply-prompt.md');

  const event = readJson(eventPath);
  if (!event) return skip('bad-event', '读不到事件 JSON');
  if (!repo || !Number.isInteger(prNumber) || prNumber <= 0) {
    return skip('bad-event', '缺少仓库或 PR 编号');
  }
  if (event.action !== 'created') return skip('not-created', '事件不是新建评论');
  if (event.pull_request?.head?.repo?.full_name !== repo || event.pull_request?.state !== 'open') {
    return skip('fork', '仅处理同仓库的开放 PR');
  }

  const comment = event.comment;
  if (!comment || comment.in_reply_to_id === undefined || comment.in_reply_to_id === null) {
    return skip('not-a-reply', '这是新的行内评论，不是回复');
  }
  if (comment.user?.type !== 'User' || isBot(comment.user)) return skip('bot-author', '自动回复不参与复核');

  if (!['OWNER', 'MEMBER', 'COLLABORATOR'].includes(comment.author_association)) {
    return skip('untrusted', '只复核仓库协作者的回复');
  }

  // 单条行内评论用 /pulls/comments/{id}（不带 PR 号），带 PR 号的路径线上实测 404
  const parentRes = await request(`/repos/${repo}/pulls/comments/${comment.in_reply_to_id}`);
  if (!parentRes.ok || !parentRes.json || typeof parentRes.json !== 'object') {
    return skip('parent-unavailable', '取不到父评论');
  }
  const parent = parentRes.json;
  // 人对人讨论不介入：父评论必须是 AI 的行内评论
  if (!isReviewBot(parent.user)) return skip('parent-not-ai', '父评论不是 AI 的行内评论');

  const root = await findThreadRoot(parent, request, repo, prNumber);
  if (!root) return skip('root-unavailable', '找不到线程根评论');
  if (!isReviewBot(root.user) || !root.body?.startsWith(marker)) return skip('root-not-ai', '线程根不是 AI 的行内评论');

  const allComments = await fetchAllComments(repo, prNumber, request);
  if (!allComments) {
    console.log('PR 行内评论列表请求失败');
    return skip('comments-unavailable', '取不到 PR 行内评论列表，无法确认自动裁决次数');
  }

  const limit = maxAutoReplies();
  if (alreadyAnswered(allComments, root.id, comment.id)) return skip('duplicate', '该回复已处理');
  const used = countAutoReplies(allComments, root.id);
  if (used >= limit) {
    return skip('limit-reached', `本线程自动裁决已达上限（${used}/${limit}），后续请人工判断`);
  }

  let system;
  try {
    system = fs.readFileSync(resolvePath(workDir, promptPath), 'utf8');
  } catch (_error) {
    return skip('missing-prompt', `目标分支缺少 ${promptPath}，跳过`);
  }

  const rules = await rulesForBase(repo, event.pull_request.base, request, event.repository?.default_branch);
  writeSummary(rules.status);
  const threadText = buildThreadContext({ root, humanReply: comment, allComments });
  const body = buildRequestBody({ repo, prNumber, root, humanReply: comment, threadText, system, rules });
  const requestText = JSON.stringify(body, null, 2);
  fs.writeFileSync(path.join(workDir, 'reply_request.json'), requestText);
  const meta = {
    root_id: root.id,
    hunk: truncateHunk(root.diff_hunk),
    comment_id: comment.id,
    path: root.path || '',
    line: root.line || null,
    pr: prNumber,
    used_auto_replies: used,
  };
  fs.writeFileSync(path.join(workDir, 'reply_meta.json'), JSON.stringify(meta, null, 2));

  console.log(`准备完成：root=${root.id} path=${root.path || '?'} 已用自动裁决=${used}/${limit} chars=${requestText.length}`);
  writeGithubOutput({ proceed: 'true', reason: 'ok', root_id: root.id, path: root.path || '' });
  writeSummary(`## AI Review Reply\n\n将复核线程 \`${root.path || '?'}:${root.line || '?'}\` 的人类回复（本线程已自动裁决 ${used}/${limit} 次）。\n`);
  return { proceed: true, reason: 'ok', root, meta };
}

async function post(options = {}) {
  const workDir = options.workDir || '.';
  const repo = options.repo || process.env.REPO;
  const prNumber = options.prNumber || Number(process.env.PR_NUMBER);
  const request = options.ghFetch || ghFetch;
  const meta = readJson(resolvePath(workDir, options.metaPath || 'reply_meta.json'));
  if (!meta || !meta.root_id) {
    console.log('没有 reply_meta.json（prepare 未产出或已跳过），不执行回帖');
    return { posted: false, reason: 'no-meta' };
  }

  const response = readJson(resolvePath(workDir, options.responsePath || process.env.LLM_RESPONSE_PATH || 'llm_response.json'));
  const content = response && response.choices && response.choices[0]
    && response.choices[0].message && response.choices[0].message.content;
  let parsed = null;
  if (typeof content === 'string' && content.trim()) {
    parsed = extractJson(content);
  }
  if (!parsed) {
    console.log('LLM 响应缺失或 JSON 解析失败，降级为兜底回复');
  }

  if (parsed?.verdict === 'REJECT') {
    const evidence = typeof parsed.evidence === 'string' ? parsed.evidence.trim() : '';
    const verified = evidence.length >= 4 && meta.hunk?.split('\n').some(line =>
      /^[+ ]/.test(line) && line.slice(1).includes(evidence));
    if (parsed.confidence !== 'high' || !verified) {
      parsed = { verdict: 'UNCLEAR', confidence: 'low', reply: '缺少足以反驳人工说明的代码证据，请由维护者判断原意见。' };
    }
  }
  const valid = Object.hasOwn(VERDICT_LABELS, parsed?.verdict) && typeof parsed?.reply === 'string' && parsed.reply.trim();
  const payload = { body: valid ? composeReplyBody(parsed) : fallbackReplyBody() };
  payload.body += '\n<!-- source-comment:' + meta.comment_id + ' -->';
  fs.writeFileSync(path.join(workDir, 'reply_payload.json'), JSON.stringify(payload, null, 2));

  if (isDryRun()) {
    console.log('DRY_RUN=1，跳过 GitHub API 请求。payload 已写入 reply_payload.json');
    writeSummary('## AI Review Reply\n\nDRY_RUN=1：只生成 payload，未回帖。\n');
    return { posted: false, reason: 'dry-run' };
  }

  // 并发兜底：prepare 与真正回帖之间有窗口期，再数一次，避免同线程贴出多条裁决
  const allComments = await fetchAllComments(repo, prNumber, request);
  if (!allComments) {
    // 数不到次数就不猜：宁可这次不回帖，也不突破每线程上限
    console.log('取不到 PR 行内评论列表，无法确认自动裁决上限，放弃回帖');
    writeSummary('## AI Review Reply\n\n取不到 PR 行内评论列表，无法确认上限，本次不回帖。\n');
    return { posted: false, reason: 'comments-unavailable' };
  }
  if (alreadyAnswered(allComments, meta.root_id, meta.comment_id)) return { posted: false, reason: 'duplicate' };
  const used = countAutoReplies(allComments, meta.root_id);
  if (used >= maxAutoReplies()) {
    console.log(`本线程自动裁决已达上限（${used}/${maxAutoReplies()}），跳过回帖`);
    writeSummary(`## AI Review Reply\n\n本线程自动裁决已达上限（${used}/${maxAutoReplies()}），本次不回帖。\n`);
    return { posted: false, reason: 'limit-reached' };
  }

  const res = await request(`/repos/${repo}/pulls/${prNumber}/comments/${meta.root_id}/replies`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error('Unable to post thread reply');
  }

  console.log(`回帖成功：HTTP ${res.status} root=${meta.root_id}`);
  writeSummary(`## AI Review Reply\n\n已回帖到线程 \`${meta.path || '?'}:${meta.line || '?'}\`（HTTP ${res.status}）。\n`);
  return { posted: true, reason: 'ok' };
}

async function main() {
  const command = process.argv[2];
  if (command === 'prepare') await prepare();
  else if (command === 'post') await post();
  else {
    console.error('用法：ai-review-reply.js prepare|post');
    process.exit(2);
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error('AI review reply failed.');
    writeSummary('## AI Review Reply\n\n复核异常，请人工检查。');
    process.exitCode = 1;
  });
}

module.exports = {
  MARKER,
  truncateHunk,
  isBot,
  isReviewBot,
  isInThread,
  buildThreadContext,
  buildRequestBody,
  composeReplyBody,
  fallbackReplyBody,
  countAutoReplies,
  findThreadRoot,
  fetchAllComments,
  prepare,
  post,
};
