#!/usr/bin/env node
// MCP server for the parametric 3D models site: lets an AI agent look up models
// and settings, render STL/3MF files and make share links.
//
// It runs on the user's own computer over stdio. Models, libraries, the OpenSCAD
// WebAssembly build and the shared code in js/ come from the site and are cached,
// so model updates arrive without updating this file. Needs Node 18+, no packages.
//
// Environment variables:
//   PARAMETRIC_SITE_URL     site to use (default: the public site)
//   PARAMETRIC_OUTPUT_DIR   default folder for rendered files (default: ~/Downloads)
//   PARAMETRIC_CACHE_DIR    cache folder (default: ~/.cache/parametric-3d-models)

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const SERVER_INFO = { name: 'parametric-3d-models', title: 'Parametric 3D models', version: '1.0.0' };
const RENDER_TIMEOUT_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 60 * 1000;

if (isMainThread) startServer();
else renderInWorker(workerData);

// ---------- OpenSCAD (worker thread, so a render can be cancelled) ----------

async function renderInWorker({ engineJs, engineWasm, scad, libraries, args }) {
  const log = [];
  const { default: OpenSCAD } = await import(pathToFileURL(engineJs));
  const instance = await OpenSCAD({
    noInitialRun: true,
    wasmBinary: fs.readFileSync(engineWasm),
    print: (text) => log.push(text),
    printErr: (text) => log.push(text),
  });
  const { FS } = instance;
  for (const { name, file } of libraries) {
    const { files } = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [rel, text] of Object.entries(files)) {
      const target = `/${name}/${rel}`;
      let dir = '';
      for (const part of target.split('/').slice(1, -1)) {
        dir += `/${part}`;
        try { FS.mkdir(dir); } catch { /* exists */ }
      }
      FS.writeFile(target, text);
    }
  }
  FS.writeFile('/model.scad', fs.readFileSync(scad));
  let exitCode;
  try {
    exitCode = instance.callMain(['/model.scad', '-o', '/out.stl', ...args]);
  } catch (e) {
    exitCode = typeof e === 'number' ? e : (e?.status ?? 1);
    if (typeof e !== 'number') log.push(`ERROR: ${e?.message ?? e}`);
  }
  let stl = null;
  try { stl = FS.readFile('/out.stl').slice().buffer; } catch { /* no output */ }
  parentPort.postMessage({ exitCode, stl, log });
}

// ---------- Server ----------

