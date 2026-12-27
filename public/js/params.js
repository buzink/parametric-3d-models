// Parameter values, presets, share links and visibility rules. Pure functions,
// shared by the customizer page and the MCP server (mcp/server.mjs).

export const isVector = (p) => Array.isArray(p.initial);

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Parameters without a group are usually internal ones OpenSCAD exports without
// a comment; leave them out when the model uses groups.
export function userParams(parameters) {
  return parameters.some((p) => p.group) ? parameters.filter((p) => p.group) : parameters;
}

export function parseValue(p, raw) {
  if (raw === undefined || raw === null) return undefined;
  if (isVector(p)) {
    try { const v = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(v) ? v.map(Number) : undefined; } catch { return undefined; }
  }
  if (p.type === 'boolean') return raw === true || raw === 'true';
  if (p.type === 'number') { const n = Number(raw); return Number.isFinite(n) ? n : undefined; }
  return String(raw);
}

export function formatForOpenSCAD(p, v) {
  if (isVector(p)) return `[${v.join(',')}]`;
  if (p.type === 'string') return JSON.stringify(v);
  return String(v);
}

export function formatForUrl(p, v) {
  return isVector(p) ? JSON.stringify(v) : String(v);
}

// The values a preset sets, without parameters the model does not have.
export function presetValues(preset, params) {
  const out = {};
  for (const p of params) {
    const v = parseValue(p, preset?.[p.name]);
    if (v !== undefined) out[p.name] = v;
  }
  return out;
}

export const changedParams = (params, values) => params.filter((p) => !same(values[p.name], p.initial));

// The changed settings as the hash of a share link, without the '#'.
export function shareHash(params, values) {
  const out = new URLSearchParams();
  for (const p of changedParams(params, values)) out.set(p.name, formatForUrl(p, values[p.name]));
  return out.toString();
}

// Arguments for a binary STL render with these values.
export function renderArgs(params, values) {
  return ['--backend=manifold', '--export-format=binstl',
    ...changedParams(params, values).map((p) => `-D${p.name}=${formatForOpenSCAD(p, values[p.name])}`)];
}

// Whether a visibility rule from models.json holds for these values.
export function matchesRule(rule, values) {
  if (rule === false) return false; // always hidden (internal or debug settings)
  if (Array.isArray(rule)) return rule.some((r) => matchesRule(r, values));
  return Object.entries(rule).every(([name, cond]) => {
    const v = values[name];
    if (Array.isArray(cond)) return cond.some((c) => same(c, v));
    if (cond && Array.isArray(cond.not)) return !cond.not.some((c) => same(c, v));
    return true;
  });
}
