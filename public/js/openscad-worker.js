// Runs OpenSCAD (WebAssembly) off the main thread.
//
// Messages in:
//   { type: 'init', libraries: [{ name, file }] }
//   { type: 'run', id, source, args, output }   -> runs `openscad /model.scad <args> -o <output>`
// Messages out:
//   { type: 'ready' } | { type: 'error', message }
//   { type: 'result', id, exitCode, output (ArrayBuffer|null), log: [{ stream, text }], millis }

import OpenSCAD from '../vendor/openscad/openscad.js';

let wasmModule;
let libraries = []; // [{ name, files: { relPath: text } }]

async function init(libs) {
  const wasmUrl = new URL('../vendor/openscad/openscad.wasm', import.meta.url);
  const [module, ...loaded] = await Promise.all([
    WebAssembly.compileStreaming(fetch(wasmUrl)).catch(async () =>
      WebAssembly.compile(await (await fetch(wasmUrl)).arrayBuffer())),
    ...libs.map(async ({ name, file }) => {
      const res = await fetch(new URL(`../${file}`, import.meta.url));
      if (!res.ok) throw new Error(`Could not load library ${name} (${res.status})`);
      return { name, files: (await res.json()).files };
    }),
  ]);
  wasmModule = module;
  libraries = loaded;
}

function mkdirs(FS, filePath) {
  const parts = filePath.split('/').slice(1, -1);
  let dir = '';
  for (const part of parts) {
    dir += '/' + part;
    try { FS.mkdir(dir); } catch { /* exists */ }
  }
}

async function run({ id, source, args, output }) {
  const log = [];
  const started = performance.now();
  const instance = await OpenSCAD({
    noInitialRun: true,
    instantiateWasm: (imports, receive) => {
      WebAssembly.instantiate(wasmModule, imports).then((inst) => receive(inst, wasmModule));
      return {};
    },
    print: (text) => log.push({ stream: 'stdout', text }),
    printErr: (text) => log.push({ stream: 'stderr', text }),
  });
  const { FS } = instance;
  for (const lib of libraries) {
    for (const [rel, text] of Object.entries(lib.files)) {
      // Libraries sit next to /model.scad, so `include <BOSL2/std.scad>` resolves.
      const p = `/${lib.name}/${rel}`;
      mkdirs(FS, p);
      FS.writeFile(p, text);
    }
  }
  FS.writeFile('/model.scad', source);

  let exitCode;
  try {
    exitCode = instance.callMain(['/model.scad', '-o', output, ...args]);
  } catch (e) {
    exitCode = typeof e === 'number' ? e : (e?.status ?? 1);
    if (typeof e !== 'number' && !('status' in (e ?? {}))) log.push({ stream: 'stderr', text: String(e?.message ?? e) });
  }
  let data = null;
  try {
    const bytes = FS.readFile(output);
    if (bytes.length) data = bytes.slice().buffer;
  } catch { /* no output */ }
  postMessage({ type: 'result', id, exitCode, output: data, log, millis: Math.round(performance.now() - started) },
    data ? [data] : []);
}

onmessage = async ({ data: msg }) => {
  try {
    if (msg.type === 'init') {
      await init(msg.libraries ?? []);
      postMessage({ type: 'ready' });
    } else if (msg.type === 'run') {
      await run(msg);
    }
  } catch (e) {
    postMessage({ type: 'error', id: msg.id, message: String(e?.message ?? e) });
  }
};
