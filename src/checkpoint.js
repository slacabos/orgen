import { createHash } from 'node:crypto';
import { link, lstat, mkdtemp, open, readFile, rename, rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export async function openCheckpoint(path, { resume, fingerprint, paths }) {
  const lockPath = `${path}.lock`;
  const lock = await open(lockPath, 'wx').catch((error) => {
    if (error.code === 'EEXIST') throw new Error(`Batch checkpoint is locked: ${lockPath}`);
    throw error;
  });
  async function close() {
    try {
      await lock.close();
    } finally {
      await unlink(lockPath);
    }
  }

  let state = { version: 1, fingerprint, paths, records: paths.map(() => null), knownCostUsd: 0 };
  async function persist(create = false) {
    const folder = await mkdtemp(join(dirname(path), '.orgen-checkpoint-'));
    const temp = join(folder, 'checkpoint');
    try {
      const file = await open(temp, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify(state) + '\n');
        await file.sync();
      } finally {
        await file.close();
      }
      if (create) await link(temp, path);
      else await rename(temp, path);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  try {
    await lock.writeFile(`${process.pid}\n`);
    if (resume) {
      const text = await readFile(path, 'utf8');
      try {
        state = JSON.parse(text);
      } catch {
        throw new Error(`Invalid batch checkpoint: ${path}`);
      }
      if (state?.version !== 1 || state.fingerprint !== fingerprint ||
          !Array.isArray(state.paths) || state.paths.length !== paths.length ||
          !state.paths.every((savedPath) => typeof savedPath === 'string') ||
          !Array.isArray(state.records) || state.records.length !== paths.length ||
          !Number.isFinite(state.knownCostUsd)) {
        throw new Error('Batch checkpoint does not match this manifest, working directory, or generation options.');
      }
    } else {
      await persist(true).catch((error) => {
        if (error.code === 'EEXIST') throw new Error(`Batch checkpoint already exists: ${path}. Use --resume.`);
        throw error;
      });
    }
  } catch (error) {
    await close();
    throw error;
  }

  return {
    paths: state.paths,
    get knownCostUsd() { return state.knownCostUsd; },
    close,
    async savedResult(offset) {
      const record = state.records[offset];
      if (!record?.digest) return;
      try {
        const path = record.result.path;
        if ((await lstat(path)).isFile() && digest(await readFile(path)) === record.digest) return record.result;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    },
    async record(result, { bytes, newCost = result.costUsd } = {}) {
      state.records[result.index - 1] = { result, digest: bytes && digest(bytes) };
      state.knownCostUsd = Number((state.knownCostUsd + (newCost ?? 0)).toPrecision(15));
      await persist();
    },
  };
}
