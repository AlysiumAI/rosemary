# Install Rosemary with a coding agent

The [install-rosemary skill](../skills/install-rosemary/SKILL.md) helps an agent find your chat handler, install the SDK, connect your existing database and test a lookup. It works with plain Node.js clients and the optional Vercel AI SDK. You can also [install Rosemary yourself](getting-started.md).

## Ask your agent to install Rosemary

Open your app in Codex or Claude Code and paste the following request. The skill gives your agent instructions for working in your app. The SDK runs on your server.

```text
Install the install-rosemary skill from https://github.com/AlysiumAI/rosemary
in this project. Use it to install @alysium/rosemary and connect it to
my chat handler. Keep my database, model client and access checks.
Run the offline verifier, then test my chat handler with a fictional
booking code. Show that a different conversation cannot retrieve it.
```

## Install the skill from a terminal

Run the [skills CLI](https://github.com/vercel-labs/skills) from your project directory. Choose the command for your agent.

**Codex**

```sh
npx skills add AlysiumAI/rosemary --skill install-rosemary -a codex --copy
```

**Claude Code**

```sh
npx skills add AlysiumAI/rosemary --skill install-rosemary -a claude-code --copy
```

Start a new chat in your app. In Codex, type `$install-rosemary Add memory to my chat and run the offline check.` In Claude Code, start the same request with `/install-rosemary`.

If you already installed the SDK with `npm install @alysium/rosemary`, you can also copy `node_modules/@alysium/rosemary/skills/install-rosemary` into `.agents/skills/` for Codex or `.claude/skills/` for Claude Code. Copy the entire folder, including `scripts` and `references`. Check for an existing copy before replacing it.

## Verify the result

From the server package where you installed Rosemary with npm, run the included offline verifier. In a workspace with hoisted dependencies, adjust the path to `node_modules` and keep the final `.` pointing at the server package.

```sh
node node_modules/@alysium/rosemary/skills/install-rosemary/scripts/verify.mjs .
```

```text
PASS R-17 recovered from m2. Stale lookup rejected. Offline SDK check only.
```

The verifier also prints your installed SDK and Node.js versions. It excludes the original message from the input, retrieves it through the search tool, then retries with the source unavailable. It uses synthetic data and makes no model calls.

**Check your own app too.** Ask the agent to show the test that exercises your chat handler. Check that the user's message is saved once, other chats stay private and the model gets the right quote. If summaries are enabled, check that the next turn reuses a saved record. The [testing guide](testing.md) covers concurrent updates and revoked access.

## Troubleshooting

- **Package missing.** Run `npm ls @alysium/rosemary` from the server package. Check your registry and workspace before reinstalling.
- **Search works in the verifier but not in the app.** Check [the index and source reader](search.md#connect-an-index). Automatic search may skip a turn when all messages fit.
- **No saved summary.** Check the [writer and store](compaction.md#what-your-chat-needs). Summaries can incur provider charges. An app can use transcript search without them.
- **Remove the skill.** Remove only the installed project skill using your skill manager. To remove Rosemary from the app, separately revert its chat integration and dependency changes. Keep the original transcript.
