import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

const entries = [
  { id: 'moon-city', title: '月城', content: '北方古城有一座高塔', keywords: ['银月', 'silver moon'], tags: ['地点'], notes: '', mode: 'auto' },
  { id: 'hero', title: '旅人', content: '他来自南方港口', keywords: ['主角'], tags: ['人物'], mode: 'auto' },
  { id: 'must', title: 'Rules', content: 'Always included', mode: 'required' },
  { id: 'hidden', title: '银月', content: 'Secret forbidden text', keywords: ['银月'], mode: 'disabled' },
];

test('lexical retrieval handles Chinese, IDs, keywords and reports unconfigured providers', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  const retriever = createRetriever();
  for (const query of ['moon-city', '月城', '银月', '地点', '北方古城', 'SILVER MOON']) {
    const result = await retriever.search({ entries, query, limit: 1 });
    assert.equal(result.candidates[0].id, 'moon-city');
    assert.deepEqual(result.required, ['must']);
    assert.deepEqual(result.degraded, ['embedding_unconfigured', 'reranking_unconfigured']);
    assert.ok(result.candidates[0].reasons.length);
    assert.ok(Number.isFinite(result.candidates[0].score));
  }
  assert.deepEqual((await retriever.search({ entries, query: 'no match here', limit: 0 })).candidates, []);
});

test('embedding and rerank actually receive enabled documents and the abort signal', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  const signal = new AbortController().signal;
  let embeddingCalls = 0; let rerankCalls = 0;
  const retriever = createRetriever({
    embed: async (texts, receivedSignal) => {
      embeddingCalls++;
      assert.equal(receivedSignal, signal);
      assert.equal(texts[0], '海上来客');
      assert.equal(texts.length, 4);
      assert.ok(texts.every(text => !text.includes('Secret forbidden text')));
      return [[1, 0], [0, 1], [1, 0], [0, 0.5]];
    },
    rerank: async ({ query, documents, signal: receivedSignal }) => {
      rerankCalls++;
      assert.equal(query, '海上来客');
      assert.equal(receivedSignal, signal);
      assert.equal(documents.length, 3);
      const hero = documents.findIndex(text => text.includes('南方港口'));
      return [{ index: hero, score: 0.99 }];
    },
  });
  const result = await retriever.search({ entries, query: '海上来客', signal, limit: 1 });
  assert.equal(embeddingCalls, 1);
  assert.equal(rerankCalls, 1);
  assert.equal(result.candidates[0].id, 'hero');
  assert.ok(result.candidates[0].reasons.includes('embedding'));
  assert.ok(result.candidates[0].reasons.includes('rerank'));
  assert.deepEqual(result.degraded, []);
  assert.deepEqual(result.required, ['must']);
});

test('reranking waits for keyword and embedding fusion through either embedding entry point', async () => {
  const { createRetriever, retrievalDocument } = await import('../src/retrieval.mjs');
  const vectors = [[1, 0], [0, 1], [1, 0], [0, 0.5]], ranks = [{ index: 2, score: 0.8 }, { index: 0, score: 0.8 }];
  const documents = entries.slice(0, 3).map(entry => retrievalDocument({ keywords: [], tags: [], notes: '', ...entry }));
  const expected = {
    candidates: [
      { id: 'hero', score: 1 / 61, reasons: ['title', 'lexical', 'embedding', 'rerank'] },
      { id: 'must', score: 1 / 62, reasons: ['embedding', 'rerank'] },
      { id: 'moon-city', score: 1 / 63, reasons: ['embedding'] },
    ], required: ['must'], degraded: [],
  };
  for (const indexed of [false, true]) {
    const embedding = Promise.withResolvers(), reranking = Promise.withResolvers(), calls = [], signal = new AbortController().signal;
    const receiveEmbedding = (texts, receivedSignal) => {
      calls.push('embedding'); assert.deepEqual(texts, ['旅人', ...documents]); assert.equal(receivedSignal, signal); return embedding.promise;
    };
    const retriever = createRetriever({
      ...(indexed ? { embedEntries: input => { assert.deepEqual(input.entries.map(entry => entry.id), ['moon-city', 'hero', 'must']); return receiveEmbedding([input.query, ...input.documents], input.signal); }, embed: () => assert.fail('indexed lookup must not also call embed') } : { embed: receiveEmbedding }),
      rerank: input => { calls.push('reranking'); assert.equal(input.query, '旅人'); assert.deepEqual(input.documents, [documents[1], documents[0], documents[2]]); assert.equal(input.signal, signal); return reranking.promise; },
    });
    const pending = retriever.search({ entries, query: '旅人', signal });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['embedding']);
    embedding.resolve(vectors);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['embedding', 'reranking']);
    reranking.resolve(ranks);
    assert.deepEqual(await pending, expected);
    assert.equal(calls.length, 2);
  }
});

