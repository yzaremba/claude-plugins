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

Update to the latest version, from a shell, then restart Claude Code:

```
claude plugin marketplace update yzaremba
claude plugin update statusline@yzaremba
```

The first command refreshes the marketplace's copy of this repository; the second replaces the installed mod with the marketplace's. It goes by the `version` in the mod's `plugin.json`: where that equals the installed version it reports that the mod is already at the latest version and changes nothing.

After installing, remove the `statusLine` and `subagentStatusLine` entries from `settings.json`, in each one where a machine has two (WSL and Windows). Otherwise Claude Code keeps running the script, though the mod replaces what it draws.

The mod itself records which worktree the session and each agent work in: after each tool call that names a path in one, it writes the worktree's root to a file in `~/.claude/session-wt`.

Up to 0.1.1 a `PostToolUse` hook in `settings.json` wrote those records, by running the statusline script's `track` mode. From 0.2.0 on neither is needed: update the mod, restart every open session, then remove that hook entry (in each `settings.json`) and the script file. On a machine with two installs (WSL and Windows), first update the mod and restart the sessions on both sides, and only then remove anything: WSL's script is a symlink to the Windows file, so removing that early breaks the side still on 0.1.1.

## Developing

```
claude plugin validate plugins/statusline
claude --plugin-dir plugins/statusline
```

Raise `version` in `plugins/statusline/.claude-plugin/plugin.json` with every change that installed copies should receive: `claude plugin update` compares versions and skips a mod whose version has not changed.
