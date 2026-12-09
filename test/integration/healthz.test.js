import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAppServer, parsePort } from '../../src/server/index.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG_PATH = path.join(ROOT_DIR, 'governor.config.json');

const appsToClean = [];

afterEach(async () => {
  while (appsToClean.length > 0) {
    const app = appsToClean.pop();
    await app.stop();
  }
});

describe('server foundation & /healthz', () => {
  it('serves GET /healthz returning 200 {"status":"ok"} and handles clean shutdown', async () => {
    const app = createAppServer({
      configPath: CONFIG_PATH,
      host: '127.0.0.1',
      port: 0,
      log: () => {}
    });
    appsToClean.push(app);

    const { port } = await app.start();
    assert.ok(port > 0);

    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /application\/json/);
    const text = await res.text();
    assert.equal(text, '{"status":"ok"}');

    const headRes = await fetch(`http://127.0.0.1:${port}/healthz`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);

    await app.stop();
    // Calling stop() a second time is idempotent.
    await app.stop();
  });

  it('returns OpenAI-style error JSON for unsupported methods and unknown routes', async () => {
    const app = createAppServer({
      configPath: CONFIG_PATH,
      host: '127.0.0.1',
      port: 0,
      log: () => {}
    });
    appsToClean.push(app);

    const { port } = await app.start();

    const postHealth = await fetch(`http://127.0.0.1:${port}/healthz`, { method: 'POST' });
    assert.equal(postHealth.status, 405);
    const postBody = await postHealth.json();
    assert.equal(postBody.error.type, 'budget_governor_error');
    assert.equal(postBody.error.code, 'METHOD_NOT_ALLOWED');

    const notFound = await fetch(`http://127.0.0.1:${port}/does-not-exist`);
    assert.equal(notFound.status, 404);
    const nfBody = await notFound.json();
    assert.equal(nfBody.error.type, 'budget_governor_error');
    assert.equal(nfBody.error.code, 'NOT_FOUND');
  });

  it('fails startup cleanly when config file is invalid or missing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-test-'));
    const badConfigPath = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(badConfigPath, JSON.stringify({ maxUsdPerRun: -1 }), 'utf8');

    try {
      assert.throws(
        () => createAppServer({ configPath: badConfigPath, port: 0, log: () => {} }),
        /Invalid config/
      );
      assert.throws(
        () => createAppServer({ configPath: path.join(tmpDir, 'missing.json'), port: 0, log: () => {} }),
        /Failed to read config/
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates PORT parsing boundaries', () => {
    assert.equal(parsePort(undefined), 3000);
    assert.equal(parsePort(''), 3000);
    assert.equal(parsePort('8080'), 8080);
    assert.equal(parsePort('0'), 0);
    assert.throws(() => parsePort('abc'), /Invalid PORT/);
    assert.throws(() => parsePort('70000'), /Invalid PORT/);
    assert.throws(() => parsePort('-1'), /Invalid PORT/);
  });

  it('boots via CLI entrypoint with --env-file-if-exists and serves /healthz', async () => {
    const child = spawn(
      process.execPath,
      ['--env-file-if-exists=.env', 'src/server/index.js'],
      {
        cwd: ROOT_DIR,
        env: { ...process.env, PORT: '0', MOCK_UPSTREAM: 'true' },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );

    try {
      const started = await new Promise((resolve, reject) => {
        let buffer = '';
        let errOutput = '';
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for server startup. stderr=${errOutput}`));
        }, 5000);

        child.stderr.on('data', (chunk) => {
          errOutput += chunk.toString();
        });

        child.stdout.on('data', (chunk) => {
          buffer += chunk.toString();
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const parsed = JSON.parse(line);
            if (parsed.event === 'server.started') {
              clearTimeout(timer);
              resolve(parsed);
              return;
            }
          }
        });

        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Process exited early with code ${code}. stderr=${errOutput}`));
        });
      });

      assert.ok(Number.isInteger(started.port) && started.port > 0);
      const res = await fetch(`http://127.0.0.1:${started.port}/healthz`);
      assert.equal(res.status, 200);
      assert.deepStrictEqual(await res.json(), { status: 'ok' });
    } finally {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.killed) {
          child.once('exit', resolve);
          setTimeout(resolve, 1000).unref();
        } else {
          resolve();
        }
      });
    }
  });
});
