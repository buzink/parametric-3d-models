# Agent instructions

- This repo is the web customizer only. Models live in their own repositories, included as git submodules under `models/`; change a model in its own repository, never inside `models/`.
- Verify UI changes in the browser: `node tools/build.mjs --serve` (or the `parametric-3d-models` launch configuration) and open http://localhost:8080. Check at least one render, a preset and a share link.
- Keep the site dependency-free: plain ES modules in `public/js/`, no bundler. Third-party files are downloaded by `tools/build.mjs`, never committed.
- Pin versions (OpenSCAD wasm build and three.js in `site.json`, libraries per model in its `customizer.json`), because a library update can break a model (BOSL2 v2.0.782 breaks the round tray's openGrid snaps).
- American English in code, UI text and docs.
- After changing `public/mcp/server.mjs`, `public/js/params.js` or `public/js/mesh.js`, also check the MCP server against the local build (`PARAMETRIC_SITE_URL=http://localhost:8080 node public/mcp/server.mjs`): `get_model`, a `render_model` and a share link.