test('provider failures retain deterministic degradation and rerank only surviving candidates', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  const vectors = [[1, 0], [0, 1], [1, 0], [0, 0.5]];
  for (const embeddingFails of [false, true]) for (const rerankFails of [false, true]) {
    const embedding = Promise.withResolvers(); let rerankCalls = 0;
    const pending = createRetriever({ embed: () => embedding.promise, rerank: ({ documents }) => {
      rerankCalls++;
      if (rerankFails) throw new Error('private rerank failure');
      assert.equal(documents.length, embeddingFails ? 1 : 3);
      return [{ index: embeddingFails ? 0 : documents.findIndex(text => text.includes('南方港口')), score: 0.9 }];
    } }).search({ entries, query: '月城' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rerankCalls, 0);
    if (embeddingFails) embedding.reject(new Error('private embedding failure')); else embedding.resolve(vectors);
    const result = await pending;
    assert.equal(rerankCalls, 1);
    assert.deepEqual(result.degraded, [...embeddingFails ? ['embedding_failed'] : [], ...rerankFails ? ['reranking_failed'] : []]);
    assert.deepEqual(result.required, ['must']);
    assert.equal(result.candidates[0].id, rerankFails || embeddingFails ? 'moon-city' : 'hero');
    assert.equal(result.candidates.some(item => item.reasons.includes('embedding')), !embeddingFails);
    assert.equal(result.candidates.some(item => item.reasons.includes('rerank')), !rerankFails);
    assert.ok(!JSON.stringify(result).includes('private'));
  }
});

test('empty and disabled inputs start no requests while limit zero retains required IDs', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  let embeddingCalls = 0, rerankCalls = 0;
  const retriever = createRetriever({ embed: async () => { embeddingCalls++; return [[1], [1], [1], [1]]; }, rerank: async () => { rerankCalls++; return []; } });
  for (const input of [[], [entries[3]]]) assert.deepEqual(await retriever.search({ entries: input, query: '月城' }), { candidates: [], required: [], degraded: [] });
  assert.equal(embeddingCalls, 0); assert.equal(rerankCalls, 0);
  assert.deepEqual(await retriever.search({ entries, query: '月城', limit: 0 }), { candidates: [], required: ['must'], degraded: [] });
  assert.equal(embeddingCalls, 1); assert.equal(rerankCalls, 1);
});

