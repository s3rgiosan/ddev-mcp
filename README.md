# ddev-mcp

MCP server that gives AI agents (Claude Code and other MCP clients) a fixed set of [DDEV](https://ddev.com) tools: create, start and stop projects, run WP-CLI, Composer, npm and other commands in the web container.

It runs as a **separate user that owns the Docker daemon**. The agent's user never gets Docker access, so a container can't mount the agent's files (credentials, tokens, keys), and the agent gets a list of tools instead of a shell on the host.

One file, no dependencies. Node.js 20 or later (tested on 24).

## Why

Docker access is root-equivalent with rootful Docker, and with rootless Docker it's equivalent to the daemon's user: any container can bind-mount whatever that user can read. An agent that can run `docker` or `ddev` can read the agent user's secrets that way, and container traffic skips whatever network sandbox the agent runs in.

Claude Code's Bash sandbox on Linux also can't open one Unix socket by path, and drops supplementary groups, so sandboxed commands can't reach a Docker socket anyway. Claude Code starts stdio MCP servers itself, outside that sandbox. ddev-mcp uses that: the MCP client starts it through one `sudo` rule as the Docker user.

```
agent (sandboxed)  ──tool call──►  MCP client  ──sudo -u ddev──►  ddev-mcp  ──►  ddev  ──►  rootless dockerd (user ddev)
     │                                                                                          │
     └──────── edits files ────────►  /srv/projects  ◄──────── bind mount ────────────── containers
```

## Tools

| Tool | Does |
|---|---|
| `ddev_list` | `ddev list` |
| `ddev_describe` | `ddev describe` |
| `ddev_create` | New project: name, type, PHP version, database, preview port, docroot. Values limited by the config. Doesn't start it. |
| `ddev_start` / `ddev_stop` / `ddev_restart` | Containers of one project |
| `ddev_logs` | Last 200 lines of `web` or `db` |
| `wp` | WP-CLI in the docroot |
| `composer`, `npm` | In the web container |
| `exec` | Any command in the web container, one item per argument, no host shell |

Container commands run through `ddev exec --raw`, so no shell on the host parses the arguments. In the container, one fixed `bash -c 'umask 002; exec "$@"'` wrapper runs the command, so new files stay group-writable.

## Guards

- Every argument is checked against the tool schema by the server, not left to the client.
- Projects only as `<projectsDir>/<name>`, name `^[a-z0-9][a-z0-9-]*$`.
- Only projects made by `ddev_create` are accepted. `ddev_create` writes a registry entry to `<stateDir>/<name>.json` (outside `projectsDir`, never mounted into containers). Projects without an entry are refused.
- `ddev_create` makes the project folder with one non-recursive `mkdir` (an existing name, folder or symlink is refused), sets it to mode `3775` (setgid and sticky, so the agent's user can't rename or delete the server user's entries such as `.ddev`), makes `.ddev` without the inherited default ACL, runs `ddev config`, and adds `.ddev/docker-compose.ddev-ro.yaml`. That file mounts `.ddev` read-only over the project mount in the web container.
- Before each project command (`ddev_describe`, `ddev_start`, `ddev_stop`, `ddev_restart`, `ddev_logs`, `wp`, `composer`, `npm`, `exec`) the server checks:
  - `projectsDir` has the sticky bit if group- or other-writable.
  - The project folder is a real folder (no symlink), owned by the server user, has the sticky bit, is the same inode `ddev_create` made, and resolves inside `projectsDir`.
  - `.ddev` is the same inode `ddev_create` made. Every entry under it is a regular file or folder (no symlinks), owned by the server user, not writable by group or others, and has one hard link. The contents of `.ddev/db_snapshots` are skipped (DDEV makes it writable by all for the db container), but `db_snapshots` itself must be a real folder.
  - `.ddev/docker-compose.ddev-ro.yaml` exists with the expected content.
  - No part of the docroot path is a symlink.
  - Extra check, not a guarantee: no `exec-host` in `.ddev/config*.yaml`. YAML escapes can hide the key.
- After each ddev command on a project, the server removes group and other write from `.ddev` (except `db_snapshots`) without following symlinks, and refuses on a symlink. Host-side commands run with umask `022`.
- After `wp`, `composer`, `npm` and `exec`, `find` in the container gives group write to files owned by container root outside `.ddev`, so the agent's user can edit them.
- No add-on tool: `ddev add-on get` can run install actions on the host.
- `execFile` with absolute paths and a fixed environment, never a host shell. Timeout (default 15 min), output cap (default 60,000 characters, first 20% and last 80% kept).
- Tool calls run one at a time. Input lines over 1 MiB are refused.
- Each call logged as two JSON lines, one before and one after (default `~/ddev-mcp.log` of the server user, mode `600`).
- Settings from a root-owned file (`/etc/ddev-mcp.json`), so the agent can't change them.

## Limits

Not a sandbox. Read before using:

- **`exec`, `composer`, `npm` and `wp` run any code inside the web container**, as container root (the server user on host files), with the container's network access (full internet by default). An agent can send project files out that way. Restrict outbound traffic for the server user at the host firewall if that matters.
- Container code can change everything in the project folder except `.ddev`, including the mode of the project folder. If it removes the sticky bit, the server refuses the project until an admin sets mode `3775` again.
- The checks run before each command. A process left running in the container can still act between the checks and the moment ddev reads the project.
- A gap in these guards gives code execution on the host as the server user, which can read all of its own files. Keep nothing secret in its home.
- No CPU, memory or disk limits. One call runs at a time, so a slow call blocks the others until its timeout.
- Containers are only as isolated as rootless Docker makes them.

## Setup

Example names: agent user `agent`, Docker user `ddev`, projects in `/srv/projects`. Tested on Ubuntu 24.04 arm64 with Docker 29 (rootless) and DDEV 1.25.

1. **Docker user and rootless Docker.** Create `ddev` with no sudo, enable lingering (`loginctl enable-linger ddev`), install Docker's packages, and set up [rootless mode](https://docs.docker.com/engine/security/rootless/) for `ddev`. Keep the rootful daemon off (`systemctl mask --now docker.service docker.socket containerd.service`) and the `docker` group empty.
2. **Socket.** Set `dockerHost` in the config to the rootless socket, by default `unix:///run/user/<uid of ddev>/docker.sock` (`id -u ddev`; the example config uses `1001`). Optional: move it out of `/run/user/<uid>` (mode 700) with `~ddev/.config/docker/daemon.json`, `{"hosts": ["unix:///srv/docker-ddev/docker.sock"], "group": "root"}`, if you want to use it as another user outside the sandbox, and set `dockerHost` to that path. Inside the user namespace, `root` maps to the user's own group.
3. **DDEV**, installed system-wide. As `ddev`: `ddev config global --omit-containers=ddev-ssh-agent,ddev-router`. Without the router, each project gets its own port.
4. **Node.js 20 or later** at `/usr/bin/node` (the server's shebang). Ubuntu's `nodejs` package may be older; use for example [NodeSource](https://github.com/nodesource/distributions).
5. **Projects folder** shared through the `ddev` group, so the agent edits files and the containers write them. The sticky bit stops the agent's user from renaming the server user's project folders:
   ```sh
   sudo usermod -aG ddev agent
   sudo install -d -o ddev -g ddev -m 3771 /srv/projects
   sudo setfacl -m g:ddev:rwx -m d:g:ddev:rwx -m d:m:rwx -m d:o:rX /srv/projects
   ```
   nginx in the web container runs as `nobody`, a subordinate UID, so projects need read for "other". The server sets each project folder to `3775` itself.
6. **State folder** for the project registry, private to the server user:
   ```sh
   sudo install -d -o ddev -g ddev -m 700 /var/lib/ddev-mcp
   ```
7. **Server and config**, root-owned:
   ```sh
   sudo install -o root -g root -m 755 ddev-mcp /usr/local/libexec/ddev-mcp
   sudo install -o root -g root -m 644 examples/ddev-mcp.json /etc/ddev-mcp.json   # then edit
   ```
8. **sudo rule** (`examples/sudoers`, mode 440, check with `visudo -cf`):
   ```
   agent ALL=(ddev) NOPASSWD: /usr/local/libexec/ddev-mcp ""
   ```
   The `""` allows the command with no arguments only.
9. **Register it** for the agent's user, for example in Claude Code:
   ```sh
   claude mcp add --scope user ddev -- /usr/bin/sudo -n -u ddev /usr/local/libexec/ddev-mcp
   ```
   Then allow tools one by one (`mcp__ddev__wp`, `mcp__ddev__ddev_start`, …).

Processes of the agent's user that started before step 5 don't have the new group until they restart.

Projects made before this version, or by hand, have no registry entry and are refused. Make them again with `ddev_create`.

## Config

`/etc/ddev-mcp.json`. Unknown keys and wrong types are an error. All optional.

| Key | Default | |
|---|---|---|
| `projectsDir` | `/srv/projects` | Absolute path |
| `stateDir` | `/var/lib/ddev-mcp` | Absolute path. Project registry |
| `previewHost` | `127.0.0.1` | Host in `DDEV_PRIMARY_URL`, for example a VPN address |
| `portMin`, `portMax` | `3000`, `3999` | Allowed preview ports |
| `projectTypes` | `wordpress`, `php` | Allowed in `ddev_create` |
| `phpVersions` | `8.2`, `8.3`, `8.4` | |
| `databases` | `mariadb:10.11`, `mariadb:11.4`, `mariadb:11.8` | |
| `ddev` | `/usr/bin/ddev` | Absolute path |
| `dockerHost` | none | `DOCKER_HOST` for ddev |
| `logFile` | `~/ddev-mcp.log` | Of the server user. Absolute path |
| `timeoutSeconds` | `900` | Per call |
| `maxOutput` | `60000` | Characters per result |

`ddev_create` also sets `bind_all_interfaces`, `DDEV_PRIMARY_URL=http://<previewHost>:<port>` and `WP_CLI_ALLOW_ROOT=1` (container root is how rootless works).

## Tests

```sh
npm test
```

## License

MIT
