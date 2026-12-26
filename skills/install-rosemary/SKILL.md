---
name: install-rosemary
description: Install and integrate @alysium/rosemary in a Node.js chat app, or finish and verify an existing Rosemary setup. Use for requests to add Rosemary conversation memory, connect its search or compaction, or check a Rosemary installation.
---

# Install Rosemary

Make the smallest working change in the app's actual chat path. Keep the existing model client, database, authorization and streaming behavior. If the user asked only to install the package, stop after the package check. For a demo without an app, use a disposable Node.js project and the offline check.

## Find the integration point

Find the server package that owns the model call, its package manager and lockfile, where it loads ordered chat history, and where it commits a completed reply. Follow one message through those steps. Check for existing Rosemary code before adding anything. In a monorepo, run checks against that package. Use a Node.js server runtime supported by the package (20.19+ on 20.x, 22 or 24 for 1.0).

If the app has only a browser client or an incompatible runtime, explain where a server boundary is needed. Ask a focused question only if choosing the target or changing infrastructure requires a decision.

## Install the SDK

Use `@alysium/rosemary` and its root export `createChatMemory`. Preserve a compatible existing install. Otherwise add it as a runtime dependency with the app's package manager, for example `npm install @alysium/rosemary`. Respect the workspace's version policy and lockfile. The Vercel AI SDK is optional. Keep the app's existing model client.

If the user explicitly supplies a local package, verify its name, version, engines and exports first. If installation fails, check the workspace and configured registry, then report the specific blocker. Never substitute another package with a similar name.

Run `node "<skill-directory>/scripts/verify.mjs" "<app-directory>"` using this skill's actual location and the directory containing the app's `package.json`. The script checks the installed package with a synthetic chat offline. Expect `PASS R-17` and a rejected stale lookup. A failure is a reason to check resolution and API compatibility before editing the app.

## Wire the chat

Read [the client guide](references/clients.md) for plain JavaScript, AI SDK 6 or 7, streaming and tools. Read [the storage guide](references/storage.md) when adding search, compaction or persistence.

1. Authorize the chat and load the complete prior transcript in order. Pass the latest message once, separately. If the app already saved it, use the known message ID or sequence to split it off. Preserve intentional identical messages.
2. Choose features from the user's request and the app's capabilities. Use authorized transcript search when available. Enable summaries with a durable record store and a supported writer. Explicitly disable missing features. A recent-only setup cannot retrieve omitted facts. Call that out and keep requested work open if a prerequisite is missing.
3. Use the app's real model ID and limits. For a shared window pass the same positive `maxOutputTokens` to memory and generation. Keep the app's existing budget. Omission reserves nothing. An explicit zero is invalid. Never transfer the verifier's forced limits to the app.
4. Prepare before generation. Handle refusals without bypassing the input budget. Send instructions separately with the prepared messages. Preserve existing tools. Save only the original new message and the complete generated exchange, exactly once. If `recordDue`, compact after the save with the updated transcript.
5. Preserve disabled-history and deletion policies. Keep analytics optional. Use synthetic fixtures and the existing test harness. Live billing, migrations against shared databases, deployments and analytics activation need their own authorization.

## Prove the integration

Run the app's relevant checks, including a test through its actual handler or service with a fake model. The package check alone cannot prove the app uses Rosemary.

- Check the model receives the latest message once, instructions and existing tools survive, and temporary search or summary messages stay out of storage. A refused turn must not trigger an unbounded model request.
- For search, force omission **in the test only**. Recover a known older quote from the right source, then reject a stale or inaccessible source. Include another chat with a different value.
- For compaction, trigger an early save with a scripted writer. Reopen the chat, prove the record is reused and check that stale writes fail. For streams, also test cancellation. Repeat setup without duplicating dependencies, writes or wrappers.

Report what changed, installed version and source, enabled features, actual verification results and remaining setup. Explain how to revert the integration using the app's existing switch or the specific dependency and handler changes. Preserve original history, user edits and existing data.
