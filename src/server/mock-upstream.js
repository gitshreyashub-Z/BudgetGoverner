import http from 'node:http';
import { estimatePromptTokens } from '../governor/tokens.js';

function delay(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeDeterministicContent(tokenCount) {
  const tokens = Number.isInteger(tokenCount) && tokenCount > 0 ? tokenCount : 12;
  const targetChars = tokens * 4;
  const seed = 'BudgetGovernorMockTokenStream-';
  let text = '';
  while (text.length < targetChars) {
    text += seed;
  }
  return text.slice(0, targetChars);
}

/**
 * Create a deterministic built-in OpenAI-compatible mock upstream server ($0, zero network).
 */
export function createMockUpstream({ defaultModels = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-4-hydrogen', 'mock-model'] } = {}) {
  let boundPort = 0;

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;

    if (req.method === 'GET' && (pathname === '/models' || pathname === '/v1/models')) {
      const payload = JSON.stringify({
        object: 'list',
        data: defaultModels.map((id) => ({
          id,
          object: 'model',
          created: 0,
          owned_by: 'budget-governor-mock'
        }))
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload)
      });
      res.end(payload);
      return;
    }

    if (
      req.method === 'POST' &&
      (pathname === '/chat/completions' || pathname === '/v1/chat/completions')
    ) {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }

      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        const errPayload = JSON.stringify({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(errPayload);
        return;
      }

      const abortController = new AbortController();
      req.once('close', () => abortController.abort());

      const latencyMs = Number(
        req.headers['x-mock-latency-ms'] ?? body.mock_latency_ms ?? 0
      );
      if (Number.isFinite(latencyMs) && latencyMs > 0) {
        await delay(Math.min(latencyMs, 30_000), abortController.signal);
        if (abortController.signal.aborted) {
          if (!res.writableEnded) res.destroy();
          return;
        }
      }

      const forcedStatus = Number(req.headers['x-mock-status'] ?? body.mock_status ?? 200);
      if (forcedStatus >= 300 && forcedStatus < 400) {
        const location =
          String(req.headers['x-mock-redirect'] || 'http://169.254.169.254/latest/meta-data/');
        res.writeHead(forcedStatus, { Location: location });
        res.end();
        return;
      }
      if (forcedStatus >= 400) {
        const errJson = JSON.stringify({
          error: {
            message: `Mock upstream injected status ${forcedStatus}`,
            type: 'mock_upstream_error',
            code: forcedStatus === 401 ? 'invalid_api_key' : 'mock_error'
          }
        });
        res.writeHead(forcedStatus, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(errJson)
        });
        res.end(errJson);
        return;
      }

      const model = typeof body.model === 'string' && body.model ? body.model : 'mock-model';
      const promptTokens = estimatePromptTokens(body.messages);
      const requestedCompletion = Number(
        req.headers['x-mock-completion-tokens'] ?? body.mock_completion_tokens ?? 16
      );
      const completionTokens =
        Number.isFinite(requestedCompletion) && requestedCompletion >= 0
          ? Math.trunc(requestedCompletion)
          : 16;

      const omitUsage =
        String(req.headers['x-mock-omit-usage'] ?? body.mock_omit_usage ?? 'false') === 'true';
      const splitChunks =
        String(req.headers['x-mock-split-chunks'] ?? body.mock_split_chunks ?? 'false') === 'true';
      const contentText = makeDeterministicContent(completionTokens);

      if (body.stream === true) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });

        const chunkCount = Math.max(1, Math.min(8, Math.ceil(contentText.length / 32)));
        const sliceSize = Math.ceil(contentText.length / chunkCount);

        for (let i = 0; i < chunkCount; i += 1) {
          if (abortController.signal.aborted) {
            if (!res.writableEnded) res.destroy();
            return;
          }
          const part = contentText.slice(i * sliceSize, (i + 1) * sliceSize);
          const frame = `data: ${JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion.chunk',
            model,
            choices: [{ index: 0, delta: { content: part }, finish_reason: null }]
          })}\n\n`;

          if (splitChunks) {
            const mid = Math.max(1, Math.floor(frame.length / 2));
            res.write(frame.slice(0, mid));
            res.write(frame.slice(mid));
          } else {
            res.write(frame);
          }

          const chunkDelayMs = Number(
            req.headers['x-mock-chunk-delay-ms'] ?? body.mock_chunk_delay_ms ?? 0
          );
          if (Number.isFinite(chunkDelayMs) && chunkDelayMs > 0) {
            await delay(Math.min(chunkDelayMs, 5000), abortController.signal);
          }
        }

        const finishFrame = `data: ${JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
        })}\n\n`;
        res.write(finishFrame);

        if (body.stream_options?.include_usage === true && !omitUsage) {
          const usageFrame = `data: ${JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion.chunk',
            model,
            choices: [],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens
            }
          })}\n\n`;
          if (splitChunks) {
            const mid = Math.floor(usageFrame.length / 2);
            res.write(usageFrame.slice(0, mid));
            res.write(usageFrame.slice(mid));
          } else {
            res.write(usageFrame);
          }
        }

        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      const responseObj = {
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: contentText },
            finish_reason: 'stop'
          }
        ]
      };
      if (!omitUsage) {
        responseObj.usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens
        };
      }

      const json = JSON.stringify(responseObj);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(json)
      });
      res.end(json);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not found', type: 'invalid_request_error' } }));
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  function start() {
    if (boundPort > 0) {
      return Promise.resolve({ port: boundPort, url: `http://127.0.0.1:${boundPort}` });
    }
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        boundPort = typeof addr === 'object' && addr !== null ? addr.port : 0;
        resolve({ port: boundPort, url: `http://127.0.0.1:${boundPort}` });
      });
    });
  }

  function stop() {
    return new Promise((resolve) => {
      if (!server.listening) {
        boundPort = 0;
        resolve();
        return;
      }
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      server.close(() => {
        boundPort = 0;
        resolve();
      });
    });
  }

  function getUrl() {
    return boundPort > 0 ? `http://127.0.0.1:${boundPort}` : null;
  }

  return { server, start, stop, getUrl };
}
