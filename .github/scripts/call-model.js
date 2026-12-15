'use strict';

const fs = require('node:fs');
const { extractJson } = require('./llm-json');
const { setTimeout: sleep } = require('node:timers/promises');

async function callModel(messages, request = fetch, delay = sleep) {
  const { LLM_API_URL, LLM_API_KEY, LLM_MODEL, LLM_JSON_MODE, MAX_TOKENS } = process.env;
  const url = new URL(LLM_API_URL);
  if (url.protocol !== 'https:' || url.username || url.password || !LLM_API_KEY || !LLM_MODEL) {
    throw new Error('Invalid HTTPS model configuration');
  }
  const body = { model: LLM_MODEL, max_tokens: Number(MAX_TOKENS), messages };
  if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1 || body.max_tokens > 16384) {
    throw new Error('Invalid output budget');
  }
  if (LLM_JSON_MODE !== 'off') body.response_format = { type: 'json_object' };
  const input = JSON.stringify(messages);
  if (input.length > 180000 || /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{32,}/.test(input)) {
    throw new Error('Oversized or sensitive model input');
  }
  let retriedOutput = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await request(url, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + LLM_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    if (res.ok) {
      const result = await res.json();
      const choice = result?.choices?.[0];
      const content = choice?.message?.content;
      if (!retriedOutput && attempt < 2 && typeof content === 'string' &&
          (choice.finish_reason === 'length' || !extractJson(content))) {
        retriedOutput = true;
        body.messages = [...messages, { role: 'user', content:
          '上次输出不完整。请重新按系统要求生成一个简短、完整的 JSON 对象。仅保留证据最充分的一项或零项，禁止追加解释。' }];
        continue;
      }
      if (typeof choice?.message?.content !== 'string' || !choice.message.content.trim() ||
          choice.finish_reason === 'length') throw new Error('Incomplete model result');
      return result;
    }
    if (res.status === 400 && body.response_format) {
      delete body.response_format;
      continue;
    }
    if (res.status !== 429 && res.status < 500) throw new Error('Model rejected request');
    if (attempt < 2) await delay(2000 * (attempt + 1));
  }
  throw new Error('Model unavailable');
}

if (require.main === module) {
  const { messages } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  callModel(messages).then(result => {
    fs.writeFileSync('llm_response.json', JSON.stringify(result), { mode: 0o600 });
  }).catch(() => {
    console.error('AI review did not complete. Check model configuration, input sensitivity and size.');
    process.exitCode = 1;
  });
}

module.exports = { callModel };
