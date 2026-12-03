import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { digest, openCheckpoint } from './checkpoint.js';
import { createClient, validateImageOptions, validateTimeout } from './client.js';
import { imageOutputExtensions, mediaExtensions, referenceImageType } from './media.js';
import { createCredentialStore } from './windows-credentials.js';

const commonOptions = {
  help: { type: 'boolean', short: 'h' },
  output: { type: 'string', short: 'o' },
  json: { type: 'boolean' },
  'prompt-file': { type: 'string' },
  batch: { type: 'string' },
  checkpoint: { type: 'string' },
  resume: { type: 'boolean' },
  timeout: { type: 'string' },
};
const usd = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 20,
});
const help = {
  main: `Usage: orgen <command> [options]

  image    Generate one image from text
  music    Generate an MP3 from text
  auth     Manage the saved OpenRouter API key

Run orgen <command> --help for options.`,
  image: `Usage: orgen image ("<prompt>" | --prompt-file <path> | --batch <path>) [options]

  -o, --output <path>    Destination for one image (default: generated name in current directory)
  --prompt-file <path>   Read the prompt from a UTF-8 file
  --batch <path>         Generate one image per job in a JSON manifest
  --checkpoint <path>    Save batch progress and reported costs
  --resume               Resume the batch from --checkpoint
  --timeout <seconds>    Limit each OpenRouter request (default: 180)
  --json                 Print path, model, and cost as JSON
  --reference <path>     Guide generation with a PNG, JPEG, or WebP image
  --model <id>           OpenRouter image model (default: bytedance-seed/seedream-5-5)
  --aspect-ratio <ratio>  Aspect ratio, for example 16:9
  --resolution <tier>    1K, 1.5K, 2K, or 4K (4K requires a compatible --model)
  --background <mode>    auto, opaque, or transparent (PNG)
  -h, --help             Show command help`,
  music: `Usage: orgen music ("<prompt>" | --prompt-file <path> | --batch <path>) [options]

  -o, --output <path>    Destination for one MP3 (default: generated name in current directory)
  --prompt-file <path>   Read the prompt from a UTF-8 file
  --batch <path>         Generate one track per job in a JSON manifest
  --checkpoint <path>    Save batch progress and reported costs
  --resume               Resume the batch from --checkpoint
  --timeout <seconds>    Limit each OpenRouter request (default: 180)
  --json                 Print path, model, and cost as JSON
  --full                 Generate a full track (default: 30-second clip)
  -h, --help             Show command help`,
  auth: `Usage: orgen auth <set|clear|status>

  set     Save or replace the OpenRouter API key in Windows Credential Manager
  clear   Remove the saved key
  status  Show which credential source orgen would use`,
};
const generationOptions = {
  image: {
    ...commonOptions,
    model: { type: 'string' },
    'aspect-ratio': { type: 'string' },
    resolution: { type: 'string' },
    background: { type: 'string' },
    reference: { type: 'string' },
  },
  music: { ...commonOptions, full: { type: 'boolean' } },
};

async function readPrompt(positionals, promptFile) {
  if (promptFile !== undefined) {
    if (positionals.length) throw new Error('Use either a text prompt or --prompt-file.');
    if (typeof promptFile !== 'string' || !promptFile.trim()) {
      throw new Error('Provide a prompt file path.');
    }
    const prompt = (await readFile(promptFile, 'utf8')).replace(/^\uFEFF/, '');
    if (!prompt.trim()) throw new Error('The prompt file is empty.');
    return prompt;
  }

  const [prompt] = positionals;
  if (positionals.length !== 1 || typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('Provide exactly one quoted text prompt or use --prompt-file.');
  }
  return prompt;
}

