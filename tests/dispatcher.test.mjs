import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MODEL_PROTOCOLS,
  ModelDispatcher,
  isNoiseMessage,
  filterNoiseMessages,
} from '../lib/index.js';
import { canonicalizeContractKey, parseModelOutput } from '../lib/dispatcher/dispatcher.js';

/** Responses 协议的最小合法响应体（协议层解析用）。 */
function responsesPayload(text, tokens = 10) {
  return {
    id: 'resp_test',
    object: 'response',
    status: 'completed',
    output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: tokens },
  };
}

test('DISPATCH-01: 噪声消息清洗机制', () => {
  assert.equal(isNoiseMessage(''), true);
  assert.equal(isNoiseMessage('   '), true);
  assert.equal(isNoiseMessage('[CQ:face,id=123]'), true);
  assert.equal(isNoiseMessage('签到'), true);
  assert.equal(isNoiseMessage('+1'), true);
  assert.equal(isNoiseMessage('确实'), true);
  assert.equal(isNoiseMessage('哈哈哈哈哈'), true);

  // 正常观点不应被过滤
  assert.equal(isNoiseMessage('我认为这个方案在分布式场景下会导致一致性问题'), false);
  assert.equal(isNoiseMessage('对比 Redis 与 RocksDB 的性能差异，我们需要考虑内存水位'), false);

  const raw = [
    { id: '1', channelId: 'c', userId: 'u1', userName: 'A', content: '打卡', timestamp: 1 },
    { id: '2', channelId: 'c', userId: 'u2', userName: 'B', content: '我认为 Rust 所有权模型是核心优势', timestamp: 2 },
    { id: '3', channelId: 'c', userId: 'u3', userName: 'C', content: '+1', timestamp: 3 },
    { id: '4', channelId: 'c', userId: 'u1', userName: 'A', content: '但 Rust 编译期开销和心智负担也是事实', timestamp: 4 },
  ];

  const filtered = filterNoiseMessages(raw);
  assert.equal(filtered.length, 2);
  assert.equal(filtered[0].content.includes('Rust 所有权'), true);
  assert.equal(filtered[1].content.includes('心智负担'), true);
});

test('DISPATCH-02: 调度器解析与 Mock 模型应答提炼', async () => {
  const mockContent = JSON.stringify({
            shouldDiscard: false,
            title: 'Rust 与 Go 后端工程选型之辩',
            summary: '群友深入讨论了高并发服务在 Rust 与 Go 之间的权衡取舍。',
            background: '讨论源于某项目由 Go 重构为 Rust 后的性能复盘。',
            status: 'verified',
            tags: ['Rust', 'Golang', '架构选型'],
            participants: ['群友A', '群友B', '群友C'],
            debateMatrix: [
              {
                viewpoint: '网络 IO 密集型服务 Go 已经足够优秀，DX 远胜 Rust',
                proponents: ['群友A'],
                opponents: ['群友B'],
                arguments: ['GC 停顿已经优化到亚毫秒级', '开发效率与生态组件成熟'],
                counterArguments: ['极端高并发下堆内存占用偏高'],
              },
              {
                viewpoint: '零成本抽象与强生命周期检查消除了长尾故障',
                proponents: ['群友B'],
                opponents: ['群友C'],
                arguments: ['无 GC 带来极致稳定的 P99 延迟表现'],
              },
            ],
            consensus: ['业务快速迭代优先 Go，核心基建与极限吞吐场景优先 Rust'],
            openQuestions: ['在小团队中培养 Rust 工程师的学习曲线成本'],
            keyQuotes: [
              { author: '群友B', quote: '编译器的严格是对生产环境最大的善意。' },
            ],
            discardReason: null,
            qualityScore: 0.86,
            // 历史遗留字段：模型若仍返回，调度器必须忽略且不透传
            parameterFeedback: { burstMultiplier: 2.8, quiescenceSeconds: 240 },
  });
  const mockApiResponse = responsesPayload(mockContent, 1540);

  // 注入 Mock fetch
  const mockFetch = async (url, init) => {
    return {
      ok: true,
      status: 200,
      json: async () => mockApiResponse,
      text: async () => JSON.stringify(mockApiResponse),
    };
  };

  const dispatcher = new ModelDispatcher(
    {
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
    },
    { fetch: mockFetch }
  );

  const mockSession = {
    sessionId: 'session-rust-go',
    channelId: 'qq-group-tech',
    startTime: 1700000000000,
    endTime: 1700000600000,
    messages: [
      { id: 'm1', channelId: 'c', userId: 'u1', userName: 'A', content: 'Go GC 停顿已经很低了', timestamp: 1 },
      { id: 'm2', channelId: 'c', userId: 'u2', userName: 'B', content: '编译器的严格是对生产环境最大的善意。', timestamp: 2 },
    ],
    peakRate: 15.0,
    triggerReason: '突发',
  };

  const result = await dispatcher.dispatch(mockSession);

  assert.equal(result.success, true);
  assert.ok(result.entry);
  assert.equal(result.entry.title, 'Rust 与 Go 后端工程选型之辩');
  assert.equal(result.entry.debateMatrix.length, 2);
  assert.deepEqual(result.entry.debateMatrix[0].opponents, ['群友B']);
  assert.deepEqual(result.entry.debateMatrix[1].opponents, ['群友C']);
  assert.equal(result.entry.debateMatrix[1].counterArguments, undefined);
  // 模型名单与会话事实合并去重，保证发言人完整
  assert.deepEqual(result.entry.participants, ['群友A', '群友B', '群友C', 'A', 'B']);
  assert.equal(result.entry.metadata.participantCount, 5);
  assert.equal(result.entry.keyQuotes[0].author, '群友B');
  assert.equal(result.qualityScore, 0.86);
  assert.equal(result.discardReason, null);
  assert.equal('parameterFeedback' in result, false, '历史字段必须被忽略且不再透传');
  assert.equal('failureReason' in result, false);
});