test('cancellation stops before rerank or reaches the active rerank request', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  for (const phase of ['embedding', 'reranking']) {
    const controller = new AbortController(), active = Promise.withResolvers(), signals = [];
    const pending = createRetriever({
      embed: (_texts, signal) => { signals.push(signal); return phase === 'embedding' ? active.promise : [[1], [1], [1], [1]]; },
      rerank: ({ signal }) => { signals.push(signal); return active.promise; },
    }).search({ entries, query: '月城', signal: controller.signal });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(signals, Array(phase === 'embedding' ? 1 : 2).fill(controller.signal));
    const rejected = assert.rejects(pending, { name: 'AbortError', message: 'Retrieval aborted' });
    controller.abort();
    active.reject(new Error('private provider cancellation'));
    await rejected;
    assert.equal(signals.length, phase === 'embedding' ? 1 : 2);
  }
  const controller = new AbortController(); controller.abort();
  let calls = 0;
  await assert.rejects(createRetriever({ embed: () => { calls++; }, rerank: () => { calls++; } }).search({ entries, query: '月城', signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('no relevance candidates skip reranking without sending required or unrelated entries', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  for (const query of ['seafarer', '']) for (const embeddingFails of [false, true]) {
    let rerankCalls = 0;
    const result = await createRetriever({
      ...embeddingFails ? { embed: async () => { throw new Error('private embedding failure'); } } : {},
      rerank: async () => { rerankCalls++; return []; },
    }).search({ entries, query, limit: 1 });
    assert.equal(rerankCalls, 0);
    assert.deepEqual(result, { candidates: [], required: ['must'], degraded: [embeddingFails ? 'embedding_failed' : 'embedding_unconfigured'] });
  }
});

test('rerank shortlist is capped independently of corpus and final limit and remaps provider indices', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  const matches = Array.from({ length: 40 }, (_, index) => ({ id: `candidate-${index}`, title: `Harbor ${index}`, content: 'Matched material', mode: 'auto' }));
  const corpus = [entries[2], ...Array.from({ length: 12 }, (_, index) => ({ id: `unrelated-${index}`, title: 'Other material', content: 'Unrelated', mode: 'auto' })), ...matches, entries[3]];
  const expectedOrder = ['candidate-23', 'candidate-0', ...matches.map(entry => entry.id).filter(id => !['candidate-23', 'candidate-0'].includes(id))];
  for (const limit of [1, 35, 100]) {
    let rerankCalls = 0;
    const result = await createRetriever({ rerank: async ({ documents }) => {
      rerankCalls++;
      assert.equal(documents.length, 24);
      assert.deepEqual(documents.map(text => text.split('\n')[0]), matches.slice(0, 24).map(entry => entry.title));
      assert.ok(documents.every(text => !text.includes('Always included') && !text.includes('Unrelated') && !text.includes('Secret forbidden text')));
      return [{ index: 23, score: 0.9 }, { index: 0, score: 0.8 }];
    } }).search({ entries: corpus, query: 'harbor', limit });
    assert.equal(rerankCalls, 1);
    assert.deepEqual(result.candidates.map(item => item.id), expectedOrder.slice(0, limit));
    assert.deepEqual(result.required, ['must']);
    assert.deepEqual(result.degraded, ['embedding_unconfigured']);
    assert.ok(result.candidates.filter(item => item.reasons.includes('rerank')).every(item => ['candidate-23', 'candidate-0'].includes(item.id)));
  }
});

test('malformed embeddings degrade to lexical results without semantic success', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  for (const vectors of [[], [[1], [1], [1]], [[1, 0], [1], [1], [1]], [[1], [NaN], [1], [1]], [[1], [Infinity], [1], [1]], [[], [], [], []]]) {
    const result = await createRetriever({ embed: async () => vectors }).search({ entries, query: '月城' });
    assert.equal(result.candidates[0].id, 'moon-city');
    assert.ok(result.degraded.includes('embedding_failed'));
    assert.ok(result.candidates.every(item => !item.reasons.includes('embedding')));
  }
});

test('malformed rerank indices and scores degrade without replacing lexical rank', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  for (const ranks of [[{ index: 99, score: 1 }], [{ index: 1, score: 1 }], [{ index: -1, score: 1 }], [{ index: 0.5, score: 1 }], [{ index: 0, score: NaN }], [{ index: 0, score: 1 }, { index: 0, score: 2 }], {}]) {
    const result = await createRetriever({ rerank: async () => ranks }).search({ entries, query: '月城' });
    assert.equal(result.candidates[0].id, 'moon-city');
    assert.ok(result.degraded.includes('reranking_failed'));
  }
});

test('provider exceptions are sanitized and aborted searches reject', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  const retriever = createRetriever({ embed: async () => { throw new Error('secret api key'); }, rerank: async () => { throw new Error('provider payload'); } });
  const result = await retriever.search({ entries, query: '月城' });
  assert.deepEqual(result.degraded, ['embedding_failed', 'reranking_failed']);
  assert.ok(!JSON.stringify(result).includes('secret api key'));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(retriever.search({ entries, query: '月城', signal: controller.signal }), { name: 'AbortError' });
  const mid = new AbortController();
  await assert.rejects(createRetriever({ embed: async () => { mid.abort(); return [[1], [1], [1], [1]]; } }).search({ entries, query: 'x', signal: mid.signal }), { name: 'AbortError' });
});

test('all-disabled databases cause no provider calls and required IDs survive truncation', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  const retriever = createRetriever({ embed: async () => assert.fail('disabled embed'), rerank: async () => assert.fail('disabled rerank') });
  assert.deepEqual((await retriever.search({ entries: [entries[3]], query: 'secret' })).candidates, []);
  const result = await createRetriever().search({ entries, query: '月城', limit: 1 });
  assert.deepEqual(result.required, ['must']);
  assert.equal(result.candidates.length, 1);
});

