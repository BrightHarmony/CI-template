'use strict';

// 模型返回 JSON 的三层修复：非法转义 / 字符串内裸控制字符 / 结构破损，任一层成功即返回。
// 从 post-review.js 抽出，供 AI review 与 AI review reply 共用，避免两套修复逻辑漂移。
// 模型常犯的格式问题：包 ```json 围栏、前后加解释、把反引号写成 \`（非法转义）、
// 字符串里直接换行（裸 \n 让 JSON.parse 报 Bad control character）。

// 逐字符丢弃非法转义：\` 这类会让 JSON.parse 直接失败，等于整段结果作废。
// 合法转义必须整对跳过，否则 \\s 会被拆成 \ + \ + s，把原本合法的 \\ 也一起破坏。
function repairIllegalEscapes(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '\\' || i + 1 >= text.length) {
      out += ch;
      continue;
    }
    const next = text[i + 1];
    if (next === 'u') {
      // \u 必须跟 4 位十六进制才算合法转义，否则 \uZZZZ 这类仍然会让 JSON.parse 失败，等于没修
      if (/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += ch + next;
      }
      i += 1;   // 非法时丢掉 \u，保留后面的字符
      continue;
    }
    if ('"\\/bfnrt'.includes(next)) {
      out += ch + next;   // 合法转义成对保留
      i += 1;
      continue;
    }
    out += next;   // 非法转义：丢掉反斜杠，保留字符本身
    i += 1;
  }
  return out;
}

// 只处理字符串字面量内部的裸控制字符，全部转成合法转义；
// 字符串外的换行/制表符本来是合法空白，不能动。
function repairRawControlChars(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (escaped) {
      escaped = false;
      out += ch;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else out += `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }
    out += ch;
  }
  return out;
}

// 结构层面的常见破损：多余的引号、尾逗号
function repairStructure(text) {
  return text
    .replace(/,"\s*}/g, '}')        // 模型偶发：..."} → ...}
    .replace(/,"\s*]/g, ']')
    .replace(/,\s*([}\]])/g, '$1');  // 尾逗号
}

function repairAll(text) {
  return repairStructure(repairRawControlChars(repairIllegalEscapes(text)));
}

// 逐层降级尝试解析，任一层成功即返回
function extractJson(text) {
  const raw = String(text).trim();
  const unFenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const candidates = [];
  for (const base of [unFenced, raw]) {
    candidates.push(base);
    const start = base.indexOf('{');
    const end = base.lastIndexOf('}');
    if (start !== -1 && end > start) candidates.push(base.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    for (const attempt of [
      candidate,
      repairIllegalEscapes(candidate),
      repairAll(candidate),
    ]) {
      try {
        return JSON.parse(attempt);
      } catch (_error) { /* 继续下一层 */ }
    }
  }
  return null;
}

module.exports = { repairIllegalEscapes, repairRawControlChars, repairStructure, repairAll, extractJson };
