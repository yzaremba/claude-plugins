# claude-plugins

Claude Code plugins (mods), and the marketplace that installs them.

## statusline

Draws the main status line and each agent's row in the agent list, in place of the `statusLine` and `subagentStatusLine` settings.

The main status line:

    model effort | folder | tokens | ctx % | age | cache | repo | sprint

The folder is the git worktree the session last worked in, else the session's own folder. The cache item gives the time left of the prompt cache's lifetime and the share of input read from it.

An agent's row:

    name | model effort | label | folder | tokens | ctx % | end status | age | cache | repo | sprint

Folder, repo and sprint show only where they differ from the main line's. The label is cut so that the items after it stay visible.

Install, at the prompt of a terminal session (answer `y` to add the marketplace, then pick a scope):

```
/plugin install statusline --marketplace yzaremba/claude-plugins
```

After installing, remove the `statusLine` and `subagentStatusLine` entries from `settings.json`, in each one where a machine has two (WSL and Windows). Otherwise Claude Code keeps running the script, though the mod replaces what it draws.

Keep the `PostToolUse` hook that runs the statusline script's `track` mode in `settings.json`. It records which worktree the session and each agent work in, in `~/.claude/session-wt`; the mod only reads those records. The script file itself has to stay where it is, because this hook runs it.

## Developing

```
claude plugin validate plugins/statusline
claude --plugin-dir plugins/statusline
```
