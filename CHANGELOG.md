# Changelog

## 0.1.0 (2026-12-09)

- First release. Tools: `ddev_list`, `ddev_describe`, `ddev_create`, `ddev_start`, `ddev_stop`, `ddev_restart`, `ddev_logs`, `wp`, `composer`, `npm`, `exec`.
- The server checks every argument against the tool schema and has no add-on tool.
- Only projects made by `ddev_create` are accepted. Each has a registry entry in `stateDir` (default `/var/lib/ddev-mcp`).
- `ddev_create` makes the project folder with mode `3775`, removes the inherited ACL from `.ddev`, and mounts `.ddev` read-only in the web container.
- Before each project command, the server checks the project folder and the `.ddev` tree: real folders and files only, owned by the server user, not writable by group or others, same inodes as at creation, read-only mount file present. The `exec-host` scan stays as an extra check.
- After each ddev command, the server removes group and other write from `.ddev`. After container commands, `find` in the container gives group write to the project files outside `.ddev`.
- Fixed environment and absolute paths for every command, umask `022` on the host, one tool call at a time, 1 MiB input line cap, timeout and output cap.
- Strict JSON-RPC handling: invalid messages get `-32600`, unknown tools `-32602`, internal errors `-32603`. Protocol versions `2025-06-18`, `2025-03-26` and `2024-11-05`.
- The config is type-checked at startup. Each call is logged before and after it runs.
- Settings come from `/etc/ddev-mcp.json`.
