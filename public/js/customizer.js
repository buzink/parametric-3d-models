// Customizer page: loads a model from models.json, builds the parameter form from
// OpenSCAD's own Customizer metadata (--export-format=param), renders in a worker
// and shows the result in a three.js viewer.

import { Viewer } from './viewer.js';
import { parseSTL, build3MF } from './mesh.js';

const $ = (sel, el = document) => el.querySelector(sel);
const h = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
};

// ---------- OpenSCAD engine (one worker, latest request wins) ----------

class Engine {
  constructor(libraries) {
    this.worker = new Worker(new URL('./openscad-worker.js', import.meta.url), { type: 'module' });
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.worker.onmessage = ({ data }) => {
        if (data.type === 'ready') resolve();
        else if (data.type === 'error' && !data.id) reject(new Error(data.message));
        else {
          const job = this.pending.get(data.id);
          this.pending.delete(data.id);
          if (!job) return;
          data.type === 'error' ? job.reject(new Error(data.message)) : job.resolve(data);
        }
      };
      this.worker.onerror = (e) => reject(new Error(e.message || 'The OpenSCAD worker failed to start.'));
    });
    this.worker.postMessage({ type: 'init', libraries });
  }

  async run(source, args, output) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'run', id, source, args, output });
    });
  }
}

// ---------- Parameter values ----------

const isVector = (p) => Array.isArray(p.initial);

function parseValue(p, raw) {
  if (raw === undefined || raw === null) return undefined;
  if (isVector(p)) {
    try { const v = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(v) ? v.map(Number) : undefined; } catch { return undefined; }
  }
  if (p.type === 'boolean') return raw === true || raw === 'true';
  if (p.type === 'number') { const n = Number(raw); return Number.isFinite(n) ? n : undefined; }
  return String(raw);
}

function formatForOpenSCAD(p, v) {
  if (isVector(p)) return `[${v.join(',')}]`;
  if (p.type === 'string') return JSON.stringify(v);
  return String(v);
}

function formatForUrl(p, v) {
  return isVector(p) ? JSON.stringify(v) : String(v);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- Page ----------

const ui = {
  status: $('#status'),
  statusText: $('#status-text'),
  size: $('#size'),
  form: $('#form'),
  log: $('#log'),
  logCount: $('#log-count'),
  logPanel: $('#log-panel'),
  toast: $('#toast'),
};

function toast(message) {
  ui.toast.textContent = message;
  ui.toast.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ui.toast.classList.remove('show'), 2400);
}

function setStatus(kind, text) {
  ui.status.dataset.kind = kind;
  ui.statusText.textContent = text;
}

function showLog(lines) {
  const relevant = lines.filter((l) => /WARNING|ERROR|TRACE|ECHO|assert/i.test(l.text));
  ui.log.textContent = (relevant.length ? relevant : lines).map((l) => l.text).join('\n');
  const problems = lines.filter((l) => /WARNING|ERROR/.test(l.text)).length;
  ui.logCount.textContent = problems ? String(problems) : '';
  ui.logCount.hidden = !problems;
}

