#!/usr/bin/env node
// Assembles the static web customizer in _site/ (served by GitHub Pages).
//
//   node tools/build.mjs            build _site/
//   node tools/build.mjs --serve    build, then serve _site/ on http://localhost:8080
//
// Sources:
// - public/: the app
// - site.json: site title and engine versions
// - models/*/customizer.json: one per model repository (git submodules), listing
//   that repository's models with paths relative to the repository
// - third-party files (OpenSCAD WebAssembly, three.js, OpenSCAD libraries),
//   downloaded once into .cache/web/
// Needs Node 18+, git and `unzip`.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const outDir = path.join(root, '_site');
const cacheDir = path.join(root, '.cache', 'web');

// Known OpenSCAD libraries: name -> GitHub repository.
const LIBRARY_REPOS = {
  BOSL2: 'BelfrySCAD/BOSL2',
  BOSL: 'revarbat/BOSL',
  MCAD: 'openscad/MCAD',
};

const isUrl = (s) => /^https?:\/\//.test(s);

async function download(url, file) {
  if (fs.existsSync(file)) return file;
  console.log(`  downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.part', Buffer.from(await res.arrayBuffer()));
  fs.renameSync(file + '.part', file);
  return file;
}

function unzipOnce(zipFile, dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('unzip', ['-q', '-o', zipFile, '-d', dir]);
  }
  return dir;
}

function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p, base) : [path.relative(base, p)];
  });
}

async function vendorOpenSCAD(url) {
  const zip = await download(url, path.join(cacheDir, 'openscad', path.basename(url)));
  const dir = unzipOnce(zip, zip.replace(/\.zip$/, ''));
  const target = path.join(outDir, 'vendor', 'openscad');
  fs.mkdirSync(target, { recursive: true });
  for (const f of ['openscad.js', 'openscad.wasm']) {
    const src = walk(dir).find((p) => path.basename(p) === f);
    if (!src) throw new Error(`${f} not found in ${url}`);
    fs.copyFileSync(path.join(dir, src), path.join(target, f));
  }
}

async function vendorThree(version) {
  const target = path.join(outDir, 'vendor', 'three');
  const files = {
    'three.module.min.js': `https://cdn.jsdelivr.net/npm/three@${version}/build/three.module.min.js`,
    'addons/controls/OrbitControls.js': `https://cdn.jsdelivr.net/npm/three@${version}/examples/jsm/controls/OrbitControls.js`,
  };
  for (const [name, url] of Object.entries(files)) {
    const cached = await download(url, path.join(cacheDir, `three-${version}`, name));
    fs.mkdirSync(path.dirname(path.join(target, name)), { recursive: true });
    fs.copyFileSync(cached, path.join(target, name));
  }
}

// Bundles every .scad file of a library version into one JSON file, so the
// browser fetches a library in a single request.
async function vendorLibrary(name, ref) {
  const repo = typeof ref === 'object' ? ref.repo : LIBRARY_REPOS[name];
  const tag = typeof ref === 'object' ? ref.ref : ref;
  if (!repo) throw new Error(`Unknown library ${name}: give { "repo": "owner/name", "ref": "tag" }`);
  const zip = await download(`https://github.com/${repo}/archive/${tag}.zip`,
    path.join(cacheDir, 'libs', `${name}-${tag}.zip`));
  const dir = unzipOnce(zip, zip.replace(/\.zip$/, ''));
  const [top] = fs.readdirSync(dir);
  const libRoot = path.join(dir, top);
  const files = {};
  for (const rel of walk(libRoot)) {
    if (rel.endsWith('.scad') && !rel.split(path.sep).some((s) => /^(tests?|examples|\..*)$/.test(s))) {
      files[rel.split(path.sep).join('/')] = fs.readFileSync(path.join(libRoot, rel), 'utf8');
    }
  }
  const file = `vendor/libs/${name}-${tag}.json`;
  fs.mkdirSync(path.join(outDir, 'vendor', 'libs'), { recursive: true });
  fs.writeFileSync(path.join(outDir, file), JSON.stringify({ name, version: tag, files }));
  console.log(`  ${name} ${tag}: ${Object.keys(files).length} files`);
  return file;
}

