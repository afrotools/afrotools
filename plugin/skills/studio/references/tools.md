# Two optional tools

Two tools make the design and the build better. Studio works without them: say so. The user installs
them; you never run these commands yourself, even after a yes.

| Tool | What it brings | Already there when | What the user types in Claude Code |
|---|---|---|---|
| **Playwright** | you see every screen as their customers will, at a phone's width, and fix it before they look. Free, uses the Chrome already on the computer | a tool named `mcp__playwright__*` or `mcp__plugin_playwright_playwright__*` is listed | `/plugin install playwright@claude-plugins-official` |
| **Impeccable** | a design specialist that designs the screens and critiques them. Free, but uses more tokens in the design phase | a skill named `impeccable` or `impeccable:*` is listed | `/plugin marketplace add pbakaus/impeccable`, then `/plugin install impeccable@impeccable` |

## The offer: one message, once

1. Keep only the tools that are neither already there nor already offered (`playwright_offered`,
   `impeccable_offered`).
2. **Before any message, in the state file**, set `playwright_offered` and `impeccable_offered` to `true`
   for each tool you are about to offer and each one already there: the user may install and restart
   without answering you. If no tool is left to offer, say nothing about tools and go on. Leave `impeccable_use` at
   `unasked`; the design phase asks once if Impeccable is there by then.
3. Then one message: each remaining tool by its real name, even with `level: explain`, with one sentence on
   what it brings; its commands, one per line, ready to copy; and that they can simply say "continue"
   ("continuer" in French) to go on, with or without them. Do not push, and do not ask a second question.
4. Say that after installing, one restart is needed: close and reopen Claude Code in this folder and type
   `/afrotools:studio`; the state file keeps where they are. If `/plugin` does not work where they are, or
   an install fails, go on without the tool.

Whatever the state file says, check that a tool is listed before using it.