function download(blob, filename) {
  const a = h('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// The last path segment of a URL, without the ?v= version query.
function fileName(url) {
  return url.split('?')[0].split('/').pop();
}

async function main() {
  const config = await fetch('models.json', { cache: 'no-cache' }).then((r) => r.json());
  const modelId = new URLSearchParams(location.search).get('m');
  const model = config.models.find((m) => m.id === modelId) ?? config.models[0];
  document.title = `${model.title} · ${config.site.title}`;
  $('#model-title').textContent = model.title;
  $('#model-description').textContent = model.description ?? '';
  if (model.source?.repository) {
    const src = model.source;
    const link = h('a', { href: src.commit ? `${src.repository}/blob/${src.commit}/${src.path}` : src.repository }, 'Source on GitHub');
    $('#model-source').replaceChildren(link, src.date ? ` · version of ${src.date}` : '');
  }

  const viewer = new Viewer($('#viewer'));
  $('#fit').addEventListener('click', () => viewer.frame());

  setStatus('busy', 'Loading OpenSCAD…');
  const engine = new Engine(model.libraryFiles ?? []);
  const [source, presetFile] = await Promise.all([
    fetch(model.scad).then((r) => { if (!r.ok) throw new Error(`Could not load ${model.scad}`); return r.text(); }),
    model.presets ? fetch(model.presets).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null,
  ]);

  // Parameters come from the build (params.json); for a model loaded from a URL,
  // OpenSCAD reads them in the browser.
  let parameterSet = model.params
    ? await fetch(model.params).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    : null;
  if (!parameterSet) {
    setStatus('busy', 'Reading parameters…');
    const paramRun = await engine.run(source, ['--export-format=param'], '/params.json');
    if (!paramRun.output) {
      showLog(paramRun.log);
      throw new Error('OpenSCAD could not read the model parameters. See the log.');
    }
    parameterSet = JSON.parse(new TextDecoder().decode(paramRun.output));
  }
  let params = parameterSet.parameters;
  // Parameters without a group are usually internal ones OpenSCAD exports without
  // a comment; hide them when the model uses groups.
  if (params.some((p) => p.group)) params = params.filter((p) => p.group);
  const byName = Object.fromEntries(params.map((p) => [p.name, p]));
  const defaults = Object.fromEntries(params.map((p) => [p.name, p.initial]));

  const presets = presetFile?.parameterSets ?? {};
  let values = { ...defaults };
  let showAll = false;

  // Values from the URL hash (share links) win over defaults.
  const hash = new URLSearchParams(location.hash.slice(1));
  const presetFromUrl = hash.get('preset');
  if (presetFromUrl && presets[presetFromUrl]) values = { ...values, ...presetValues(presetFromUrl) };
  for (const [k, raw] of hash) {
    if (byName[k]) {
      const v = parseValue(byName[k], raw);
      if (v !== undefined) values[k] = v;
    }
  }

  // A preset only sets its own parameters (for example size and bottom), so it
  // keeps choices it does not mention, such as the mounting system.
  function presetValues(name) {
    const out = {};
    for (const [k, raw] of Object.entries(presets[name] ?? {})) {
      const v = byName[k] ? parseValue(byName[k], raw) : undefined;
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  const activePreset = () => Object.keys(presets).find((name) => {
    const pv = Object.entries(presetValues(name));
    return pv.length && pv.every(([k, v]) => same(values[k], v));
  });
  function applyPreset(name) {
    values = { ...values, ...presetValues(name) };
    buildForm();
    changed();
  }

  const changedNames = () => params.filter((p) => !same(values[p.name], defaults[p.name])).map((p) => p.name);

  function updateUrl() {
    const out = new URLSearchParams();
    for (const name of changedNames()) out.set(name, formatForUrl(byName[name], values[name]));
    const str = out.toString();
    history.replaceState(null, '', `${location.pathname}${location.search}${str ? '#' + str : ''}`);
  }

  // ---- visibility rules from models.json ----
  function matches(rule) {
    if (rule === false) return false; // always hidden (internal or debug settings)
    if (Array.isArray(rule)) return rule.some(matches);
    return Object.entries(rule).every(([name, cond]) => {
      const v = values[name];
      if (Array.isArray(cond)) return cond.some((c) => same(c, v));
      if (cond && Array.isArray(cond.not)) return !cond.not.some((c) => same(c, v));
      return true;
    });
  }
  const rules = model.visibility ?? {};
  const isVisible = (key) => (showAll && rules[key] !== false) || rules[key] === undefined || matches(rules[key]);

  // ---- form ----
  const openGroups = new Set(model.openGroups ?? [params[0]?.group]);
  const fieldEls = new Map();
  const groupEls = new Map();

  function control(p) {
    const name = p.name;
    const set = (v) => { values[name] = v; changed(name); };
    const id = `p-${name}`;
    if (p.type === 'boolean') {
      return h('label', { class: 'switch' },
        h('input', { type: 'checkbox', id, checked: values[name], onchange: (e) => set(e.target.checked) }),
        h('span', { class: 'slider' }));
    }
    if (p.options) {
      const index = p.options.findIndex((o) => same(o.value, values[name]));
      const short = p.options.length <= 3 && p.options.every((o) => String(o.name).length <= 14);
      if (short) {
        return h('div', { class: 'segmented', role: 'radiogroup', id },
          p.options.map((o, i) => h('button', {
            type: 'button', role: 'radio', 'aria-checked': String(i === index), class: i === index ? 'on' : '',
            onclick: () => set(o.value),
          }, String(o.name))));
      }
      return h('select', { id, onchange: (e) => set(p.options[+e.target.value].value) },
        p.options.map((o, i) => h('option', { value: i, selected: i === index }, String(o.name))));
    }
    if (isVector(p)) {
      return h('div', { class: 'vector', id }, values[name].map((v, i) => h('input', {
        type: 'number', value: v, step: 'any',
        onchange: (e) => { const arr = [...values[name]]; arr[i] = Number(e.target.value); set(arr); },
      })));
    }
    if (p.type === 'number') {
      const step = p.step ?? 'any';
      const num = h('input', {
        type: 'number', id, value: values[name], step, min: p.min, max: p.max,
        onchange: (e) => { const n = Number(e.target.value); if (Number.isFinite(n)) set(n); },
      });
      if (p.min === undefined || p.max === undefined) return num;
      const range = h('input', {
        type: 'range', value: values[name], step, min: p.min, max: p.max, 'aria-label': p.caption ?? name,
        oninput: (e) => { num.value = e.target.value; values[name] = Number(e.target.value); changed(name, { rebuild: false }); },
        onchange: (e) => set(Number(e.target.value)),
      });
      return h('div', { class: 'range' }, range, num);
    }
    return h('input', { type: 'text', id, value: values[name], onchange: (e) => set(e.target.value) });
  }

  function field(p) {
    const isChanged = !same(values[p.name], defaults[p.name]);
    const label = p.caption || p.name.replace(/_/g, ' ');
    return h('div', { class: `field${isChanged ? ' changed' : ''}`, 'data-name': p.name },
      h('div', { class: 'field-head' },
        h('label', { for: `p-${p.name}`, title: p.name }, label),
        h('button', {
          type: 'button', class: 'reset', title: `Reset to ${formatForUrl(p, defaults[p.name])}`,
          'aria-label': `Reset ${label}`,
          onclick: () => { values[p.name] = defaults[p.name]; changed(p.name); },
        }, '↺')),
      control(p));
  }

  function buildForm() {
    const query = $('#search').value.trim().toLowerCase();
    ui.form.replaceChildren();
    fieldEls.clear();
    groupEls.clear();
    const groups = new Map();
    for (const p of params) {
      const g = p.group || 'Parameters';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(p);
    }
    for (const [g, list] of groups) {
      if (!isVisible(`group:${g}`)) continue;
      const shown = list.filter((p) => isVisible(p.name) &&
        (!query || `${p.caption ?? ''} ${p.name} ${g}`.toLowerCase().includes(query)));
      if (!shown.length) continue;
      const nChanged = shown.filter((p) => !same(values[p.name], defaults[p.name])).length;
      const details = h('details', { class: 'group', open: query || openGroups.has(g) },
        h('summary', {},
          h('span', {}, g),
          nChanged ? h('span', { class: 'badge', title: `${nChanged} changed` }, String(nChanged)) : null),
        shown.map((p) => { const el = field(p); fieldEls.set(p.name, el); return el; }));
      details.addEventListener('toggle', () => {
        if (query) return;
        details.open ? openGroups.add(g) : openGroups.delete(g);
      });
      groupEls.set(g, details);
      ui.form.append(details);
    }
    if (!ui.form.children.length) ui.form.append(h('p', { class: 'empty' }, 'No settings match your search.'));
    const n = changedNames().length;
    $('#reset-all').disabled = !n;
    $('#changed-count').textContent = n ? `${n} changed` : 'Default settings';
    renderPresets();
  }

  function renderPresets() {
    const names = Object.keys(presets);
    $('#presets').closest('.preset-row').hidden = !names.length;
    const active = activePreset();
    $('#presets').replaceChildren(...names.map((name) => h('button', {
      type: 'button', class: `preset${name === active ? ' on' : ''}`, 'aria-pressed': String(name === active),
      title: Object.entries(presets[name]).map(([k, v]) => `${byName[k]?.caption ?? k}: ${v}`).join('\n'),
      onclick: () => applyPreset(name),
    }, name)));
  }

  $('#reset-all').addEventListener('click', () => {
    values = { ...defaults };
    buildForm();
    changed();
  });
  $('#search').addEventListener('input', () => buildForm());
  $('#show-all').addEventListener('change', (e) => { showAll = e.target.checked; buildForm(); });

  // ---- rendering ----
  let renderTimer;
  let rendering = false;
  let dirty = false;
  let last = null; // { key, stl, positions }
  let waiters = [];
  const valuesKey = () => JSON.stringify(values);

  function changed(name, { rebuild = true } = {}) {
    if (rebuild) {
      const focused = document.activeElement?.id;
      buildForm();
      if (focused) document.getElementById(focused)?.focus?.();
    }
    updateUrl();
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, rebuild ? 250 : 450);
  }

  async function render() {
    if (rendering) { dirty = true; return; }
    rendering = true;
    dirty = false;
    const key = valuesKey();
    const args = ['--backend=manifold', '--export-format=binstl',
      ...changedNames().map((n) => `-D${n}=${formatForOpenSCAD(byName[n], values[n])}`)];
    setStatus('busy', 'Rendering…');
    try {
      const result = await engine.run(source, args, '/out.stl');
      showLog(result.log);
      if (result.exitCode !== 0 || !result.output) {
        const err = result.log.map((l) => l.text).find((t) => /ERROR/.test(t));
        setStatus('error', err ? err.replace(/^ERROR:\s*/, '').slice(0, 140) : 'Render failed. See the log.');
        ui.logPanel.open = true;
      } else {
        const positions = parseSTL(result.output);
        const size = viewer.setMesh(positions);
        last = { key, stl: result.output, positions };
        ui.size.textContent = `${size.x.toFixed(1)} × ${size.y.toFixed(1)} × ${size.z.toFixed(1)} mm`;
        const warnings = result.log.filter((l) => /WARNING/.test(l.text)).length;
        setStatus(warnings ? 'warn' : 'ok',
          `Rendered in ${(result.millis / 1000).toFixed(1)} s${warnings ? ` · ${warnings} warning${warnings > 1 ? 's' : ''}` : ''}`);
      }
    } catch (e) {
      setStatus('error', e.message);
    } finally {
      rendering = false;
      if (dirty) render();
      else { waiters.forEach((w) => w()); waiters = []; }
    }
  }

  async function current() {
    if (last?.key === valuesKey() && !rendering && !dirty) return last;
    clearTimeout(renderTimer);
    await new Promise((resolve) => { waiters.push(resolve); if (!rendering) render(); });
    return last?.key === valuesKey() ? last : null;
  }

  const fileBase = () => {
    const parts = [model.id];
    const preset = activePreset();
    if (preset) parts.push(preset.replace(/[^\w-]+/g, '-').toLowerCase());
    return parts.join('-');
  };

  $('#dl-stl').addEventListener('click', async () => {
    const r = await current();
    if (!r) return toast('The model did not render. Check the log.');
    download(new Blob([r.stl], { type: 'model/stl' }), `${fileBase()}.stl`);
  });
  $('#dl-3mf').addEventListener('click', async () => {
    const r = await current();
    if (!r) return toast('The model did not render. Check the log.');
    download(build3MF(r.positions, { title: model.title }), `${fileBase()}.3mf`);
  });
  $('#dl-scad').addEventListener('click', () => {
    download(new Blob([source], { type: 'text/plain' }), fileName(model.scad));
  });
  $('#dl-preset').addEventListener('click', () => {
    const set = Object.fromEntries(params.map((p) => [p.name, formatForUrl(p, values[p.name])]));
    const json = { fileFormatVersion: '1', parameterSets: { [`${model.title} (web)`]: set } };
    download(new Blob([JSON.stringify(json, null, 4)], { type: 'application/json' }),
      fileName(model.scad).replace(/\.scad$/, '.json'));
  });
  $('#share').addEventListener('click', async () => {
    updateUrl();
    try {
      await navigator.clipboard.writeText(location.href);
      toast('Link copied. It opens the model with these settings.');
    } catch {
      prompt('Copy this link:', location.href);
    }
  });

  buildForm();
  await render();
}

// A pasted share link for the same page only changes the hash: reload to apply it.
// (The page itself updates the hash with history.replaceState, which does not fire this.)
window.addEventListener('hashchange', () => location.reload());

main().catch((e) => {
  console.error(e);
  setStatus('error', e.message);
});