test('HTTP adapters use explicit OpenAI-compatible endpoints, bodies and authorization', async () => {
  const { createHttpRetrieval } = await import('../src/retrieval.mjs');
  const requests = [];
  const controller = new AbortController();
  const adapters = createHttpRetrieval({
    embedding: { baseURL: 'https://retrieval.example/v1/', model: 'embedding-real', apiKey: 'test-only' },
    reranking: { baseURL: 'http://localhost:1234/v1', model: 'rerank-real' },
    fetch: async (url, options) => {
      requests.push({ url: String(url), ...options, body: JSON.parse(options.body) });
      return { ok: true, json: async () => String(url).endsWith('/embeddings') ? { data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] } : { results: [{ index: 1, relevance_score: 0.9 }] } };
    },
  });
  assert.deepEqual(await adapters.embed(['query', 'doc'], controller.signal), [[1, 0], [0, 1]]);
  assert.deepEqual(await adapters.rerank({ query: 'query', documents: ['one', 'two'], signal: controller.signal }), [{ index: 1, score: 0.9 }]);
  assert.deepEqual(requests.map(x => x.url), ['https://retrieval.example/v1/embeddings', 'http://localhost:1234/v1/rerank']);
  assert.deepEqual(requests[0].body, { model: 'embedding-real', input: ['query', 'doc'] });
  assert.equal(requests[0].headers.Authorization, 'Bearer test-only');
  assert.equal(requests[0].signal, controller.signal);
  assert.deepEqual(requests[1].body, { model: 'rerank-real', query: 'query', documents: ['one', 'two'], top_n: 2 });
  assert.equal(requests[1].headers.Authorization, undefined);
});

test('HTTP adapters do not infer endpoints or call anything when unconfigured', async () => {
  const { createHttpRetrieval } = await import('../src/retrieval.mjs');
  assert.deepEqual(createHttpRetrieval({ fetch: () => assert.fail('unconfigured fetch') }), {});
  for (const config of [{ model: 'https://fake.example/model' }, { baseURL: 'file:///etc/secret', model: 'x' }, { baseURL: 'ftp://host', model: 'x' }, { baseURL: 'https://user:password@host', model: 'x' }, { baseURL: 'https://host', model: '' }]) assert.throws(() => createHttpRetrieval({ embedding: config }), { code: 'INVALID_RETRIEVAL_CONFIG' });
});

test('HTTP malformed responses and failures expose no keys or provider payload', async () => {
  const { createHttpRetrieval } = await import('../src/retrieval.mjs');
  const config = { baseURL: 'https://retrieval.example', model: 'x', apiKey: 'sensitive-key' };
  for (const response of [{ ok: false, json: async () => ({ error: 'sensitive-key' }) }, { ok: true, json: async () => ({ data: [{ embedding: [NaN] }] }) }, { ok: true, json: async () => ({ data: [] }) }, { ok: true, json: async () => { throw new Error('sensitive-key'); } }]) {
    const adapter = createHttpRetrieval({ embedding: config, fetch: async () => response });
    await assert.rejects(adapter.embed(['x']), error => error.code === 'RETRIEVAL_PROVIDER_ERROR' && !String(error).includes('sensitive-key'));
  }
  const adapter = createHttpRetrieval({ reranking: config, fetch: async () => ({ ok: true, json: async () => ({ results: [{ index: 8, relevance_score: 0.8 }] }) }) });
  await assert.rejects(adapter.rerank({ query: 'x', documents: ['one'] }), { code: 'RETRIEVAL_PROVIDER_ERROR' });
});

test('HTTP abort signal is forwarded and abort errors stay sanitized', async () => {
  const { createHttpRetrieval } = await import('../src/retrieval.mjs');
  const controller = new AbortController();
  const { embed } = createHttpRetrieval({ embedding: { baseURL: 'https://example.com', model: 'x' }, fetch: async (_url, { signal }) => { assert.equal(signal, controller.signal); controller.abort(); throw new Error('private provider content'); } });
  await assert.rejects(embed(['one'], controller.signal), { name: 'AbortError', message: 'Retrieval aborted' });
});

const batchedTexts = Array.from({ length: 65 }, (_, index) => String(index));

