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
| `ddev_create` | New project. Required: `project`, `project_type`, `php_version`, `database`, `port`, `docroot`. Values limited by the config. `docroot` is one or more folder names (`^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$`). Optional: `subdomains` (subdomain multisite, up to 20 names), `production_url` (missing media redirects there; `^https?://[a-z0-9]([a-z0-9.-]*[a-z0-9])?$`, so no path and no port), `disable_settings_management`. Doesn't start it. |
| `ddev_start` / `ddev_stop` / `ddev_restart` | Containers of one project (`project`) |
| `ddev_logs` | Last 200 lines of one service (`project`, `service`: `web` or `db`) |
| `wp` | WP-CLI in the docroot (`project`, `args`) |
| `composer`, `npm` | In the web container (`project`, `args`) |
| `exec` | Any command in the web container, one item per argument, no host shell (`project`, `args`) |
| `ddev_clone` | New project from an existing one (`from`, `project`, `port`): same settings, a copy of the files and the database, host name changed in the database (WordPress only). Git work trees go to a staging folder; see [Worktree sites](#worktree-sites) |
| `ddev_delete` | Deletes a project that `ddev_clone` made: `ddev delete --omit-snapshot --yes`, the folder, the registry entry |
| `ddev_import_db` | Only with `intakeDir` set. Imports a dump from `<intakeDir>/<project>/` (a file the agent can't read), then runs the admin's clean-up SQL in the same call (`project`, `file`, `table_prefix`). The site answers 503 until the clean-up ends; see the guards below |

`ddev_clone` and `ddev_delete` need Linux (`/proc/self/fd`). On other systems they refuse.

Container commands run through `ddev exec --raw`, so no shell on the host parses the arguments. In the container, one fixed `bash -c 'umask 002; exec "$@"'` wrapper runs the command, so new files stay group-writable.

## Guards

- Every argument is checked against the tool schema by the server, not left to the client.
- Projects only as `<projectsDir>/<name>`, name `^[a-z0-9][a-z0-9-]*$`.
- At start, the server refuses to run when `/etc/ddev-mcp.json` exists and is a symlink, is not owned by root, or is writable by group or others. It also refuses when `projectsDir` is on a Linux mount without `nosuid` and `nodev` (read from `/proc/self/mountinfo`), or when the home folder of the server user gives the group or others any access (it needs mode `700` or stricter). Container root is the server user on the host, so a setuid file or a device node that container code makes must not work there.
- Only projects made by `ddev_create` or `ddev_clone` are accepted. They write a registry entry to `<stateDir>/<name>.json` (outside `projectsDir`, never mounted into containers). Projects without an entry are refused.
- `ddev_create` and `ddev_clone` first run `ddev list --json-output` and refuse a name that DDEV already knows, and a name that has an import marker (see `ddev_import_db`). Then `ddev_create` makes the project folder with one non-recursive `mkdir` (an existing name, folder or symlink is refused) and keeps it at mode `3700` (setgid and sticky, closed to group and others) until `.ddev` is complete. It makes `.ddev` without the inherited default ACL, runs `ddev config`, and adds `.ddev/docker-compose.ddev-ro.yaml`. Then it sets mode `3775` (so the agent's user can't rename or delete the server user's entries such as `.ddev`). On failure after `ddev config` ran, it runs `ddev stop --unlist` (timeout 120 s) so DDEV forgets the name and it can be used again, and removes the folder it made through folder file descriptors. If the unlist fails, the error says that the admin must run it before the name works again. `ddev_clone` does the same. The compose file mounts `.ddev` read-only over the project mount in the web container, and at `/mnt/ddev_config` in the db container. It also sets `ports: !reset []` on the db service, so the database port is not published on the host.
- Before each tool that uses an existing project (`ddev_describe`, `ddev_start`, `ddev_stop`, `ddev_restart`, `ddev_logs`, `wp`, `composer`, `npm`, `exec`, `ddev_import_db`, `ddev_clone` for the parent and before each of its ddev commands, `ddev_delete`), the server checks:
  - `projectsDir` is owned by the server user or root, and has the sticky bit if group- or other-writable.
  - The project folder is a real folder (no symlink), owned by the server user, has the sticky bit, is the same inode `ddev_create` made, and resolves inside `projectsDir`.
  - `.ddev` is the same inode `ddev_create` made. Every entry under it is a regular file or folder (no symlinks), owned by the server user, not writable by group or others, and has one hard link. The contents of `.ddev/db_snapshots` are skipped (DDEV makes it writable by all for the db container), but `db_snapshots` itself must be a real folder.
  - `.ddev/docker-compose.ddev-ro.yaml` exists with the expected content. The older text (web container only) is rewritten to the current text on the next check. Any other `.ddev/docker-compose.*.yaml` or `.yml` file is refused, except `docker-compose.ddev-hosts.yaml`.
  - No part of the docroot path is a symlink. A symlink at the top of the docroot must point inside the project; a dangling one is refused. The docroot folder is opened with `O_NOFOLLOW` and read through its file descriptor.
  - Extra check, not a guarantee: no `exec-host` in `.ddev/config*.yaml`. YAML escapes can hide the key.
- Before each tool except `ddev_create`, `ddev_list` and `ddev_delete`, the server checks for an import marker (see `ddev_import_db`) and empties the database first when one exists.
- After each tool on a project, the server removes group and other write from `.ddev` (except `db_snapshots`) without following symlinks, and refuses on a symlink. `ddev_import_db` does this after each of its two restarts; its import, clean-up and wipe steps run between. Host-side commands run with umask `022`.
- After `wp`, `composer`, `npm` and `exec`, `find` in the container removes the setuid and setgid bits from files (not folders or symlinks) owned by container root outside `.ddev` (best effort; the `nosuid` mount is the protection), and gives group write to files owned by container root, so the agent's user can edit them. Folders owned by container root also get the setgid bit (`g+ws`), so new files and work trees get the project group. Folders that container root can't read are skipped. The kernel drops the setgid bit without an error when container root is not in the folder's group and that group is not mapped in the container's user namespace.
- `ddev_import_db`:
  - Steps: write `.ddev/nginx/ddev-mcp-import.conf` (the site answers 503 for every path except `/phpstatus`, which DDEV's health check requests), run `ddev restart` (processes that earlier container commands started stop), write the import marker `<stateDir>/<project>.import`, import, run the clean-up. Then, whatever the result: remove the 503 file, run `ddev restart` and harden `.ddev`. The site is down for the whole import and answers 503 until the second restart succeeds. If that restart fails, the result says so, and `ddev_start` or `ddev_restart` on the project removes a leftover 503 file.
  - Marker: the server removes it when the database is clean or empty. If the server stops before that, the marker stays. The next tool call on that project (or on the parent of `ddev_clone`) closes the site the same way, empties the database, removes the marker and opens the site again; the tool runs after that. If the database can't be emptied, the call is refused and the marker stays. `ddev_delete` removes the marker, because the database is gone.
  - File name `^[A-Za-z0-9][A-Za-z0-9._-]*\.sql(\.gz)?$`, only in `<intakeDir>/<project>/`. Table prefix `^[A-Za-z0-9_]{1,32}$`.
  - The server opens the dump (`O_NOFOLLOW`) and sends it to `ddev import-db` on standard input, unpacking gzip itself. `ddev import-db --file` would copy it to a place where the db container can't read a mode `600` file.
  - `intakeDir`, the project's intake folder (`<intakeDir>/<project>/`, which must exist) and the dump: no symlink, not writable by group or others; the dump has one hard link.
  - Clean-up: `<sanitizeDir>/all.sql`, then `<sanitizeDir>/<project>.sql` if it exists. `sanitizeDir` and each file: no symlink, owned by root or the server user, not writable by group or others. `{prefix}` in the SQL becomes the table prefix. It goes to `ddev mysql` on standard input.
  - If the import or the clean-up fails, the server empties the database (`DROP DATABASE IF EXISTS db; CREATE DATABASE db`), so no uncleaned data stays behind. The clean-up has a fixed timeout of 600 s, the wipe 120 s.
- `ddev_clone`:
  - Makes the project with the same code path and guards as `ddev_create` (a parent whose registry docroot has a trailing or double slash is accepted; the docroot is normalized), with the parent's type, PHP version, database, docroot, `subdomains`, `production_url` and `disable_settings_management`. These values pass the `ddev_create` checks again. The registry entry adds `clonedFrom`, `rootParent` and `worktrees`, and `staging` when there are work trees.
  - The new folder is made with mode `700` and then gets `3700` until the copy ends. With a default ACL, mode `700` at `mkdir` sets the ACL mask to none, so the agent's user has no access to the folder at any time during the copy. Then it gets `3775`, then the registry entry is written. If the create or the copy fails, the folder is removed through folder file descriptors.
  - The copy runs on the host as the server user, with `lstat` only. It opens each entry through the file descriptor of its folder (`/proc/self/fd`), so a folder swapped for a symlink during the copy is never followed. An entry that changes during the copy is skipped.
  - Limits: `cloneMaxBytes` (sum of file sizes), `cloneMaxFiles` (files, folders and symlinks, and also the entries that the copy skips), 64 folder levels, and `timeoutSeconds` for the whole call. A first pass counts without writing, before `ddev config`, and refuses a project over a limit; nothing is made then. The copy pass checks the limits again and fails the clone when one is hit. Each file is read only up to its size at open, so a file that grows during the copy can't make it larger.
  - Symlinks are copied only when the target is relative and has no `..` part. Such a target can only go down from the symlink's folder, also through a chain of symlinks. Absolute symlinks and targets with `..` are skipped and listed, also when they point inside the project. Sockets, FIFOs and devices are skipped and listed.
  - Files the server user can't read are skipped and listed (max. 20 names per list). The result gives the number of files and MiB copied.
  - `.ddev` and an old `.ddev-mcp-clone` at the root are not copied. `.git` entries are never copied.
  - A folder with a `.git` entry is a git work tree. Its files go to `.ddev-mcp-clone/<relpath>` in the clone, and the folder itself stays absent: git refuses a work tree folder owned by another user ("dubious ownership"), so the agent's user must make it with `git worktree add`. Work trees inside a work tree are copied as plain folders. A work tree at the project root, or one that contains the docroot without being it, is refused. A work tree that is the docroot is accepted only when the parent has `disable_settings_management: true`: with settings management on, DDEV writes settings files in the docroot, so the folder would not be empty for `git worktree add`. After the starts, the server opens that docroot in the clone folder by folder with `O_NOFOLLOW` and reads it through its file descriptor. Absent is fine. When it is empty and owned by the server user (DDEV makes it on start), the server removes it, so that `git worktree add` makes it as the agent's user; the result says so. If DDEV wrote files there, the result lists them, the call fails, and nothing is removed. A symlink or another change is reported as "not empty or changed", with no names. **Not yet tested on a real host: whether a later `ddev start` works with a docroot that the agent's user owns.**
  - For the `git worktree add` command in the result, the server reads the `.git` file of each parent work tree: a regular file (no symlink), at most 4096 bytes, one line `gitdir: <absolute path>`, normalized, no `..`. The command uses `git --git-dir=<that path>`, so the agent doesn't need to read the parent project. For a `.git` folder, it uses `--git-dir=<parent work tree>/.git` and notes that the agent may not be able to read it. For a bad `.git` file, the result says to find the git dir by hand. The server never runs git.
  - New entries: no owners kept, source mode without setuid, setgid and sticky bits. Files also get read and write for owner and group. Folders get read, write and search for owner and group, plus the setgid bit of their parent. Thus the agent's user can edit them.
  - Hard links: the copy reads files through hard links like any other file. With `fs.protected_hardlinks = 1` (the Ubuntu default), the agent's user can only hard link files it can already read and write.
  - Database: starts the clone, then the parent (the parent stays running after the call), then `ddev export-db --gzip=false` in the parent writes to a pipe into `ddev import-db --no-progress` of the clone. No dump on disk. No clean-up SQL: the parent's database is already clean. If the export or the import fails, the clone's database is emptied.
  - At the end, the group write fix of the container tools runs in the clone and in the parent. `ddev start` sets the docroot to mode `755`, and the agent's user needs group write and the setgid bit there to make the work tree folders with the project group.
  - WordPress only: `wp search-replace <pattern> <host> --regex --all-tables --skip-plugins --skip-themes --format=count`, plus `--network` when the parent has `subdomains`. The pattern has a left boundary, so `p.example` matches in `http://p.example` and `sub.p.example` but not in `other-p.example`. With `previewPort`, `host:port` changes first. If it fails, the result gives the `wp` tool arguments to run later. When `wp-content/themes` is in a work tree, WordPress 6.8 and later print the notice "wp_is_block_theme was called incorrectly" (`register_theme_directory()` registers no folder); the result hides those lines and gives their number. For a multisite (`subdomains`), the result says that `DOMAIN_CURRENT_SITE` in `wp-config.php` still holds the parent host and that the `wp` tool fails in the clone until the agent changes it. The server does not change `wp-config.php`.
  - If a step after the copy fails, the clone stays registered. Fix it or delete it with `ddev_delete`.
- `ddev_delete`:
  - Only for a registry entry with a non-empty `clonedFrom`. Projects made by `ddev_create` are refused.
  - Runs `ddev delete --omit-snapshot --yes`. If it fails, nothing is removed, and the result gives the next step for the admin. When it succeeds, the import marker of the project is removed.
  - Closes the folder (mode `3700`), then removes it without following symlinks, through folder file descriptors (a folder more than 256 levels deep is listed as too deep). Order: the project files; then `.ddev` except `config.yaml` and `docker-compose.ddev-ro.yaml`; then those two files, `.ddev` and the folder. Thus a failure in the project files leaves a clone that still passes the checks, and `ddev_delete` can run again. A folder that the server user can't read (for example a private session folder of the agent's user) is removed with `rmdir` when it is empty, and listed otherwise. When files are left, or when the folder changed after `ddev delete`, the result says that `ddev delete` already removed the containers and the database. If a step throws, the folder gets `3775` again.
  - The registry entry goes only when the folder is gone. Otherwise the entry stays, the folder gets `3775` again, and the result lists what is left. Files left outside `.ddev` (for example a folder of the agent's user without group write) can be fixed by the agent. Files left in `.ddev` need the admin.
- No add-on tool: `ddev add-on get` can run install actions on the host.
- `spawn` with absolute paths and a fixed environment, never a host shell. Each command runs in its own process group; timeout and the 16 MiB raw output limit kill the whole group. `ddev_list` runs in `stateDir`. `timeoutSeconds` is the timeout per ddev command (default 15 min, at most 2147448). A timeout or the output limit is an error, also when ddev exits with 0. Fixed timeouts: clean-up 600 s, wipe 120 s, group write fix 120 s, unlist 120 s, `setfacl` 30 s. `ddev_clone` has one timeout for the whole call, shared by the copy and its ddev commands. The child is killed when its input stream fails. Output cap (default 60,000 characters, first 20% and last 80% kept).
- Tool calls run one at a time. Input lines over 1 MiB are refused. A JSON-RPC request with an `id` and no `method` gets `-32600`. Batch arrays are answered as batches. `ping` is answered at once, outside the queue. `notifications/cancelled` drops a queued call without a reply. For the running call, it stops the ddev command that runs now (SIGTERM, then SIGKILL after 30 s) when that command can be cancelled: the main command of a tool, the import and the clean-up of `ddev_import_db`, and `ddev config`, the starts, the database import and each search-replace of `ddev_clone`. The call then ends with an error. The name check, the group write fix, the wipes, the restarts and the unlist can't be cancelled and always run; a cancel during one of them has no effect. A `tools/call` inside a batch cannot be cancelled. A call with an unknown tool name is logged.
- At the end of standard input, the queued calls run, then the server exits. On SIGTERM, SIGINT, SIGHUP or an error on standard output, the server stops reading. The running call finishes, so an import is not cut between the import and the clean-up. Queued calls, and batch members that have not started, get error `-32000`.
- Each call is logged as JSON lines: one before it runs and one after. A refused call (bad arguments, failed checks, unknown tool) gets one line. `ddev_clone` also logs the copy and each of its steps, so it writes more lines. Default `~/ddev-mcp.log` of the server user, mode `600`.
- Settings from `/etc/ddev-mcp.json`. The server refuses to start unless the file is owned by root and not writable by group or others, so the agent can't change them. Without the file, the defaults apply.

## Worktree sites

A second site of a project for another branch, with a copy of the parent's database:

1. `ddev_clone {from, project, port}`. The result names the work trees and gives the exact commands for steps 2 and 3.
2. On the host, as the agent's user, check out each work tree: `git --git-dir=<git dir> worktree add <projectsDir>/<project>/<relpath> <branch>`. The result gives the git dir, read from the parent work tree's `.git` file, so the agent only needs access to the git dirs, not to the parent project. The agent's user owns the new folder, so git accepts it. For a docroot work tree, the server removed the empty docroot that DDEV made, so git makes it too.
3. With the `exec` tool on the clone, copy the files git doesn't track (third-party plugins, uploads, local mu-plugins) from staging into each work tree, then remove staging:
   ```
   ["cp", "-Rn", "/var/www/html/.ddev-mcp-clone/<relpath>/.", "/var/www/html/<relpath>/"]
   ["rm", "-rf", "/var/www/html/.ddev-mcp-clone"]
   ```
   `-R` without `-L` or `-H` copies symlinks as symlinks. `-n` keeps the checked-out files; GNU coreutils 9.5 and later (the DDEV web image is Debian trixie, coreutils 9.7) exit 0 when `-n` skips a file. `-a` is not used: it fails to set the times of folders that the agent's user owns. This copy runs in the container, never on the host as the server user: the agent's user owns the work tree and could swap a folder for a symlink to send the server user's writes elsewhere. In the container, container root can already write the whole project and `.ddev` is read-only, so a symlink gains nothing.
4. To remove the site: `git worktree remove --force` for each work tree (the staging copy leaves untracked and ignored files, so plain `git worktree remove` refuses), then `ddev_delete {project}`.

Files that the branch deleted come back from staging as untracked files; check `git status`. Check `wp-config.php` of the clone for the parent's host name. On a multisite, change `DOMAIN_CURRENT_SITE` to the clone's host: the `wp` tool fails in the clone until then.

## Limits

Not a sandbox. Read before using:

- **`exec`, `composer`, `npm` and `wp` run any code inside the web container**, as container root (the server user on host files), with the container's network access (full internet by default). An agent can send project files out that way. Restrict outbound traffic for the server user at the host firewall if that matters.
- Container code can change everything in the project folder except `.ddev`, including the mode of the project folder. If it removes the sticky bit, the server refuses the project until an admin sets mode `3775` again.
- The checks run before each command. A process left running in the container can still act between the checks and the moment ddev reads the project.
- A gap in these guards gives code execution on the host as the server user, which can read all of its own files. Keep nothing secret in its home.
- The agent's user is in the primary group of the server user. Anything that the server user or container root makes with group permission bits is open to the agent. Keep secrets out of the server user's home (the server refuses to start unless it has mode `700`) and out of the project folders.
- The clean-up is only as good as its SQL. Plugin tables with personal data (form entries, orders, subscribers) need a `<project>.sql`. API keys and other secrets in the options table stay, unless the SQL removes them.
- `ddev_clone` copies up to `cloneMaxBytes` on the host disk of the server user. It starts the parent if it was stopped and leaves it running.
- No CPU, memory or disk limits. One call runs at a time, so a slow call blocks the others until its timeout.
- During an import, and after a crashed import until the next call on that project, containers of the agent's other projects can reach the project's db container on DDEV's shared `ddev_default` network (host `ddev-<project>-db`, user `db`, password `db`). The agent can run code in those containers, so it can read the raw rows from another project in that window. DDEV adds every service to that network, and Compose cannot remove it.
- Containers are only as isolated as rootless Docker makes them.
- Not yet tested on a real host: the read-only `.ddev` mount in the db container, `ports: !reset []` on the db service (it needs a Docker Compose version that supports `!reset`), the 503 file with `ddev restart` during `ddev_import_db` (and the recovery after an interrupted import), and the parsing of `ddev list --json-output`.

## Setup

Example names: agent user `agent`, Docker user `ddev`, projects in `/srv/projects`. Tested on Ubuntu 24.04 arm64 with Docker 29 (rootless) and DDEV 1.25.

1. **Docker user and rootless Docker.** Create `ddev` with no sudo, enable lingering (`loginctl enable-linger ddev`), install Docker's packages, and set up [rootless mode](https://docs.docker.com/engine/security/rootless/) for `ddev`. Keep the rootful daemon off (`systemctl mask --now docker.service docker.socket containerd.service`) and the `docker` group empty.
2. **Socket.** Set `dockerHost` in the config to the rootless socket, usually `unix:///run/user/<uid of ddev>/docker.sock` (`id -u ddev`; the example config uses `1001`). The config has no default for `dockerHost`. Optional: move the socket out of `/run/user/<uid>` (mode 700) with `~ddev/.config/docker/daemon.json`, for example `{"hosts": ["unix:///srv/docker-ddev/docker.sock"]}`, and set `dockerHost` to that path. The agent must never reach the socket. The folder that holds it must have mode `700` and belong to `ddev`, or have mode `750` with a group that the agent's user is not in. Do not use `"group": "root"`: inside the user namespace, `root` maps to the user's own group, which is the `ddev` group that the agent is in.
3. **DDEV**, installed system-wide. As `ddev`: `ddev config global --omit-containers=ddev-ssh-agent,ddev-router`. Without the router, each project gets its own port.
4. **Node.js 20 or later** at `/usr/bin/node` (the server's shebang). Ubuntu's `nodejs` package may be older; use for example [NodeSource](https://github.com/nodesource/distributions).
5. **Projects folder** shared through the `ddev` group (the server needs the `acl` package for `/usr/bin/setfacl`), so the agent edits files and the containers write them. The sticky bit stops the agent's user from renaming the server user's project folders:
   ```sh
   sudo usermod -aG ddev agent
   sudo install -d -o ddev -g ddev -m 3771 /srv/projects
   sudo setfacl -m g:ddev:rwx -m d:g:ddev:rwx -m d:m:rwx -m d:o:rX /srv/projects
   ```
   nginx in the web container runs as `nobody`, a subordinate UID, so projects need read for "other". The server sets each project folder to `3775` itself.
6. **Mount options for the projects folder.** Container root is the server user on the host, so a setuid file or a device node that container code makes in a project must not work. The server refuses to start unless `projectsDir` is on a mount with `nosuid` and `nodev`. A bind mount of the folder on itself does it. Add this line to `/etc/fstab`:
   ```
   /srv/projects /srv/projects none bind,nosuid,nodev 0 0
   ```
   Then mount and check:
   ```sh
   sudo mount /srv/projects
   findmnt -no OPTIONS /srv/projects
   ```
   The last command must list `nosuid` and `nodev`.
7. **Home folder of the server user.** The agent's user is in the `ddev` group, and Ubuntu homes have mode `750`, so the agent could read Docker data and the DDEV config. The server refuses to start unless the home has no group or other access:
   ```sh
   sudo chmod 700 ~ddev
   ```
8. **State folder** for the project registry, private to the server user:
   ```sh
   sudo install -d -o ddev -g ddev -m 700 /var/lib/ddev-mcp
   ```
9. **Server and config**, root-owned:
   ```sh
   sudo install -o root -g root -m 755 ddev-mcp /usr/local/libexec/ddev-mcp
   sudo install -o root -g root -m 644 examples/ddev-mcp.json /etc/ddev-mcp.json   # then edit
   ```
10. **sudo rule** (`examples/sudoers`, mode 440, check with `visudo -cf`):
    ```
    agent ALL=(ddev) NOPASSWD: /usr/local/libexec/ddev-mcp ""
    ```
    The `""` allows the command with no arguments only.
11. **Database imports** (optional). An intake folder that the agent's user can't write, and a clean-up folder owned by root:
    ```sh
    sudo install -d -o root -g ddev -m 750 /srv/intake
    sudo install -d -o root -g root -m 755 /etc/ddev-mcp
    sudo install -d -o root -g root -m 755 /etc/ddev-mcp/sanitize
    sudo install -o root -g root -m 644 examples/sanitize/all.sql /etc/ddev-mcp/sanitize/all.sql
    ```
    Set `intakeDir` and `sanitizeDir` in the config. Make `/srv/intake/<project>/` for each project: the folder must exist and must not be writable by group or others. Put each dump in it, owned by `ddev`, mode `600`, so only the server reads it.
12. **Register it** for the agent's user, for example in Claude Code:
    ```sh
    claude mcp add --scope user ddev -- /usr/bin/sudo -n -u ddev /usr/local/libexec/ddev-mcp
    ```
    Then allow tools one by one (`mcp__ddev__wp`, `mcp__ddev__ddev_start`, …).

Processes of the agent's user that started before step 5 don't have the new group until they restart.

Projects made by hand have no registry entry and are refused. Make them again with `ddev_create`.

## Config

`/etc/ddev-mcp.json`, owned by root, mode `644`. Unknown keys and wrong types are an error. All keys are optional, and without the file the defaults apply.

| Key | Default | |
|---|---|---|
| `projectsDir` | `/srv/projects` | Absolute path |
| `stateDir` | `/var/lib/ddev-mcp` | Absolute path. Project registry |
| `previewHost` | `127.0.0.1` | Lowercase host in `DDEV_PRIMARY_URL`, for example a VPN address. `{project}` becomes the project name, for example `{project}.dev.internal` |
| `previewPort` | `true` | Put the port in `DDEV_PRIMARY_URL`. Set `false` when a reverse proxy on port 80 sends each host name to its project port |
| `portMin`, `portMax` | `3000`, `3999` | Allowed preview ports |
| `projectTypes` | `wordpress`, `php` | Allowed in `ddev_create` |
| `phpVersions` | `8.2`, `8.3`, `8.4` | |
| `databases` | `mariadb:10.11`, `mariadb:11.4`, `mariadb:11.8` | |
| `ddev` | `/usr/bin/ddev` | Absolute path |
| `dockerHost` | none | `DOCKER_HOST` for ddev |
| `logFile` | `~/ddev-mcp.log` | Of the server user. Absolute path |
| `timeoutSeconds` | `900` | Per ddev command; `ddev_clone` shares one deadline for the whole call. At most `2147448` |
| `maxOutput` | `60000` | Characters per result |
| `intakeDir` | none | Absolute path. Turns on `ddev_import_db` |
| `sanitizeDir` | none | Absolute path. Clean-up SQL for `ddev_import_db`. Required with `intakeDir` |
| `cloneMaxBytes` | `21474836480` (20 GiB) | Most bytes of files that `ddev_clone` copies. Sparse files count with their full size |
| `cloneMaxFiles` | `500000` | Most files, folders and symlinks that `ddev_clone` copies |
| `blockedLogins` | `admin`, `administrator`, `root`, `test`, `tester`, `testuser`, `demo`, `user`, `guest`, `wordpress`, `snapshots` | User names that WordPress refuses for new users. Exact names, any letter case. At most 60 characters, with single spaces only between other characters. `[]` turns it off |

`ddev_create` also sets `bind_all_interfaces`, `DDEV_PRIMARY_URL=http://<previewHost>:<port>` (`http://<previewHost>` when `previewPort` is `false`) and `WP_CLI_ALLOW_ROOT=1` (container root is how rootless works).

Files `ddev_create` adds in `.ddev`, besides `docker-compose.ddev-ro.yaml`:

- `docker-compose.ddev-hosts.yaml`, when `previewPort` is `false` and `previewHost` is a name: the project's host names (and `<subdomain>.<host>` for each of `subdomains`) resolve to `127.0.0.1` in the web container. WordPress requests to its own URL (WP-Cron, Site Health) then reach the container's web server. Containers usually have no DNS for these names. Also put the names in the containers' `NO_PROXY` when they use a proxy.
- `nginx/production-media.conf`, when `production_url` is set: a request for a file that isn't in the local `wp-content/uploads` gets a `302` to the same path on production, so the local site needs no copy of the media. Each subdomain goes to the same subdomain of the production host. The file also sends `Referrer-Policy: same-origin`, because sites with hotlink protection refuse media requests that carry another site's Referer.
- `ddev-mcp-logins.php` and `php/ddev-mcp-logins.ini`, when `blockedLogins` has names: PHP runs the file before every script, and it adds the names to WordPress's `illegal_user_logins` filter. WP-CLI, wp-admin and plugins that use `wp_insert_user()` get "Sorry, that username is not allowed." Every tool that can start containers also writes the files, so older projects get them on the next start. A project that already runs gets them on the next `ddev_start` or `ddev_restart`. `wp core install` with a blocked `--admin_user` reports success but makes no user. A second `wp core install` does not help, because WordPress is installed by then: run `wp user create <name> <email> --role=administrator`. The default post and pages then have no author: set one with `wp post update <id> --post_author=<user id>`. A user that already has a blocked name keeps working: login, password reset and profile updates. The WordPress test suite (`WP_TESTS_DOMAIN` is defined) can use every name, because it installs its site with `admin`. `ddev xhprof on` keeps working. This stops a careless command, not a determined one: SQL, `php -n` and another `auto_prepend_file`, for example in a `.user.ini` of the site, go around it.

DDEV rewrites `wp-config.php` on start while the file has the `#ddev-generated` line. Remove that line before changing `wp-config.php`. `disable_settings_management: true` stops DDEV from writing `wp-config.php` and `wp-config-ddev.php` at all, for example when the repository is the whole site root.

## Tests

```sh
npm test
```

## License

MIT
