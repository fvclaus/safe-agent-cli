// Loaded before every test file (bunfig.toml). Tests create real git
// repositories; without this, the user's global git config would apply to them
// and run their hooks on every commit, checkout and worktree.
process.env['GIT_CONFIG_GLOBAL'] = '/dev/null';
process.env['GIT_CONFIG_SYSTEM'] = '/dev/null';