// Reads the model's Customizer parameters at build time (OpenSCAD's
// --export-format=param), so the page can show the form before the first render.
async function exportParams(model, libraries) {
  const { default: OpenSCAD } = await import(path.join(outDir, 'vendor', 'openscad', 'openscad.js'));
  const instance = await OpenSCAD({
    noInitialRun: true,
    wasmBinary: fs.readFileSync(path.join(outDir, 'vendor', 'openscad', 'openscad.wasm')),
    print: () => {},
    printErr: () => {},
  });
  const { FS } = instance;
  const mkdirs = (p) => p.split('/').slice(1, -1).reduce((dir, part) => {
    dir += '/' + part;
    try { FS.mkdir(dir); } catch { /* exists */ }
    return dir;
  }, '');
  for (const { name, file } of libraries) {
    const { files } = JSON.parse(fs.readFileSync(path.join(outDir, file), 'utf8'));
    for (const [rel, text] of Object.entries(files)) {
      mkdirs(`/${name}/${rel}`);
      FS.writeFile(`/${name}/${rel}`, text);
    }
  }
  FS.writeFile('/model.scad', fs.readFileSync(path.join(outDir, model.scad)));
  instance.callMain(['/model.scad', '-o', '/params.json', '--export-format=param']);
  const rel = `models/${model.id}/params.json`;
  fs.writeFileSync(path.join(outDir, rel), FS.readFile('/params.json'));
  return rel;
}

function copyModelFile(model, key) {
  const src = model[key];
  if (!src || isUrl(src)) return src;
  const from = path.join(model.baseDir, src);
  if (!fs.existsSync(from)) throw new Error(`Model ${model.id}: ${key} file not found: ${src}`);
  const rel = `models/${model.id}/${path.basename(src)}`;
  fs.mkdirSync(path.join(outDir, 'models', model.id), { recursive: true });
  fs.copyFileSync(from, path.join(outDir, rel));
  return rel;
}

const git = (dir, ...args) => {
  try { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim(); } catch { return ''; }
};

// Finds models/*/customizer.json and returns their models with source info.
function discoverModels() {
  const modelsDir = path.join(root, 'models');
  const models = [];
  for (const entry of fs.existsSync(modelsDir) ? fs.readdirSync(modelsDir).sort() : []) {
    const baseDir = path.join(modelsDir, entry);
    const file = path.join(baseDir, 'customizer.json');
    if (!fs.existsSync(file)) {
      console.warn(`  skipped models/${entry}: no customizer.json (run git submodule update --init?)`);
      continue;
    }
    const remote = git(baseDir, 'config', '--get', 'remote.origin.url')
      .replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, '');
    const source = {
      repository: remote || null,
      commit: git(baseDir, 'rev-parse', 'HEAD') || null,
      date: git(baseDir, 'log', '-1', '--format=%cd', '--date=format:%Y-%m-%d %H:%M:%S') || null,
    };
    for (const model of JSON.parse(fs.readFileSync(file, 'utf8')).models ?? []) {
      if (!model.id || !model.scad) throw new Error(`models/${entry}/customizer.json: every model needs an id and a scad file`);
      if (models.some((m) => m.id === model.id)) throw new Error(`Duplicate model id "${model.id}" in models/${entry}`);
      models.push({ ...model, baseDir, source: { ...source, path: model.scad } });
    }
  }
  return models;
}

async function build() {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'site.json'), 'utf8'));
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.cpSync(publicDir, outDir, { recursive: true });

  console.log('Vendoring OpenSCAD and three.js');
  await vendorOpenSCAD(config.engine.openscadWasm);
  await vendorThree(config.engine.three);

  console.log('Vendoring libraries and models');
  const models = discoverModels();
  const libFiles = {};
  for (const model of models) {
    model.libraryFiles = [];
    for (const [name, ref] of Object.entries(model.libraries ?? {})) {
      const key = `${name}@${JSON.stringify(ref)}`;
      libFiles[key] ??= await vendorLibrary(name, ref);
      model.libraryFiles.push({ name, file: libFiles[key] });
    }
    for (const key of ['scad', 'presets', 'image']) model[key] = copyModelFile(model, key);
    if (!isUrl(model.scad)) model.params = await exportParams(model, model.libraryFiles);
    // GitHub Pages lets browsers cache every file for 10 minutes. The commit in
    // the URL makes a new model version a new URL, so it is fetched at once.
    const version = model.source.commit?.slice(0, 12);
    if (version) {
      for (const key of ['scad', 'presets', 'image', 'params']) {
        if (model[key] && !isUrl(model[key])) model[key] += `?v=${version}`;
      }
    }
    delete model.baseDir;
    console.log(`  model ${model.id} (${model.source.repository ?? 'local'} @ ${model.source.commit?.slice(0, 7) ?? '?'})`);
  }
  fs.writeFileSync(path.join(outDir, 'models.json'), JSON.stringify({ ...config, models }, null, 2));
  fs.writeFileSync(path.join(outDir, '.nojekyll'), '');
  console.log(`Built ${path.relative(root, outDir)}/ with ${models.length} model(s)`);
}

function serve(port = Number(process.env.PORT) || 8080) {
  const types = {
    '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
    '.json': 'application/json', '.wasm': 'application/wasm', '.scad': 'text/plain',
    '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.md': 'text/plain',
  };
  http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(outDir, path.normalize(p));
    if (!file.startsWith(outDir) || !fs.existsSync(file)) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  }).listen(port, () => console.log(`Serving _site/ on http://localhost:${port}`));
}

await build();
if (process.argv.includes('--serve')) serve();
