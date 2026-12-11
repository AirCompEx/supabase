# multibase dashboard (thin, static)

- Plain HTML + CSS + ES modules, no build step, no CDN. Serve this directory at `http://studio.localhost/`.
- It calls same-origin `/api/*` (the gateway proxies that to the control plane and adds auth); hash routes: `#/`, `#/new`, `#/p/<ref>`.
- `ui/dev/mock-server.mjs` is a dev-only mock of the API (Node built-ins): `node ui/dev/mock-server.mjs [port]`, default `http://127.0.0.1:4173/`.
- In the mock, a project name containing "fail" ends in FAILED; user id `missing` returns a 404 error; `POST /__mock/shutdown` stops it.
- Do not ship `ui/dev/` to the gateway; the mock refuses to serve it anyway.
