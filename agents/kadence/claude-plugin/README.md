# Kadence for Claude Code

This plugin gives Claude Code a skill for reading and updating the project's
task journal in Git. Install the CLI with `npm install -g kadence`. In a new
project, run `kadence init` to create the journal. If the repository already
has a `.kadence/` directory, you can start with `kadence prime`.

Install the plugin in Claude Code.

```text
/plugin install kadence --marketplace bogutskiandriy/kadence
```

After installing the plugin, ask Claude to find the reason for a decision or
show which tasks are ready. The skill uses the local CLI. It adds no hooks.

## Updating the plugin icon

From the Kadence repository root, run `node scripts/agent-package.mjs` to
copy `agents/kadence/icon.png` into the plugin. Add `--check` to verify
the generated files without writing them.

The 1024 × 1024 PNG comes from `assets/icon.svg` in `kadence-site` at
commit `0077756`. To reproduce it, run the following command in that
checkout with Sharp 0.35.6, then copy the resulting `icon.png` to
`agents/kadence/` and regenerate the plugin.

```sh
node -e "require('sharp')('assets/icon.svg', { density: 2304 }).png().toFile('icon.png')"
```