test('DISPATCH-03: Markdown 降级解析保留参与者与反驳方名单', async () => {
  const { parseMarkdownAnalysis, buildWikiEntry } = await import('../lib/index.js');

  const markdown = [
    '## 摘要',
    '群友围绕 Rust 与 Go 的工程权衡展开讨论。',
    '## 参与者',
    '- 群友A、群友B',
    '- Yellow D',
    '## 观点碰撞矩阵',
    '### 观点一：Rust 更适合核心基建',
    '- 支持者：群友A',
    '- 质疑者：Yellow D',
    '- 论据：无 GC 带来稳定的尾延迟表现',
    '- 反驳：编译期成本与团队学习曲线偏高',
    '## 知识密度评分',
    '0.72',
    '## 舍弃归因',
    '- 不适用',
  ].join('\n');

  const payload = parseMarkdownAnalysis(markdown);
  assert.ok(payload, 'Markdown 结构必须被识别');
  assert.equal(payload.qualityScore, 0.72, 'Markdown 降级也要读出知识密度评分');
  assert.equal('parameterFeedback' in payload, false);
  assert.deepEqual(payload.participants, ['群友A', '群友B', 'Yellow D']);
  assert.equal(payload.debateMatrix.length, 1);
  assert.deepEqual(payload.debateMatrix[0].opponents, ['Yellow D']);
  assert.deepEqual(payload.debateMatrix[0].counterArguments, ['编译期成本与团队学习曲线偏高']);

  const entry = buildWikiEntry(payload, {
    session: {
      sessionId: 's-md',
      channelId: 'qq-group-tech',
      startTime: 0,
      endTime: 60_000,
      messages: [
        { id: '1', channelId: 'c', userId: 'u1', userName: '群友A', content: 'Rust 尾延迟更稳', timestamp: 1 },
      ],
      peakRate: 4,
      triggerReason: '突发',
    },
    now: Date.UTC(2026, 9, 25, 12, 0, 0),
  });
  assert.ok(entry);
  assert.equal(entry.debateMatrix[0].opponents[0], 'Yellow D');
  assert.deepEqual(entry.participants, ['群友A', '群友B', 'Yellow D']);
});

