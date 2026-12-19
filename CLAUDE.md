## Worktrees

Create git worktrees from this checkout as ../summarizer-<feature>, on a branch named <feature>:

    git worktree add ../summarizer-<feature> -b <feature>

Gitignored setup doesn't come with the worktree. From inside the new worktree:

    ln -s ../../../summarizer/servers/cloud/.env servers/cloud/.env
    bun install

The repo is one Bun workspace, so that installs the client, both servers and the two packages under packages/. Bun only installs packages and runs scripts; everything runs on Node. Tests are `bun run test`, never `bun test`, which is Bun's own test runner. A dependency's install script runs only if `trustedDependencies` in package.json lists it, so a new package that needs one goes there.

In the sandbox, run it as `SKIP_INSTALL_SIMPLE_GIT_HOOKS=1 bun install`: the root's prepare script would otherwise rewrite the git hooks every worktree shares. It reports blocked postinstalls for esbuild and @openrouter/sdk; neither needs one. Bun's cache, `BUN_INSTALL_CACHE_DIR` in /etc/sandbox-persistent.sh, sits in the worktrees' parent folder, on the same disk, so each worktree's node_modules is hard links to it rather than another copy.

Remove a finished worktree with `git worktree remove ../summarizer-<feature>`, not by deleting the folder.

## Porting cloud changes to local

`servers/local` is ported from the cloud server by hand, and both keep their code in `src/` under the same folder names. The `local-synced` tag is the last cloud commit that was ported, so what's left is:

    git log --no-merges local-synced..main -- servers/cloud
    git diff -M local-synced..main -- servers/cloud

Some of it is already in local, where a commit changed both servers, and some is cloud-only on purpose (accounts, guests, tiers, storage, scaling). Chat context handling is never ported: Claude Code and Codex own it. When the port is done, move the tag to the `main` commit it covered, with `git tag -f -a local-synced <commit>`.

## Message edits

On both cloud and local, accepting an edit intentionally deletes the original message and everything after it before generation starts. The deletion stands even if generation fails or the user stops it. Don't flag this as data loss or defer deletion until the replacement saves. An edit rejected during validation must leave the history intact.

## Checks

`bun run knip` from the root finds unused files, exports and dependencies. Open work is in [TODO.md](TODO.md).

## Testing in a browser

To check a change in the running app, sign in as the test user: `TEST_USER_EMAIL` and `TEST_USER_PASSWORD` in Doppler's dev config, a WorkOS staging account that signs in with a password. Never use the owner's own account. [BROWSER_QA.md](BROWSER_QA.md) has the steps, including what a Docker sandbox needs before the sign-in page loads.

## What I need from you

End every turn where you're blocked on me, or where the next step needs me, with a short "**What I need from you**" section. Numbered, one concrete action or decision per item: exactly what to do, where (which site, app, file or person), and what to send back. e.g. "Open the Convex dashboard, add `OPENAI_API_KEY` under Settings → Environment Variables, then reply 'done'", not "I need the API key set up".

If there are several, put the quickest or most blocking one first, and say what you'll get on with in the meantime.

If you don't need anything from me, say "Nothing needed from you right now", and say whether the work is finished or still going.

Never bury a request for me in the middle of a long update.
