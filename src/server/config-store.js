import fs from 'node:fs';
import path from 'node:path';
import { validateConfig } from '../governor/config.js';

const WATCH_DEBOUNCE_MS = 200;

/**
 * Load, BOM-strip, parse, and validate a governor config JSON file synchronously.
 * @param {string} configPath
 * @returns {object}
 */
export function loadAndValidateConfigFile(configPath) {
  const resolvedPath = path.resolve(process.cwd(), configPath);
  let rawText;
  try {
    rawText = fs.readFileSync(resolvedPath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read config at "${resolvedPath}": ${err.message}`);
  }

  const cleanText = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;

  let parsed;
  try {
    parsed = JSON.parse(cleanText);
  } catch (err) {
    throw new Error(`Invalid JSON in config at "${resolvedPath}": ${err.message}`);
  }

  const result = validateConfig(parsed);
  if (!result.ok) {
    throw new Error(`Invalid config at "${resolvedPath}": ${result.errors.join('; ')}`);
  }

  return result.config;
}

/**
 * Manage startup loading and debounced hot-reloading of `governor.config.json`.
 */
export function createConfigStore({
  configPath,
  governor,
  events,
  debounceMs = WATCH_DEBOUNCE_MS,
  log = () => {}
}) {
  const resolvedPath = path.resolve(process.cwd(), configPath);
  const watchDir = path.dirname(resolvedPath);
  const targetFile = path.basename(resolvedPath);

  let watcher = null;
  let debounceTimer = null;
  let closed = false;

  function reloadNow() {
    if (closed) return { ok: false, errors: ['Config store closed'] };

    let rawText;
    try {
      rawText = fs.readFileSync(resolvedPath, 'utf8');
    } catch (err) {
      const errors = [`Failed to read config: ${err.message}`];
      events?.emit({ type: 'config.rejected', errors });
      log('error', 'config.rejected', { errors });
      return { ok: false, errors };
    }

    const cleanText = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;

    let parsed;
    try {
      parsed = JSON.parse(cleanText);
    } catch (err) {
      const errors = [`Invalid JSON: ${err.message}`];
      events?.emit({ type: 'config.rejected', errors });
      log('error', 'config.rejected', { errors });
      return { ok: false, errors };
    }

    const validation = validateConfig(parsed);
    if (!validation.ok) {
      events?.emit({ type: 'config.rejected', errors: validation.errors });
      log('error', 'config.rejected', { errors: validation.errors });
      return { ok: false, errors: validation.errors };
    }

    governor.updateConfig(validation.config);
    events?.emit({ type: 'config.reloaded', config: validation.config });
    log('info', 'config.reloaded', { defaultModel: validation.config.defaultModel });
    return { ok: true, config: validation.config };
  }

  function scheduleReload() {
    if (closed) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      reloadNow();
    }, debounceMs);
    debounceTimer.unref();
  }

  function startWatching() {
    if (watcher !== null || closed) return;
    watcher = fs.watch(watchDir, (_eventType, filename) => {
      if (filename && filename !== targetFile) {
        return;
      }
      scheduleReload();
    });
    watcher.unref?.();
    watcher.on('error', (err) => {
      log('error', 'config.watch_error', { reason: err.message });
    });
  }

  function close() {
    closed = true;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (watcher !== null) {
      watcher.close();
      watcher = null;
    }
  }

  return {
    resolvedPath,
    startWatching,
    reloadNow,
    close
  };
}