test('DISPATCH-04: standalone 响应协议 json_object / structured / text 与自动降级', async () => {
  const session = {
    sessionId: 's-format',
    channelId: 'qq-group-tech',
    startTime: 0,
    endTime: 60_000,
    messages: [
      { id: '1', channelId: 'c', userId: 'u1', userName: 'A', content: '我认为结构化输出更稳定', timestamp: 1 },
      { id: '2', channelId: 'c', userId: 'u2', userName: 'B', content: '但兼容端点未必支持 json_schema', timestamp: 2 },
    ],
    peakRate: 3,
    triggerReason: '突发',
  };

  const payload = {
    shouldDiscard: false,
    title: '结构化响应协议之辩',
    summary: '群友讨论了 JSON 模式与结构化输出的兼容性。',
    participants: ['A', 'B'],
  };

  const urls = [];
  const makeFetch = (bodies) => async (url, init) => {
    urls.push(url);
    bodies.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      json: async () => responsesPayload(JSON.stringify(payload), 10),
      text: async () => '',
    };
  };

  const jsonBodies = [];
  const jsonDispatcher = new ModelDispatcher(
    { provider: 'standalone', apiKey: 'k', model: 'gpt-4o-mini', responseFormat: 'json_object' },
    { fetch: makeFetch(jsonBodies) },
  );
  assert.equal((await jsonDispatcher.dispatch(session)).success, true);
  assert.match(urls[0], /\/responses$/u, '默认协议必须是 OpenAI Responses');
  assert.deepEqual(jsonBodies[0].text, { format: { type: 'json_object' } });
  assert.equal('response_format' in jsonBodies[0], false, 'Responses 不得发送 chat 的 response_format');
  assert.equal('max_tokens' in jsonBodies[0], false, 'Responses 使用 max_output_tokens');
  assert.equal(jsonBodies[0].max_output_tokens, jsonDispatcher.maxTokens);
  assert.equal(jsonBodies[0].stream, true, 'Responses 必须走流式');
  assert.equal(jsonBodies[0].prompt_cache_key, 'patchouli-knowledge');
  assert.equal(typeof jsonBodies[0].instructions, 'string');
  assert.equal(jsonBodies[0].input[0].role, 'user');

  const structuredBodies = [];
  const structuredDispatcher = new ModelDispatcher(
    { provider: 'standalone', apiKey: 'k', model: 'gpt-4o-mini', responseFormat: 'structured' },
    { fetch: makeFetch(structuredBodies) },
  );
  assert.equal((await structuredDispatcher.dispatch(session)).success, true);
  const structuredFormat = structuredBodies[0].text.format;
  assert.equal(structuredFormat.type, 'json_schema');
  assert.equal(structuredFormat.name, 'patchouli_wiki_entry');
  assert.equal(structuredFormat.strict, true);
  assert.ok(structuredFormat.schema.required.includes('participants'));
  assert.ok(structuredFormat.schema.required.includes('qualityScore'));
  assert.equal(structuredFormat.schema.required.includes('parameterFeedback'), false);
  assert.equal(structuredFormat.schema.properties.parameterFeedback, undefined);
  assert.equal(structuredFormat.schema.properties.qualityScore.minimum, 0);
  assert.equal(structuredFormat.schema.properties.qualityScore.maximum, 1);
  assert.deepEqual(structuredFormat.schema.properties.discardReason.enum, [
    'NOISE_SPAM',
    'LOW_DENSITY',
    'FRAGMENTED',
    null,
  ]);
  assert.ok(structuredFormat.schema.properties.debateMatrix.items.required.includes('opponents'));

  const textBodies = [];
  const textDispatcher = new ModelDispatcher(
    { provider: 'standalone', apiKey: 'k', model: 'gpt-4o-mini', responseFormat: 'text' },
    { fetch: makeFetch(textBodies) },
  );
  assert.equal((await textDispatcher.dispatch(session)).success, true);
  assert.equal('text' in textBodies[0], false, 'text 格式不应声明 text.format');

  // 端点拒绝 text.format 时自动降级为纯文本重试
  const downgradeBodies = [];
  let call = 0;
  const downgradeFetch = async (_url, init) => {
    downgradeBodies.push(JSON.parse(init.body));
    call += 1;
    if (call === 1) {
      return { ok: false, status: 400, json: async () => ({}), text: async () => 'text.format is not supported' };
    }
    return {
      ok: true,
      status: 200,
      json: async () => responsesPayload(JSON.stringify(payload), 10),
      text: async () => '',
    };
  };
  const downgradeDispatcher = new ModelDispatcher(
    { provider: 'standalone', apiKey: 'k', model: 'gpt-4o-mini', responseFormat: 'json_object' },
    { fetch: downgradeFetch },
  );
  const result = await downgradeDispatcher.dispatch(session);
  assert.equal(result.success, true);
  assert.equal(downgradeBodies.length, 2);
  assert.equal('text' in downgradeBodies[1], false);

  // 可插拔：显式选择 chat-completions 时回到旧协议
  const chatUrls = [];
  const chatBodies = [];
  const chatDispatcher = new ModelDispatcher(
    { provider: 'standalone', apiKey: 'k', model: 'gpt-4o-mini', protocol: 'chat-completions', responseFormat: 'json_object' },
    {
      fetch: async (url, init) => {
        chatUrls.push(url);
        chatBodies.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { role: 'assistant', content: JSON.stringify(payload) }, finish_reason: 'stop' }],
            usage: { total_tokens: 10 },
          }),
          text: async () => '',
        };
      },
    },
  );
  assert.equal((await chatDispatcher.dispatch(session)).success, true);
  assert.match(chatUrls[0], /\/chat\/completions$/u);
  assert.deepEqual(chatBodies[0].response_format, { type: 'json_object' });
  assert.ok(Array.isArray(chatBodies[0].messages));
  assert.equal(chatDispatcher.protocolId, 'chat-completions');
});