test('HTTP embedding respects the 32-item limit and keeps input order across reversed replies', { timeout: 10000 }, async t => {
  const { createHttpRetrieval } = await import('../src/retrieval.mjs');
  const calls = [], completed = [];
  const second = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { input } = JSON.parse(body);
    const start = Number(input[0]);
    calls.push([start, input.length]);
    if (input.length > 32) { response.writeHead(400).end(); return; }
    if (start === 0) await second.promise;
    const data = input.map((text, index) => ({ index, embedding: [Number(text), 1] })).reverse();
    completed.push(start);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data }));
    if (start === 32) second.resolve();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    second.resolve();
    return new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  });
  const config = { baseURL: `http://127.0.0.1:${server.address().port}/v1`, model: 'local-test-only' };
  const { embed } = createHttpRetrieval({ embedding: config });
  assert.deepEqual(await embed(batchedTexts), batchedTexts.map(text => [Number(text), 1]));
  assert.deepEqual(calls.sort(([a], [b]) => a - b), [[0, 32], [32, 32], [64, 1]]);
  assert.deepEqual(completed, [32, 0, 64]);
});

test('HTTP embedding rejects a dimension mismatch before sending the remaining batch', async () => {
  const { createHttpRetrieval } = await import('../src/retrieval.mjs');
  const calls = [];
  const { embed } = createHttpRetrieval({
    embedding: { baseURL: 'https://retrieval.example', model: 'fixture' },
    fetch: async (_url, { body }) => {
      const { input } = JSON.parse(body);
      calls.push(input[0]);
      const embedding = input[0] === '0' ? [1, 2] : [1];
      return { ok: true, json: async () => ({ data: input.map(() => ({ embedding })) }) };
    },
  });
  await assert.rejects(embed(batchedTexts), { code: 'RETRIEVAL_PROVIDER_ERROR', status: 502 });
  assert.deepEqual(calls, ['0', '32']);
});

test('HTTP embedding stops after a batch error or caller cancellation', { timeout: 10000 }, async () => {
  const { createHttpRetrieval } = await import('../src/retrieval.mjs');
  for (const fail of [true, false]) {
    const controller = new AbortController();
    const calls = [];
    const started = Promise.withResolvers();
    const { embed } = createHttpRetrieval({
      embedding: { baseURL: 'https://retrieval.example', model: 'fixture' },
      fetch: async (_url, { signal }) => {
        calls.push(signal);
        if (calls.length === 2) {
          started.resolve();
          if (fail) return { ok: false };
        }
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    });
    const pending = embed(batchedTexts, controller.signal);
    const expected = fail ? { code: 'RETRIEVAL_PROVIDER_ERROR', status: 502 } : { name: 'AbortError', message: 'Retrieval aborted' };
    const rejected = assert.rejects(pending, expected);
    await started.promise;
    if (!fail) controller.abort();
    await rejected;
    assert.equal(calls.length, 2);
    assert.ok(calls.every(signal => signal.aborted));
  }
});

test('cosine similarity ranks enabled vectors with deterministic ties and no lexical match', async () => {
  const { createRetriever } = await import('../src/retrieval.mjs');
  const result = await createRetriever({ embed: async () => [[1e308, 1e308], [-1, -1], [1, 1], [1, 1]] }).search({ entries, query: 'unrelated semantic phrase' });
  assert.deepEqual(result.candidates.map(item => item.id), ['hero', 'must', 'moon-city']);
  assert.ok(result.candidates.every(item => Number.isFinite(item.score)));
});

test('HTTP adapters make real local HTTP embedding and reranking requests', async t => {
  const { createHttpRetrieval, createRetriever } = await import('../src/retrieval.mjs');
  const calls = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    calls.push({ url: request.url, ...parsed });
    response.setHeader('content-type', 'application/json');
    if (request.url === '/v1/embeddings') response.end(JSON.stringify({ data: parsed.input.map((_text, index) => ({ index, embedding: index === 2 ? [1, 0] : [0, 1] })) }));
    else response.end(JSON.stringify({ results: [{ index: parsed.documents.findIndex(text => text.includes('南方港口')), relevance_score: 0.9 }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  const config = { baseURL: `http://127.0.0.1:${server.address().port}/v1`, model: 'local-test-only' };
  const result = await createRetriever(createHttpRetrieval({ embedding: config, reranking: config })).search({ entries, query: 'visitor', limit: 1 });
  assert.equal(result.candidates[0].id, 'hero');
  assert.deepEqual(result.degraded, []);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/v1/embeddings');
  assert.equal(calls[1].url, '/v1/rerank');
  assert.ok(calls[1].documents[2].includes('南方港口'));
  assert.ok(calls[0].input.every(text => !text.includes('Secret forbidden text')));
});