async function readBatch(path, command, background) {
  if (!path.trim()) throw new Error('Provide a manifest path with --batch.');
  const text = await readFile(path, 'utf8');
  let entries;
  try {
    entries = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('The batch manifest must contain valid JSON.');
  }
  if (!Array.isArray(entries) || !entries.length) {
    throw new Error('The batch manifest must be a nonempty JSON array.');
  }

  const jobs = [];
  for (const [offset, entry] of entries.entries()) {
    try {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          Object.keys(entry).some((key) => !['prompt', 'promptFile', 'output'].includes(key))) {
        throw new Error('Use a job object with prompt or promptFile and an optional output.');
      }
      const prompt = await readPrompt(Object.hasOwn(entry, 'prompt') ? [entry.prompt] : [], entry.promptFile);
      jobs.push(prepareJob(command, prompt, entry.output, background));
    } catch (error) {
      throw new Error(`Batch job ${offset + 1}: ${error.message}`);
    }
  }
  return jobs;
}

async function promptForKey(input, output) {
  if (!input.isTTY) throw new Error('Run orgen auth set in an interactive terminal.');
  const muted = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const readline = createInterface({ input, output: muted, terminal: true });
  const controller = new AbortController();
  readline.once('SIGINT', () => controller.abort());
  readline.once('close', () => controller.abort());
  output.write('OpenRouter API key: ');
  try {
    return (await readline.question('', { signal: controller.signal })).trim();
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Key setup cancelled.');
    throw error;
  } finally {
    readline.close();
    output.write('\n');
  }
}

function pathForMedia(path, mediaType) {
  const allowed = mediaExtensions(mediaType);
  const extension = extname(path);
  if (extension && !allowed.includes(extension.toLowerCase())) {
    throw new Error(`Output extension ${extension} does not match ${mediaType}. Use ${allowed.join(' or ')}.`);
  }
  return extension ? path : path + allowed[0];
}

function prepareJob(command, prompt, output, background) {
  if (output !== undefined &&
      (typeof output !== 'string' || !output.trim() || /[\\/]$/.test(output))) {
    throw new Error('Provide a valid output file path.');
  }
  const explicitPath = output === undefined ? null : resolve(output);
  const path = explicitPath ?? resolve(`${command}-${randomUUID()}`);
  return { prompt, path, explicitPath, candidates: outputCandidates(path, command, background) };
}

function outputCandidates(path, command, background) {
  if (command === 'music') {
    return [pathForMedia(path, 'audio/mpeg')];
  }
  if (background === 'transparent') return [pathForMedia(path, 'image/png')];
  const extension = extname(path);
  if (!extension) return imageOutputExtensions.map(([suffix]) => path + suffix);
  if (!imageOutputExtensions.some((suffixes) => suffixes.includes(extension.toLowerCase()))) {
    throw new Error(`Unsupported image output extension ${extension}. Use ${imageOutputExtensions.flat().join(', ')}.`);
  }
  return [path];
}