test('PROTOCOL-01: 未知协议 id 回退 responses，不阻断调度', async () => {
  const dispatcher = new ModelDispatcher(
    { provider: 'standalone', apiKey: 'k', model: 'gpt-4o-mini', protocol: 'future-rpc' },
    {
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => responsesPayload('{"title":"fallback"}'),
        text: async () => '',
      }),
      logger: { warn: () => undefined },
    },
  );
  assert.equal(dispatcher.protocolId, 'responses');
  assert.match(dispatcher.chatUrl, /\/responses$/u);
});

test('PROTOCOL-02: Responses SSE 流式解析（delta 累加 + completed usage + 缓存命中）', async () => {
  const encoder = new TextEncoder();
  const events = [
    'event: response.created\r\ndata: {"type":"response.created","response":{"id":"r1"}}\r\n\r\n',
    'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"{\\"title\\":"}\r\n\r\n',
    'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"\\"流式\\"}"}\r\n\r\n',
    'event: response.completed\r\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"{\\"title\\":\\"流式\\"}"}]}],"usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120,"input_tokens_details":{"cached_tokens":80}}}}\r\n\r\n',
    'data: [DONE]\r\n\r\n',
  ];
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of events) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const completion = await MODEL_PROTOCOLS.responses.read({
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body,
  });
  assert.equal(completion.text, '{"title":"流式"}');
  assert.equal(completion.tokensUsed, 120);
  assert.equal(completion.cachedTokens, 80);
  assert.equal(completion.finishReason, undefined);
});

test('PROTOCOL-03: 只有 delta、completed 不含 output 时仍可还原正文与 usage', async () => {
  const encoder = new TextEncoder();
  const events = [
    'data: {"type":"response.output_text.delta","delta":"{\\"a\\":"}\n\n',
    'data: {"type":"response.output_text.delta","delta":"1}"}\n\n',
    'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12,"input_tokens_details":{"cached_tokens":8}}}}\n\n',
  ];
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of events) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const completion = await MODEL_PROTOCOLS.responses.read({
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body,
  });
  assert.equal(completion.text, '{"a":1}');
  assert.equal(completion.tokensUsed, 12);
  assert.equal(completion.cachedTokens, 8);
});

test('PROTOCOL-04: 流式失败事件变成不可重试的协议错误', async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          'data: {"type":"response.failed","response":{"error":{"message":"upstream rejected"}}}\n\n',
        ),
      );
      controller.close();
    },
  });
  await assert.rejects(
    () =>
      MODEL_PROTOCOLS.responses.read({
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body,
      }),
    /upstream rejected/u,
  );
});

