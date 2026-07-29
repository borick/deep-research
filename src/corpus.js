/**
 * Offline mode: research a local folder instead of the web.
 *
 * This is the seam where CORTEX plugs in later — swap this loader for a query
 * against the shared index and the rest of the pipeline is unchanged.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chunkText, extractReadable } from './fetch.js';

const TEXT_EXT = new Set(['.md', '.markdown', '.txt', '.rst', '.org', '.json', '.csv', '.log']);
const HTML_EXT = new Set(['.html', '.htm', '.xhtml']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '__pycache__', '.venv']);
const MAX_FILE_BYTES = 2_000_000;

export async function loadCorpus(dir, cfg, logger) {
  const root = path.resolve(dir);
  const info = await stat(root).catch(() => null);
  if (!info) throw new Error(`corpus directory not found: ${root}`);
  if (!info.isDirectory()) throw new Error(`not a directory: ${root}`);

  const files = [];
  await walk(root, files, 0);
  logger.debug(`corpus: ${files.length} candidate file(s)`);

  const docs = [];
  for (const file of files) {
    if (docs.length >= cfg.maxSources) {
      logger.warn(`corpus truncated at maxSources=${cfg.maxSources}; ${files.length} files matched`);
      break;
    }
    try {
      const raw = await readFile(file, 'utf8');
      const ext = path.extname(file).toLowerCase();
      const text = HTML_EXT.has(ext) ? extractReadable(raw).text : raw;
      if (text.trim().length < cfg.minChunkChars) continue;

      const chunks = chunkText(text, cfg).map((t, index) => ({ text: t, index }));
      if (!chunks.length) continue;

      docs.push({
        url: pathToFileURL(file).href,
        title: path.relative(root, file).replace(/\\/g, '/'),
        text,
        chunks,
      });
    } catch (err) {
      logger.debug(`corpus skip ${file}: ${err.message}`);
    }
  }
  return docs;
}

async function walk(dir, out, depth) {
  if (depth > 8) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      await walk(full, out, depth + 1);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!TEXT_EXT.has(ext) && !HTML_EXT.has(ext)) continue;
      const info = await stat(full).catch(() => null);
      if (!info || info.size > MAX_FILE_BYTES) continue;
      out.push(full);
    }
  }
}