async function checkOutputAvailable(paths) {
  for (const path of paths) {
    try {
      await lstat(path);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw new Error(`Output already exists: ${path}`);
  }
}

async function saveOutput(path, bytes) {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true });
  const tempDir = await mkdtemp(join(parent, '.orgen-'));
  try {
    const tempFile = join(tempDir, 'asset');
    await writeFile(tempFile, bytes);
    // Linking a completed file installs it atomically and fails if the destination exists.
    await link(tempFile, path);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Output already exists: ${path}`);
    throw error;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function resolveCredential(env, credentials) {
  const override = env.OPENROUTER_API_KEY?.trim();
  if (override) return { key: override, source: 'OPENROUTER_API_KEY' };
  const stored = (await credentials.get())?.trim();
  if (stored) return { key: stored, source: 'Windows Credential Manager' };
  throw new Error('OpenRouter API key missing. Run orgen auth set or set OPENROUTER_API_KEY.');
}

function formatCost(costUsd) {
  return costUsd === null ? 'unavailable' : usd.format(costUsd);
}

async function generateAsset(job, generate, recordCost) {
  const { bytes, mediaType, model, costUsd } = await generate(job.prompt);
  recordCost(costUsd);
  const path = pathForMedia(job.path, mediaType);
  return { bytes, result: { path, model, costUsd } };
}

function jobFailure(index, error, costUsd) {
  const result = { index, error: error.message, costUsd };
  for (const key of ['code', 'status', 'retryAfter']) {
    if (error[key] !== undefined) result[key] = error[key];
  }
  return result;
}

function retryHint(retryAfter) {
  return retryAfter ? ` Retry-After: ${retryAfter}.` : '';
}

async function runBatch(jobs, generate, { json, output, errorOutput, checkpoint, signal }) {
  const results = [];
  let failures = 0;
  for (const [offset, job] of jobs.entries()) {
    if (signal?.aborted) break;
    const index = offset + 1;
    const saved = await checkpoint?.savedResult(offset);
    if (saved) {
      results.push(saved);
      if (!json) output.write(saved.path + '\n');
      continue;
    }

    let costUsd = null;
    let result;
    let asset;
    try {
      await checkOutputAvailable(job.candidates);
      asset = await generateAsset(job, generate, (cost) => {
        costUsd = cost;
        if (!json) errorOutput.write(`Job ${index} cost: ${formatCost(cost)}\n`);
      });
      result = { index, ...asset.result };
    } catch (error) {
      result = jobFailure(index, error, costUsd);
    }

    // Record the expected bytes before installing the file so resume can verify an interrupted save.
    await checkpoint?.record(result, { bytes: asset?.bytes });
    if (asset) {
      try {
        await saveOutput(result.path, asset.bytes);
      } catch (error) {
        result = jobFailure(index, error, costUsd);
        await checkpoint?.record(result, { newCost: null });
      }
    }
    results.push(result);
    if (result.error !== undefined) {
      failures += 1;
      if (!json) errorOutput.write(`Job ${index}: ${result.error}${retryHint(result.retryAfter)}\n`);
    } else if (!json) {
      output.write(result.path + '\n');
    }
  }
  // Remove floating-point addition noise before displaying the USD subtotal.
  const knownCostUsd = checkpoint?.knownCostUsd ??
    Number(results.reduce((sum, result) => sum + (result.costUsd ?? 0), 0).toPrecision(15));
  if (json) {
    output.write(JSON.stringify({ results, knownCostUsd }) + '\n');
  } else {
    errorOutput.write(`Batch: ${results.length - failures} saved, ${failures} failed. Known cost: ${usd.format(knownCostUsd)}.\n`);
  }
  if (signal?.aborted) return 130;
  return failures ? 1 : 0;
}

export async function run(argv, {
  env = process.env,
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  credentials = createCredentialStore(),
  fetchImpl,
  signal,
  readKey = () => promptForKey(input, errorOutput),
} = {}) {
  const [command, ...args] = argv;
  try {
    if (!command || ['-h', '--help'].includes(command)) {
      output.write(help.main + '\n');
      return 0;
    }
    if (command === 'auth') {
      if (!args.length || (args.length === 1 && ['-h', '--help'].includes(args[0]))) {
        output.write(help.auth + '\n');
      } else if (args.length === 1 && args[0] === 'set') {
        const key = await readKey();
        if (!key || /[^!-~]/.test(key)) throw new Error('Enter a nonempty OpenRouter key without spaces.');
        await credentials.set(key);
        output.write('OpenRouter API key saved.\n');
      } else if (args.length === 1 && args[0] === 'clear') {
        await credentials.clear();
        output.write('Saved OpenRouter API key removed.\n');
      } else if (args.length === 1 && args[0] === 'status') {
        const { source } = await resolveCredential(env, credentials);
        output.write(`OpenRouter API key source: ${source}\n`);
      } else {
        throw new Error('Use orgen auth set, clear, or status.');
      }
      return 0;
    }
    if (!Object.hasOwn(generationOptions, command)) {
      throw new Error('Unknown command. Run orgen --help.');
    }

    const { values, positionals } = parseArgs({
      args, options: generationOptions[command], allowPositionals: true,
    });
    if (values.help) {
      output.write(help[command] + '\n');
      return 0;
    }
    const batch = values.batch !== undefined;
    if (batch && (positionals.length || values['prompt-file'] !== undefined || values.output !== undefined)) {
      throw new Error('Use --batch by itself for prompts and output paths. Set them in the manifest.');
    }
    const checkpointOption = values.checkpoint;
    if (checkpointOption !== undefined && (!batch || !checkpointOption.trim())) {
      throw new Error('Provide a checkpoint path with --checkpoint and --batch.');
    }
    if (values.resume && checkpointOption === undefined) {
      throw new Error('Use --resume with --batch and --checkpoint <path>.');
    }
    let timeoutMs;
    if (values.timeout !== undefined) {
      if (!/^\d+$/.test(values.timeout)) throw new Error('Provide --timeout as a positive whole number of seconds.');
      timeoutMs = Number(values.timeout) * 1000;
      validateTimeout(timeoutMs);
    }

    const imageOptions = {
      model: values.model,
      resolution: values.resolution,
      aspectRatio: values['aspect-ratio'],
      background: values.background,
    };
    if (command === 'image') {
      validateImageOptions(imageOptions);
      if (values.reference !== undefined) {
        if (!values.reference.trim()) throw new Error('Provide a file path with --reference.');
        imageOptions.referenceImage = await readFile(values.reference);
        referenceImageType(imageOptions.referenceImage);
      }
    }

    let jobs;
    if (batch) {
      jobs = await readBatch(values.batch, command, values.background);
    } else {
      const prompt = await readPrompt(positionals, values['prompt-file']);
      const job = prepareJob(command, prompt, values.output, values.background);
      await checkOutputAvailable(job.candidates);
      jobs = [job];
    }
    let client;
    async function getClient() {
      const { key } = await resolveCredential(env, credentials);
      return createClient({ apiKey: key, fetchImpl, timeoutMs });
    }
    if (checkpointOption === undefined) {
      client = getClient();
      await client;
    }
    async function generate(prompt) {
      const api = await (client ??= getClient());
      return command === 'image'
        ? api.generateImage({ prompt, ...imageOptions, signal })
        : api.generateMusic({ prompt, full: values.full, signal });
    }

    if (batch) {
      let checkpoint;
      if (checkpointOption !== undefined) {
        const checkpointPath = resolve(checkpointOption);
        const pathKey = (path) => process.platform === 'win32' ? path.toLowerCase() : path;
        const reserved = new Set([pathKey(checkpointPath), pathKey(`${checkpointPath}.lock`)]);
        if (jobs.some(({ candidates }) => candidates.some((path) => reserved.has(pathKey(path))))) {
          throw new Error('The batch checkpoint and its lock must use paths separate from all job outputs.');
        }
        const { referenceImage, ...options } = imageOptions;
        const fingerprint = digest(JSON.stringify({
          command, cwd: resolve(), full: Boolean(values.full), options,
          reference: referenceImage && digest(referenceImage),
          jobs: jobs.map(({ prompt, explicitPath }) => ({ prompt, explicitPath })),
        }));
        checkpoint = await openCheckpoint(checkpointPath, {
          resume: values.resume, fingerprint, paths: jobs.map(({ path }) => path),
        });
      }
      try {
        if (checkpoint) {
          jobs = jobs.map((job, offset) => {
            const path = checkpoint.paths[offset];
            return { ...job, path, candidates: outputCandidates(path, command, values.background) };
          });
        }
        return await runBatch(jobs, generate, { json: values.json, output, errorOutput, checkpoint, signal });
      } finally {
        await checkpoint?.close();
      }
    }

    const { result, bytes } = await generateAsset(jobs[0], generate, (cost) => {
      if (!values.json) errorOutput.write(`Cost: ${formatCost(cost)}\n`);
    });
    await saveOutput(result.path, bytes);
    output.write((values.json ? JSON.stringify(result) : result.path) + '\n');
    return 0;
  } catch (error) {
    errorOutput.write(`orgen: ${error.message}${retryHint(error.retryAfter)}\n`);
    return signal?.aborted ? 130 : 1;
  }
}