test('DISPATCH-05: 自评信号归一化、舍弃路径与运行时失败可区分', async () => {
  const { normalizeDiscardReason, normalizeQualityScore } = await import('../lib/index.js');

  assert.equal(normalizeDiscardReason('复读刷屏发癫'), 'NOISE_SPAM');
  assert.equal(normalizeDiscardReason('全场都是无意义噪声'), 'NOISE_SPAM');
  assert.equal(normalizeDiscardReason('话题刚起就被打断，碎片化'), 'FRAGMENTED');
  assert.equal(normalizeDiscardReason('日常闲聊，知识密度太低'), 'LOW_DENSITY');
  assert.equal(normalizeDiscardReason(undefined), 'LOW_DENSITY');
  assert.equal(normalizeQualityScore('0.82'), 0.82);
  assert.equal(normalizeQualityScore(85), 0.85);
  assert.equal(normalizeQualityScore(1.4), 1, '越界评分夹到 1');
  assert.equal(normalizeQualityScore(-0.3), 0, '负分夹到 0');
  assert.equal(normalizeQualityScore('无评分'), undefined);

  const session = {
    sessionId: 's-eval',
    channelId: 'qq-group-tech',
    startTime: 0,
    endTime: 60_000,
    messages: [
      { id: '1', channelId: 'c', userId: 'u1', userName: 'A', content: '这场讨论没有形成任何论据', timestamp: 1 },
      { id: '2', channelId: 'c', userId: 'u2', userName: 'B', content: '只是随便聊聊今天的天气', timestamp: 2 },
    ],
    peakRate: 3,
    triggerReason: '突发',
  };

  const makeDispatcher = (payload) =>
    new ModelDispatcher(
      { provider: 'standalone', apiKey: 'k', model: 'gpt-4o-mini' },
      {
        fetch: async () => ({
          ok: true,
          status: 200,
          json: async () => responsesPayload(JSON.stringify(payload), 7),
          text: async () => '',
        }),
      },
    );

  const discarded = await makeDispatcher({
    shouldDiscard: true,
    discardReason: '话题碎片化，被打断太早',
    qualityScore: 0.1,
  }).dispatch(session);
  assert.equal(discarded.success, false);
  assert.equal(discarded.discardReason, 'FRAGMENTED');
  assert.equal(discarded.qualityScore, 0.1);
  assert.equal('failureReason' in discarded, false, '模型舍弃不是运行时失败');
  assert.equal(discarded.tokensUsed, 7);

  const empty = await makeDispatcher({}).dispatch({ ...session, messages: [] });
  assert.equal(empty.success, false);
  assert.equal(empty.discardReason, null);
  assert.equal(empty.qualityScore, 0);
  assert.ok(empty.failureReason.includes('会话为空'));

  const failing = new ModelDispatcher(
    { provider: 'standalone', apiKey: 'k', model: 'gpt-4o-mini' },
    {
      fetch: async () => ({
        ok: false,
        status: 401,
        json: async () => ({}),
        text: async () => 'unauthorized',
      }),
    },
  );
  const failed = await failing.dispatch(session);
  assert.equal(failed.success, false);
  assert.equal(failed.discardReason, null);
  assert.equal(failed.qualityScore, 0);
  assert.ok(failed.failureReason.startsWith('模型调度失败'));
});

test('DISPATCH-06: Prompt 矩阵彻底移除参数反馈并声明自评契约', async () => {
  const {
    MODEL_OUTPUT_JSON_SCHEMA,
    MODEL_OUTPUT_SKELETON,
    PATCHOULI_SYSTEM_PROMPT: fullPrompt,
    PATCHOULI_SYSTEM_PROMPT_CONCISE: concisePrompt,
    TOPIC_CURATOR_SYSTEM_PROMPT: topicPrompt,
  } = await import('../lib/index.js');

  for (const prompt of [fullPrompt, concisePrompt]) {
    assert.equal(prompt.includes('parameterFeedback'), false, '参数反馈字段必须彻底移除');
    assert.equal(prompt.includes('cadenceReview'), false, '节奏观察长文本一并移除');
    assert.equal(prompt.includes('minBurstRate'), false, '不得向模型暴露物理门限');
    assert.equal(prompt.includes('burstMultiplier'), false, '不得向模型暴露触发倍率');
    assert.ok(prompt.includes('qualityScore'));
    assert.ok(prompt.includes('NOISE_SPAM'));
    assert.ok(prompt.includes('LOW_DENSITY'));
    assert.ok(prompt.includes('FRAGMENTED'));
  }

  // 署名双链契约：脱敏按 `[[昵称]]` 做字典精确替换，裸名只能吃兼容层。
  // 精简预设与主题提示词都必须显式要求双链写法，否则这两条路径会退回裸名。
  for (const prompt of [concisePrompt, topicPrompt]) {
    assert.ok(prompt.includes('[['), '提示词必须给出 `[[昵称]]` 双链写法');
    assert.ok(prompt.includes('双链'), '提示词必须显式声明双链契约');
  }
  assert.ok(fullPrompt.includes('双链'));

  assert.equal(MODEL_OUTPUT_SKELETON.includes('parameterFeedback'), false);
  assert.ok(MODEL_OUTPUT_SKELETON.includes('"qualityScore": 0.86'));
  assert.ok(MODEL_OUTPUT_SKELETON.includes('"discardReason": null'));
  assert.ok(MODEL_OUTPUT_JSON_SCHEMA.required.includes('qualityScore'));
  assert.equal(MODEL_OUTPUT_JSON_SCHEMA.properties.parameterFeedback, undefined);
  assert.deepEqual(MODEL_OUTPUT_JSON_SCHEMA.properties.discardReason.enum, [
    'NOISE_SPAM',
    'LOW_DENSITY',
    'FRAGMENTED',
    null,
  ]);
});

