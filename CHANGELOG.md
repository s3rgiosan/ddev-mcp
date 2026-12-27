# Changelog

## [Unreleased]

## [1.1.0] (2026-12-27)

### Added

- WordPress refuses new users with a generic name, such as `admin`, `test` or `demo`, in every project. `blockedLogins` in the config holds the names, and `[]` turns it off. Projects that exist get the block the next time a ddev-mcp tool starts their containers. Projects that already run get it on the next `ddev_start` or `ddev_restart`. Users that already have such a name keep working. The WordPress test suite can still use every name.

## [1.0.1] (2026-12-18)

- The group write fix after container commands now leaves files and folders without group read as they are, so files that a script made private stay private.

## [1.0.0] (2026-12-18)

- First stable release. One-file MCP server (Node.js 20 or later, no dependencies) that runs as the user that owns the rootless Docker daemon, so the agent never gets Docker access.
- Tools: `ddev_list`, `ddev_describe`, `ddev_create`, `ddev_start`, `ddev_stop`, `ddev_restart`, `ddev_logs`, `wp`, `composer`, `npm`, `exec`, `ddev_clone` and `ddev_delete`, plus `ddev_import_db` when `intakeDir` is set.
- Only projects that `ddev_create` or `ddev_clone` made are accepted, through a registry in `stateDir`. Before each command, the server checks the project folder, the `.ddev` tree, the docroot and the read-only mount of `.ddev` in the web and db containers.
- `ddev_clone` makes a second site of a project with a copy of its files and database, and stages git work trees for `git worktree add`. `ddev_delete` deletes only clones.
- `ddev_import_db` imports a dump that the agent cannot read and runs root-owned clean-up SQL in the same call. The site answers 503 until the clean-up ends. `examples/sanitize/all.sql` is a starting point for WordPress.
- At start, the server refuses an unsafe setup: a config file that root does not own or that others can write, a `projectsDir` mount without `nosuid` and `nodev`, or a home folder of the server user that is open to the group or others.
- Commands run with `spawn`, a fixed environment, a timeout and an output cap, one tool call at a time. Every call is logged.

[Unreleased]: https://github.com/s3rgiosan/ddev-mcp/compare/1.1.0...HEAD
[1.1.0]: https://github.com/s3rgiosan/ddev-mcp/compare/1.0.1...1.1.0
[1.0.1]: https://github.com/s3rgiosan/ddev-mcp/compare/1.0.0...1.0.1
[1.0.0]: https://github.com/s3rgiosan/ddev-mcp/releases/tag/1.0.0
