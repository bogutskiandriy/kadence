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