test('PROTOCOL-05: 流式读取超时归类为可重试传输失败，而不是「响应不可解析」', async () => {
  const dispatcher = new ModelDispatcher(
    { provider: 'standalone', apiKey: 'k', model: 'gpt-4o-mini', maxRetries: 0 },
    {
      timeoutMs: 1_000,
      fetch: async (_url, init) => {
        const body = new ReadableStream({
          start(controller) {
            init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
          },
        });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'text/event-stream' }),
          body,
        };
      },
    },
  );
  const result = await dispatcher.dispatch({
    sessionId: 's-timeout',
    channelId: 'g',
    startTime: 0,
    endTime: 60_000,
    messages: [
      { id: '1', channelId: 'g', userId: 'u1', userName: '甲', content: '这个问题需要很长的推理过程才能得出结论。', timestamp: 1 },
      { id: '2', channelId: 'g', userId: 'u2', userName: '乙', content: '我同意，但也要考虑超时后的重试成本。', timestamp: 2 },
    ],
    peakRate: 8,
    triggerReason: '超时测试',
  });
  assert.equal(result.success, false);
  assert.match(result.failureReason ?? '', /超时/u);
  assert.doesNotMatch(result.failureReason ?? '', /无法解析/u);
});

test('DISPATCH-07: provider 二值归一化与通道语义（历史值兼容）', async () => {
  const { normalizeDispatcherProvider } = await import('../lib/index.js');

  assert.equal(normalizeDispatcherProvider('custom'), 'custom');
  assert.equal(normalizeDispatcherProvider('standalone'), 'custom', '旧 standalone → custom');
  assert.equal(normalizeDispatcherProvider('chatluna'), 'chatluna');
  assert.equal(normalizeDispatcherProvider('auto'), 'chatluna', '旧 auto → chatluna（回退语义保留）');
  assert.equal(normalizeDispatcherProvider(undefined), 'chatluna');
  assert.equal(normalizeDispatcherProvider('future-provider'), 'chatluna', '未知值一律 chatluna');

  let invoked = 0;
  const chatlunaOk = async () => {
    invoked += 1;
    return { content: 'OK', tokensUsed: 1 };
  };
  const responsesFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => responsesPayload('{"title":"通道语义"}', 3),
    text: async () => '',
  });

  // custom 即使注入了 ChatLuna 也绝不走 ChatLuna
  const custom = new ModelDispatcher(
    { provider: 'custom', apiKey: 'k', model: 'gpt-4o-mini' },
    { fetch: responsesFetch, chatluna: chatlunaOk },
  );
  assert.equal(custom.route, 'standalone');
  assert.equal(custom.protocolId, 'responses');
  const customProbe = await custom.probe();
  assert.equal(customProbe.ok, true);
  assert.equal(customProbe.protocol, 'responses');
  assert.equal(invoked, 0, 'custom 通道从不触碰 ChatLuna');

  // 旧值 auto：优先 ChatLuna，异常时回退自定义端点（需显式模型）
  const auto = new ModelDispatcher(
    { provider: 'auto', apiKey: 'k', model: 'gpt-4o-mini' },
    {
      fetch: responsesFetch,
      chatluna: async () => {
        invoked += 1;
        throw new Error('chatluna down');
      },
      logger: { warn: () => undefined },
    },
  );
  assert.equal(auto.route, 'chatluna');
  const autoProbe = await auto.probe();
  assert.equal(autoProbe.ok, true, 'ChatLuna 异常后回退自定义端点');
  assert.match(autoProbe.content ?? '', /通道语义/u);
  assert.equal(autoProbe.protocol, 'responses');
  assert.equal(invoked, 1);

  // 旧值 standalone：只走自定义端点
  const standalone = new ModelDispatcher(
    { provider: 'standalone', apiKey: 'k', model: 'gpt-4o-mini' },
    { fetch: responsesFetch, chatluna: chatlunaOk },
  );
  assert.equal(standalone.route, 'standalone');
  assert.equal((await standalone.probe()).ok, true);
  assert.equal(invoked, 1, 'standalone 不触碰 ChatLuna');
});

