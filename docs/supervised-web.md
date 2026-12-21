# Supervised public web research

Run `node scripts/supervised-web.ts` from this checkout in an interactive terminal.
For a larger result use `node scripts/supervised-web.ts medium`. Short is the default.
The launcher requires Git, Node 22.19+ with npm, Pi and the local Pi gateway configuration.
Only the approved gateway and Qwen4 are selected. No global extensions or project settings are installed.

The launcher builds the exact `webRevision` in the script from the
[AGPL-3.0-only public fork](https://github.com/berlinguyinca/pi-web-agent) in a fresh temporary home.
The Pi gateway key is written privately after the build. The child environment excludes GitHub
credentials and SSH agents. Session history, MCP, built-in tools and extension discovery are disabled.
The Pi flag `--no-approve` ignores project-local files. It leaves the web confirmation prompt active.
Use `/quit` to exit and clean up. An abrupt process or host failure may leave a private temporary directory.

Ask for public sources. Check the proposed query and URLs before confirming. Each approval covers
the complete research operation, including secondary fetches, Chromium and public Git clones.
Choose No to decline. Never submit private data. DuckDuckGo requires no key. Check the linked sources
and caveats before relying on the result. Some sites will block automated requests.

This tool runs with the operator's OS permissions. An isolated environment does not sandbox network
access or files. Keep it out of cron, unattended sessions and nightly workers. Any future unattended
integration requires a separate sandbox review under #815. Do not copy the fork into this repository.