function startServer() {
  const siteUrl = (process.env.PARAMETRIC_SITE_URL || 'https://buzink.github.io/parametric-3d-models/').replace(/\/*$/, '/');
  const outputDir = process.env.PARAMETRIC_OUTPUT_DIR || path.join(os.homedir(), 'Downloads');
  const cacheRoot = process.env.PARAMETRIC_CACHE_DIR || path.join(os.homedir(), '.cache', 'parametric-3d-models');
  const cacheDir = path.join(cacheRoot, hash(siteUrl));

  // An error the agent can act on; reported as a tool result, not a protocol error.
  class ToolError extends Error {}

  function hash(text) {
    return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
  }

  // ---- site files ----

  // Returns the local path of a site file. With `version`, a cached copy of that
  // version is used as is. Without it the file is fetched every time, and the
  // cached copy is only used when the site cannot be reached.
  async function siteFile(rel, version, signal) {
    const { pathname } = new URL(rel, siteUrl);
    const ext = pathname.endsWith('.js') ? '.mjs' : path.extname(pathname);
    const name = `${path.basename(pathname, path.extname(pathname))}-${hash(`${rel}\n${version ?? ''}`)}${ext}`;
    const file = path.join(cacheDir, name);
    if (version && fs.existsSync(file)) return file;
    try {
      const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
      const res = await fetch(new URL(rel, siteUrl), { cache: 'no-cache', signal: timeout });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = Buffer.from(await res.arrayBuffer());
      fs.mkdirSync(cacheDir, { recursive: true });
      const part = `${file}.${crypto.randomUUID()}.part`;
      fs.writeFileSync(part, data);
      fs.renameSync(part, file);
    } catch (e) {
      signal?.throwIfAborted();
      if (!fs.existsSync(file)) {
        throw new ToolError(`Could not load ${new URL(rel, siteUrl)}: ${e.cause?.message || e.cause?.code || e.message}`);
      }
      console.error(`Using the cached copy of ${rel}: ${e.message}`);
    }
    return file;
  }

  const readJson = async (...args) => JSON.parse(fs.readFileSync(await siteFile(...args), 'utf8'));

  // The site's own modules, so values, share links and 3MF files match the site.
  let modules;
  function siteModules() {
    modules ??= Promise.all(['js/params.js', 'js/mesh.js'].map(async (rel) =>
      import(pathToFileURL(await siteFile(rel))))).then(([params, mesh]) => ({ ...params, ...mesh }));
    modules.catch(() => { modules = undefined; });
    return modules;
  }

  // The ?v=<commit> query the build adds makes each model version its own URL.
  const versionOf = (rel) => new URL(rel, siteUrl).searchParams.get('v') ?? undefined;

  async function loadModel(id) {
    const [site, lib] = await Promise.all([readJson('models.json'), siteModules()]);
    const model = site.models.find((m) => m.id === id);
    if (!model) throw new ToolError(`Unknown model "${id}". Available: ${site.models.map((m) => m.id).join(', ')}.`);
    if (!model.params) throw new ToolError(`Model "${id}" has no parameter list on the site.`);
    const [parameterSet, presetFile] = await Promise.all([
      readJson(model.params, versionOf(model.params)),
      model.presets ? readJson(model.presets, versionOf(model.presets)) : null,
    ]);
    return { site, lib, model, params: lib.userParams(parameterSet.parameters), presets: presetFile?.parameterSets ?? {} };
  }

  // ---- settings ----

  const quote = (v) => JSON.stringify(v);

  // Stricter than the page, which only offers valid choices: a wrong value has to
  // come back as a message, not as a model with another setting than asked for.
  function checkValue({ isVector, same }, p, value) {
    const fail = (expected) => { throw new ToolError(`${p.name}: expected ${expected}, got ${quote(value)}.`); };
    if (isVector(p)) {
      const ok = Array.isArray(value) && value.length === p.initial.length && value.every(Number.isFinite);
      return ok ? value : fail(`${p.initial.length} numbers, like ${quote(p.initial)}`);
    }
    if (typeof value !== p.type) fail(`a ${p.type}`);
    if (p.options && !p.options.some((o) => same(o.value, value))) {
      fail(`one of ${p.options.map((o) => quote(o.value)).join(', ')}`);
    }
    if (p.type === 'number') {
      if (!Number.isFinite(value)) fail('a finite number');
      if (p.min !== undefined && value < p.min) fail(`at least ${p.min}`);
      if (p.max !== undefined && value > p.max) fail(`at most ${p.max}`);
    }
    return value;
  }

  // Defaults, then the preset, then the given settings.
  function resolveValues({ lib, params, presets }, { preset, settings = {} }) {
    const values = Object.fromEntries(params.map((p) => [p.name, p.initial]));
    if (preset !== undefined) {
      if (!Object.hasOwn(presets, preset)) {
        throw new ToolError(`Unknown preset ${quote(preset)}. Available: ${Object.keys(presets).map(quote).join(', ') || 'none'}.`);
      }
      Object.assign(values, lib.presetValues(presets[preset], params));
    }
    const byName = new Map(params.map((p) => [p.name, p]));
    const unknown = Object.keys(settings).filter((name) => !byName.has(name));
    if (unknown.length) {
      throw new ToolError(`Unknown setting: ${unknown.join(', ')}. Available: ${[...byName.keys()].join(', ')}.`);
    }
    for (const [name, value] of Object.entries(settings)) values[name] = checkValue(lib, byName.get(name), value);
    return values;
  }

  // Whether a setting does something with the current values.
  function applies({ lib, model }, p, values) {
    const rules = model.visibility ?? {};
    return [`group:${p.group}`, p.name].every((key) => rules[key] === undefined || lib.matchesRule(rules[key], values));
  }

  function shareUrl({ lib, model, params }, values) {
    const settings = lib.shareHash(params, values);
    return `${siteUrl}model.html?m=${encodeURIComponent(model.id)}${settings ? `#${settings}` : ''}`;
  }

  function settingsSummary(data, values, settings = {}) {
    const changed = data.lib.changedParams(data.params, values).map((p) => `${p.name}=${quote(values[p.name])}`);
    const unused = data.params.filter((p) => Object.hasOwn(settings, p.name) && !applies(data, p, values)).map((p) => p.name);
    return [
      `Changed settings: ${changed.join(', ') || 'none (defaults)'}`,
      unused.length ? `Note: no effect with these settings: ${unused.join(', ')}` : null,
    ];
  }

  // ---- rendering ----

  // One render at a time: each one needs about 200 MB.
  let queue = Promise.resolve();
  function enqueue(job) {
    const result = queue.then(job);
    queue = result.catch(() => {});
    return result;
  }

  function runWorker(data, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      // stdout is the MCP channel, so keep anything the engine prints away from it.
      const worker = new Worker(fileURLToPath(import.meta.url), { workerData: data, stdout: true });
      const finish = (settle, value) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        worker.terminate();
        settle(value);
      };
      const onAbort = () => finish(reject, signal.reason);
      const timer = setTimeout(() => finish(reject,
        new ToolError(`The render took longer than ${RENDER_TIMEOUT_MS / 60000} minutes and was stopped.`)), RENDER_TIMEOUT_MS);
      signal.addEventListener('abort', onAbort);
      worker.once('message', (result) => finish(resolve, result));
      worker.once('error', (e) => finish(reject, new ToolError(`OpenSCAD failed: ${e.message}`)));
      worker.once('exit', () => finish(reject, new ToolError('OpenSCAD stopped without a result.')));
    });
  }

  function boundingBox(positions) {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    positions.forEach((v, i) => {
      min[i % 3] = Math.min(min[i % 3], v);
      max[i % 3] = Math.max(max[i % 3], v);
    });
    return max.map((v, i) => v - min[i]);
  }

  const slug = (text) => text.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();

  // Never overwrites: adds -2, -3 … when the name is taken.
  function writeNewFile(dir, base, ext, data) {
    for (let n = 1; ; n++) {
      const file = path.join(dir, `${base}${n > 1 ? `-${n}` : ''}.${ext}`);
      try {
        fs.writeFileSync(file, data, { flag: 'wx' });
        return file;
      } catch (e) {
        if (e.code !== 'EEXIST') throw new ToolError(`Could not write ${file}: ${e.message}`);
      }
    }
  }

  // ---- tools ----

  const modelArg = { type: 'string', description: 'Model id from list_models.' };
  const presetArg = { type: 'string', description: 'Optional preset name from get_model. Settings override it.' };
  const settingsArg = {
    type: 'object',
    description: 'Settings to change, by name, for example {"inner_width": 120}. Names and allowed values are in get_model. Anything left out keeps its default.',
  };
  const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  const tools = {
    list_models: {
      title: 'List models',
      description: 'List the parametric 3D-printable models, with their ids and descriptions.',
      inputSchema: schema({}),
      annotations: readOnly,
      async run() {
        const site = await readJson('models.json');
        return site.models.map((m) =>
          `${m.id}: ${m.title}\n  ${m.description ?? ''}\n  ${siteUrl}model.html?m=${encodeURIComponent(m.id)}`).join('\n');
      },
    },

    get_model: {
      title: 'Get model settings',
      description: 'Get the presets and settings of a model: name, default, allowed values and meaning. Settings that do not apply are left out; pass the preset and settings you plan to use to see the ones that then apply (for example the options of another mounting system).',
      inputSchema: schema({
        model: modelArg, preset: presetArg, settings: settingsArg,
        include_all: { type: 'boolean', description: 'Also list settings that do not apply now. Default false.' },
      }, ['model']),
      annotations: readOnly,
      async run(args) {
        const data = await loadModel(args.model);
        const { lib, model, params, presets } = data;
        const values = resolveValues(data, args);
        const rules = model.visibility ?? {};
        const internal = (p) => rules[p.name] === false || rules[`group:${p.group}`] === false;
        const listed = params.filter((p) => applies(data, p, values) || (args.include_all && !internal(p)));
        const lines = [`${model.title} (${model.id})`, model.description ?? ''];
        if (model.source?.date) lines.push(`Version: ${model.source.date}`);
        lines.push('', 'Presets:', ...Object.entries(presets).map(([name, preset]) =>
          `- ${name}: ${Object.entries(lib.presetValues(preset, params)).map(([k, v]) => `${k}=${quote(v)}`).join(', ')}`));
        let group;
        for (const p of listed) {
          if (p.group !== group) lines.push('', `[${group = p.group}]`);
          const facts = [`default ${quote(p.initial)}`];
          if (!lib.same(values[p.name], p.initial)) facts.push(`now ${quote(values[p.name])}`);
          if (p.min !== undefined || p.max !== undefined) facts.push(`range ${p.min ?? ''}..${p.max ?? ''}`);
          if (p.options) {
            facts.push(`options ${p.options.map((o) => (String(o.name) === String(o.value) ? quote(o.value) : `${quote(o.value)} = ${o.name}`)).join(' | ')}`);
          }
          lines.push(`- ${p.name} (${facts.join('; ')})${p.caption ? `: ${p.caption}` : ''}`);
        }
        const left = params.filter((p) => !internal(p)).length - listed.length;
        if (left > 0) lines.push('', `${left} more settings do not apply with these values.`);
        return lines.join('\n');
      },
    },

    render_model: {
      title: 'Render model',
      description: 'Render a model with OpenSCAD on this computer and save it as a 3MF or STL file for 3D printing. Returns the file path, the overall size, OpenSCAD warnings and a share link that opens the same settings in the web customizer.',
      inputSchema: schema({
        model: modelArg, preset: presetArg, settings: settingsArg,
        format: { type: 'string', enum: ['3mf', 'stl'], description: 'File format. Default 3mf.' },
        directory: { type: 'string', description: `Absolute path of the folder to save in. Default ${outputDir}.` },
        file_name: { type: 'string', description: 'Optional file name without extension. An existing file is never overwritten.' },
      }, ['model']),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async run(args, signal) {
        const format = args.format ?? '3mf';
        const directory = args.directory ?? outputDir;
        if (!path.isAbsolute(directory)) throw new ToolError(`directory must be an absolute path, got ${quote(directory)}.`);
        const data = await loadModel(args.model);
        const { site, lib, model, params } = data;
        const values = resolveValues(data, args);
        const engineVersion = site.engine.openscadWasm;
        const [engineJs, engineWasm, scad, ...libraryFiles] = await Promise.all([
          siteFile('vendor/openscad/openscad.js', engineVersion, signal),
          siteFile('vendor/openscad/openscad.wasm', engineVersion, signal),
          siteFile(model.scad, versionOf(model.scad), signal),
          // The library file name contains its version.
          ...(model.libraryFiles ?? []).map(({ file }) => siteFile(file, file, signal)),
        ]);
        const libraries = (model.libraryFiles ?? []).map(({ name }, i) => ({ name, file: libraryFiles[i] }));
        const { exitCode, stl, log } = await enqueue(() =>
          runWorker({ engineJs, engineWasm, scad, libraries, args: lib.renderArgs(params, values) }, signal));

        const problems = [...new Set(log.filter((l) => /WARNING|ERROR/.test(l)))];
        const problemLines = problems.slice(0, 20).map((l) => `- ${l.slice(0, 500)}`);
        const positions = stl && lib.parseSTL(stl);
        if (exitCode !== 0 || !positions?.length) {
          throw new ToolError(['The model did not render.', ...(problemLines.length ? problemLines : log.slice(-5)),
            ...settingsSummary(data, values, args.settings)].filter(Boolean).join('\n'));
        }

        const bytes = format === 'stl' ? Buffer.from(stl)
          : Buffer.from(await lib.build3MF(positions, { title: model.title }).arrayBuffer());
        const base = slug(args.file_name ?? [model.id, args.preset].filter(Boolean).join('-')) || model.id;
        signal.throwIfAborted();
        try { fs.mkdirSync(directory, { recursive: true }); } catch (e) {
          throw new ToolError(`Could not create ${directory}: ${e.message}`);
        }
        const file = writeNewFile(directory, base, format, bytes);
        return [
          `Saved: ${file}`,
          `Overall size, including mounting parts: ${boundingBox(positions).map((n) => n.toFixed(1)).join(' × ')} mm (X × Y × Z)`,
          ...settingsSummary(data, values, args.settings),
          problems.length ? `OpenSCAD warnings (${problems.length}):` : 'OpenSCAD warnings: none',
          ...problemLines,
          `Share link: ${shareUrl(data, values)}`,
        ].filter(Boolean).join('\n');
      },
    },

    create_share_link: {
      title: 'Create share link',
      description: 'Make a link that opens a model with the given settings in the web customizer, where the user can view it in 3D, adjust it and download it. Does not render.',
      inputSchema: schema({ model: modelArg, preset: presetArg, settings: settingsArg }, ['model']),
      annotations: readOnly,
      async run(args) {
        const data = await loadModel(args.model);
        const values = resolveValues(data, args);
        return [shareUrl(data, values), ...settingsSummary(data, values, args.settings)].filter(Boolean).join('\n');
      },
    },
  };

  // Checks the arguments against the simple schemas above.
  function checkArguments({ inputSchema: { properties, required } }, args) {
    const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
    if (!isObject(args)) throw new ToolError('The arguments must be an object.');
    for (const name of required) if (args[name] === undefined) throw new ToolError(`Missing argument: ${name}.`);
    for (const [name, value] of Object.entries(args)) {
      const property = Object.hasOwn(properties, name) ? properties[name] : null;
      if (!property) throw new ToolError(`Unknown argument: ${name}. Model settings go in "settings".`);
      if (property.type === 'object' ? !isObject(value) : typeof value !== property.type) {
        throw new ToolError(`${name} must be of type ${property.type}.`);
      }
      if (property.enum && !property.enum.includes(value)) throw new ToolError(`${name} must be one of ${property.enum.join(', ')}.`);
    }
  }

  // ---- protocol: JSON-RPC over stdio, one message per line ----
  //
  // Serves both the stateless protocol (2026-07-28: version in every request's
  // _meta, server/discover) and older clients that open with `initialize`.

  const MODERN_VERSIONS = ['2026-07-28'];
  const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2024-11-05'];
  const META = 'io.modelcontextprotocol/';
  const instructions = 'Parametric 3D-printable models (OpenSCAD). Use list_models, then get_model for the settings, then render_model to save a 3MF or STL, or create_share_link to let the user adjust it in the browser. All sizes are in millimeters.';

  class RpcError extends Error {
    constructor(code, message, data) { super(message); Object.assign(this, { code, data }); }
  }

  const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const running = new Map(); // request id -> AbortController

  async function callTool({ name, arguments: args = {} }, signal) {
    if (!Object.hasOwn(tools, name ?? '')) throw new RpcError(-32602, `Unknown tool: ${name}`);
    try {
      checkArguments(tools[name], args);
      return { content: [{ type: 'text', text: await tools[name].run(args, signal) }] };
    } catch (e) {
      if (signal.aborted) throw e;
      if (!(e instanceof ToolError)) console.error(e);
      return { content: [{ type: 'text', text: e.message }], isError: true };
    }
  }

  async function handle(method, params, signal) {
    const version = params._meta?.[`${META}protocolVersion`];
    const modern = version !== undefined;
    if (modern) {
      if (!MODERN_VERSIONS.includes(version)) {
        throw new RpcError(-32022, 'Unsupported protocol version', { supported: MODERN_VERSIONS, requested: version });
      }
      if (!params._meta[`${META}clientCapabilities`]) throw new RpcError(-32602, `Missing _meta field ${META}clientCapabilities`);
    }
    // The tool list only changes with this file, so clients may cache it.
    const cacheable = modern ? { ttlMs: 3600000, cacheScope: 'public' } : {};
    const complete = (result) => (modern
      ? { resultType: 'complete', ...result, _meta: { [`${META}serverInfo`]: SERVER_INFO } }
      : result);
    switch (method) {
      case 'server/discover':
        if (!modern) throw new RpcError(-32602, `Missing _meta field ${META}protocolVersion`);
        return complete({ supportedVersions: MODERN_VERSIONS, capabilities: { tools: {} }, instructions, ...cacheable });
      case 'initialize':
        return {
          protocolVersion: LEGACY_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : LEGACY_VERSIONS[0],
          capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions,
        };
      case 'ping':
        return complete({});
      case 'tools/list':
        return complete({ tools: Object.entries(tools).map(([name, { run, ...tool }]) => ({ name, ...tool })), ...cacheable });
      case 'tools/call':
        return complete(await callTool(params, signal));
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  async function onMessage(line) {
    let message;
    try { message = JSON.parse(line); } catch { return send({ error: { code: -32700, message: 'Parse error' } }); }
    const { id, method, params } = message ?? {};
    if (typeof method !== 'string') return send({ error: { code: -32600, message: 'Invalid request' } });
    if (id === undefined) {
      if (method === 'notifications/cancelled') running.get(params?.requestId)?.abort();
      return undefined;
    }
    const controller = new AbortController();
    running.set(id, controller);
    try {
      const result = await handle(method, params ?? {}, controller.signal);
      if (!controller.signal.aborted) send({ id, result });
    } catch (e) {
      if (controller.signal.aborted) return undefined; // a cancelled request gets no response
      if (!(e instanceof RpcError)) console.error(e);
      send({ id, error: e instanceof RpcError ? { code: e.code, message: e.message, data: e.data } : { code: -32603, message: e.message } });
    } finally {
      running.delete(id);
    }
    return undefined;
  }

  readline.createInterface({ input: process.stdin })
    .on('line', (line) => { if (line.trim()) onMessage(line); })
    .on('close', () => process.exit(0));
}