test('DISPATCH-08: 历史配置 + auto 协议探测（Gemini 端点自动用原生协议）', async () => {
  const calls = [];
  const dispatcher = new ModelDispatcher(
    {
      provider: 'standalone',
      apiKey: 'k',
      model: 'gemini-2.5-flash',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    },
    {
      fetch: async (url) => {
        calls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: '{"title":"旧配置也能探到 Gemini"}' }] }, finishReason: 'STOP' }],
            usageMetadata: { totalTokenCount: 9 },
          }),
          text: async () => '',
        };
      },
    },
  );

  assert.equal(dispatcher.protocolId, 'gemini', '未发请求前主候选即 gemini');
  assert.match(dispatcher.chatUrl, /:generateContent$/u);

  const probe = await dispatcher.probe();
  assert.equal(probe.ok, true);
  assert.equal(probe.protocol, 'gemini');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/v1beta\/models\/gemini-2\.5-flash:generateContent$/u);
});

/* ------------------------------------------------------------------ *
 * 契约韧性：键名畸变归一化 + 强化提示词重试
 *
 * 线上实测（long.moyuu.cc / gemini-4-hydrogen）：模型把契约键名写成 leet
 * （`sh0vldD1sc4rd` / `qv4l1tySc0r3`）并把 u 写成 v（`st4tvs` / `c0ns3nsvs`）。
 * JSON 合法但字段全读不到，整轮被判「无知识要素」，模型本意的 LOW_DENSITY 舍弃被浪费。
 * ------------------------------------------------------------------ */

/** 实测抓到的畸形输出（原样保留大小写与 leet 写法）。 */
const LEET_PAYLOAD = {
  sh0vldD1sc4rd: true,
  d1sc4rdR34s0n: 'LOW_DENSITY',
  qv4l1tySc0r3: 0.25,
  title: '',
  svmm4ry: '',
  b4ckgr0nd: '',
  n4rr4t1v3: '',
  st4tvs: 'open',
  tags: [],
  p4rt1c1p4nts: [],
  d3b4t3M4tr1x: [],
  c0ns3nsvs: [],
  '0p3nQv3st10ns': [],
  gl0ss4ry: [],
  k3yQv0t3s: [],
};

const LEET_SESSION = {
  sessionId: 'session-leet',
  channelId: 'qq-group',
  startTime: 1794893571534,
  endTime: 1794894258024,
  messages: [
    { id: 'm1', channelId: 'qq-group', userId: 'u1', userName: 'A', content: '我今天起床找不到眼镜', timestamp: 1 },
    { id: 'm2', channelId: 'qq-group', userId: 'u2', userName: 'B', content: '现在还没找到，翻遍了书桌', timestamp: 2 },
  ],
  peakRate: 14,
  triggerReason: '突发',
};

function okFetch(text, calls) {
  return async (url, init) => {
    if (calls) calls.push({ url: String(url), body: init?.body === undefined ? undefined : String(init.body) });
    const payload = responsesPayload(text, 120);
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  };
}

test('DISPATCH-09: leet / 同形替换的键名在解析入口被归一化，契约照常读取', async () => {
  const parsed = parseModelOutput('```json\n' + JSON.stringify(LEET_PAYLOAD) + '\n```');
  assert.equal(parsed.source, 'json');
  assert.equal(parsed.payload.shouldDiscard, true);
  assert.equal(parsed.payload.discardReason, 'LOW_DENSITY');
  assert.equal(parsed.payload.qualityScore, 0.25);
  assert.equal(parsed.payload.status, 'open');
  for (const key of ['summary', 'background', 'narrative', 'participants', 'debateMatrix', 'consensus', 'openQuestions', 'glossary', 'keyQuotes']) {
    assert.ok(key in parsed.payload, `归一化后缺少 ${key}`);
  }
  // 未知名不得被猜测成契约字段
  assert.equal(canonicalizeContractKey('xyzzyKeyword'), undefined);
  assert.equal(canonicalizeContractKey('foo'), undefined);

  // 端到端：畸形输出应当收敛为「模型明确舍弃」，而不是「无知识要素」的运行时失败
  const calls = [];
  const dispatcher = new ModelDispatcher(
    { apiKey: 'k', model: 'm', contractRetries: 0 },
    { fetch: okFetch(JSON.stringify(LEET_PAYLOAD), calls) },
  );
  const result = await dispatcher.dispatch(LEET_SESSION);
  assert.equal(result.success, false);
  assert.equal(result.discardReason, 'LOW_DENSITY');
  assert.equal(result.qualityScore, 0.25);
  assert.equal(result.failureReason, undefined, '不得再被记为运行时失败');
  assert.equal(calls.length, 1, '归一化成功时不应触发契约重试');
});

