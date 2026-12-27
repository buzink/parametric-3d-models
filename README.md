# Parametric 3D models

Web customizer for OpenSCAD models, hosted on GitHub Pages: [buzink.github.io/parametric-3d-models](https://buzink.github.io/parametric-3d-models/).

OpenSCAD runs in the browser as WebAssembly, so the site is static and nothing is uploaded. The settings form is built from each model's own Customizer comments (groups, dropdowns, ranges), with presets, share links (the changed settings are in the URL), settings that hide when they do not apply, and STL/3MF download.

## How it fits together

| Path | Contents |
|---|---|
| `public/` | The app: gallery (`index.html`), customizer (`model.html`), styles and scripts. |
| `public/mcp/server.mjs` | MCP server for AI agents, see below. It loads `public/js/params.js` and `mesh.js` from the site, so keep their exports compatible with copies people already installed. |
| `models/` | One git submodule per model repository. Each has a `customizer.json`. |
| `site.json` | Site title and the pinned OpenSCAD WebAssembly build and three.js version. |
| `tools/build.mjs` | Builds `_site/`: copies the app and the model files, downloads the engine and the OpenSCAD libraries each model needs (cached in `.cache/web/`), and reads each model's parameters with OpenSCAD. |
| `.github/workflows/pages.yml` | Builds and deploys on every push to `main`. |
| `.github/dependabot.yml` | Opens a pull request when a model repository has new commits. Merge it to publish the new version. |

## Use with an AI agent (MCP)

The site includes an MCP server, so an agent can look up the models and settings, render a 3MF or STL file, and make share links. It is one file that runs on your own computer (Node 18+, no packages); the models and OpenSCAD come from the site and are cached. New model versions arrive by themselves.

```sh
curl -fsSL --create-dirs -o ~/.parametric-3d-models/server.mjs https://buzink.github.io/parametric-3d-models/mcp/server.mjs
claude mcp add --scope user parametric-3d-models -- node ~/.parametric-3d-models/server.mjs   # Claude Code
codex mcp add parametric-3d-models -- node ~/.parametric-3d-models/server.mjs                 # Codex
```

Other clients: run `node` with the full path of `server.mjs` as a stdio server. Then ask, for example, "make a 120 × 80 mm bin for my SKÅDIS board".

| Tool | Does |
|---|---|
| `list_models` | Lists the models. |
| `get_model` | Lists a model's presets and settings. |
| `render_model` | Saves a 3MF or STL (default folder `~/Downloads`) and reports the size and OpenSCAD warnings. |
| `create_share_link` | Makes a customizer link with the given settings. |

`PARAMETRIC_OUTPUT_DIR` changes the default folder. `PARAMETRIC_SITE_URL=http://localhost:8080` uses a local build.

## Run locally

```sh
git clone --recurse-submodules https://github.com/buzink/parametric-3d-models.git
node tools/build.mjs --serve   # http://localhost:8080
```

Needs Node 18+, git and `unzip`.

## Add a model repository

1. Add a `customizer.json` to the model repository (see [the round tray's](https://github.com/buzink/multiboard-round-tray-parametric/blob/main/customizer.json)):

   ```json
   {
     "models": [
       {
         "id": "round-tray",
         "title": "Round Tray",
         "description": "…",
         "scad": "round_tray-v9.scad",
         "presets": "round_tray-v9.json",
         "image": "images/cover.jpeg",
         "libraries": { "BOSL2": "v2.0.717" },
         "openGroups": ["Tray"],
         "visibility": { "group:Screw tweaks": { "mounting_system": ["screws"] } }
       }
     ]
   }
   ```

   - `scad`, `presets` and `image` are paths in the model repository. The `.scad` file must be self-contained apart from the libraries.
   - `presets` is an OpenSCAD Customizer parameter file. A preset only changes the parameters it lists, so give presets only the parameters they are about (size, bottom …) and leave choices such as the mounting system to the user.
   - `libraries` pins each library to the tag the model is tested with (BOSL2, BOSL and MCAD are known by name; otherwise give `{ "repo": "owner/name", "ref": "tag" }`).
   - `visibility` hides settings that do not apply. A key is a parameter name or `group:<group name>`. A rule is an object of `parameter: [allowed values]` (all must match), `{ "not": [values] }`, or a list of such objects (any may match). `false` always hides the setting, also with "show all" on (for debug or internal settings).
2. Add the repository as a submodule that tracks its main branch:

   ```sh
   git submodule add -b main https://github.com/buzink/<repo>.git models/<repo>
   ```

3. Build locally, commit and push.

## Licenses

See [public/LICENSES.md](public/LICENSES.md). The site code is GPL-3.0, like the OpenSCAD WebAssembly build it ships.
