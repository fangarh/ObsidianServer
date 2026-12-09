import assert from 'node:assert/strict';

const base = 'http://qwen-relay:18086';
const model = 'qwen3.6-35b-a3b';
const keyChunks = [];
for await (const chunk of process.stdin) keyChunks.push(chunk);
const key = Buffer.concat(keyChunks).toString('ascii').trim();
if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('The Qwen API key file is invalid.');

const get = (path, headers) => fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(10_000) });
assert.equal((await (await get('/health')).json()).status, 'ok');
assert.equal((await get('/props')).status, 404);
const models = await (await get('/v1/models', { authorization: `Bearer ${key}` })).json();
assert.ok(models.data.some((entry) => entry.id === model));

const complete = (headers) => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  signal: AbortSignal.timeout(90_000),
  body: JSON.stringify({
    model,
    messages: [{ role: 'user', content: 'Reply with exactly this word and nothing else: PONG' }],
    temperature: 0,
    max_tokens: 12,
    stream: true,
    chat_template_kwargs: { enable_thinking: false },
  }),
});

assert.equal((await complete({})).status, 401);
assert.equal((await complete({ authorization: 'Bearer invalid' })).status, 401);
const reply = await complete({ authorization: `Bearer ${key}` });
assert.equal(reply.status, 200);
assert.match(reply.headers.get('content-type'), /text\/event-stream/);
const events = (await reply.text()).split(/\r?\n/)
  .filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
assert.equal(events.pop(), '[DONE]');
const text = events.map((event) => JSON.parse(event).choices[0]?.delta.content ?? '').join('');
assert.equal(text.trim(), 'PONG');
console.log(`Rootless Docker: ${model} returned PONG over SSE, authentication and route restrictions passed.`);
