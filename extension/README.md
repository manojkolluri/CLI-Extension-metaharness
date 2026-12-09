# Meta Harness

Open this folder in Cursor and press F5 (Run Meta Harness). In the Extension Development Host, run **Meta Harness: Open Agent** from the Command Palette.

The window talks to two harnesses the way Orca does:

- Cursor: `cursor-agent --disable-auto-update acp` over the Agent Client Protocol.
- Claude Code: `claude` stream-json, with `control_request` for tool approval.

Both run as one exclusive stdio child in the open folder. Install `cursor-agent` and `claude` on your PATH before you send a prompt.