test('DISPATCH-10: 嵌套条目键名同样归一化（矩阵 / 名词注 / 引语）', async () => {
  const nested = {
    shouldDiscard: false,
    qualityScore: 0.8,
    title: '内存水位与淘汰策略',
    svmm4ry: '讨论了缓存淘汰策略在高水位下的取舍。',
    n4rr4t1v3: '先是有人提出 LRU 的退化，然后转向 LFU 与 ARC。',
    st4tvs: 'tentative',
    d3b4t3M4tr1x: [
      {
        v13wp01nt: 'LRU 在高基数下退化明显',
        pr0p0n3nts: ['甲'],
        '4rgum3nts': ['命中率抖动'],
        '0pp0n3nts': ['乙'],
      },
    ],
    gl0ss4ry: [{ t3rm: 'ARC', n0t3: 'Adaptive Replacement Cache' }],
    k3yQv0t3s: [{ '4uth0r': '甲', qu0t3: '淘汰策略决定了一半的延迟下限。' }],
  };
  const parsed = parseModelOutput(JSON.stringify(nested));
  assert.equal(parsed.source, 'json');
  assert.equal(parsed.payload.debateMatrix[0].viewpoint, 'LRU 在高基数下退化明显');
  assert.deepEqual(parsed.payload.debateMatrix[0].proponents, ['甲']);
  assert.deepEqual(parsed.payload.debateMatrix[0].arguments, ['命中率抖动']);
  assert.deepEqual(parsed.payload.debateMatrix[0].opponents, ['乙']);
  assert.equal(parsed.payload.glossary[0].term, 'ARC');
  assert.equal(parsed.payload.keyQuotes[0].author, '甲');
});

test('DISPATCH-11: 契约未通过时以强化提示词重试一次，成功后记录重试次数', async () => {
  const calls = [];
  const bodies = [];
  const good = JSON.stringify({
    shouldDiscard: false,
    qualityScore: 0.9,
    title: 'Rust 与 Go 的后端选型',
    summary: '两派就编译期严格与开发效率展开争论。',
    narrative: '一方强调零成本抽象，另一方强调交付速度。',
    status: 'tentative',
    debateMatrix: [{ viewpoint: '零成本抽象值得', proponents: ['甲'], arguments: ['P99 稳定'] }],
    consensus: ['核心基建优先 Rust'],
    openQuestions: [],
    keyQuotes: [],
    participants: ['甲', '乙'],
    tags: ['Rust'],
  });
  let round = 0;
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    bodies.push(String(init?.body ?? ''));
    round += 1;
    const text = round === 1 ? '这段讨论很有价值，我要把它整理成一个词条。' : good;
    const payload = responsesPayload(text, 100);
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  };

  const dispatcher = new ModelDispatcher({ apiKey: 'k', model: 'm', contractRetries: 1 }, { fetch: fetchImpl });
  const result = await dispatcher.dispatch(LEET_SESSION);

  assert.equal(result.success, true);
  assert.equal(result.contractRetries, 1);
  assert.equal(calls.length, 2);
  const repairBody = bodies[1];
  assert.ok(repairBody.includes('契约校验未通过'), '重试必须明确告知上一次未通过');
  assert.ok(repairBody.includes('shouldDiscard, discardReason'), '重试必须重申逐字符字段名');
  assert.ok(repairBody.includes('这段讨论很有价值'), '重试必须回灌上一次原始输出');
  assert.ok(!repairBody.includes('sh0vldD1sc4rd'), '不得把归一化后的键名当成模型原文回灌');
});

test('DISPATCH-12: 重试耗尽后仍失败则返回失败并记录重试次数；contractRetries=0 只调用一次', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    const payload = responsesPayload('不是 JSON，也不是 Markdown 知识结构。', 10);
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  };

  const retrying = new ModelDispatcher({ apiKey: 'k', model: 'm', contractRetries: 2 }, { fetch: fetchImpl });
  const exhausted = await retrying.dispatch(LEET_SESSION);
  assert.equal(exhausted.success, false);
  assert.equal(exhausted.contractRetries, 2);
  assert.match(exhausted.failureReason, /既非合法 JSON/u);
  assert.equal(calls.length, 3, '首次 + 2 次重试');

  calls.length = 0;
  const once = new ModelDispatcher({ apiKey: 'k', model: 'm', contractRetries: 0 }, { fetch: fetchImpl });
  const single = await once.dispatch(LEET_SESSION);
  assert.equal(single.success, false);
  assert.equal(single.contractRetries, undefined);
  assert.equal(calls.length, 1, 'contractRetries=0 必须只调用一次');
});
