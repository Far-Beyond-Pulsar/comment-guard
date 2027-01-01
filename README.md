# Comment guard

Attackers answer new issues with a fake fix: a command that downloads a script and runs it. This action hides such
comments when an outsider posts them, warns the thread, and alerts the owners on GitHub and Discord.

## Adding it to a repository

Run `scripts/add-to-repositories.sh --apply NAME`, or without a name for every public repository that lacks it. It copies
[`.github/workflows/comment-guard.yml`](.github/workflows/comment-guard.yml) there. Nothing else is needed. Every repository follows this one's `main`, so a change here reaches
all of them.

That file only calls the job in
[Pulsar-Native's `comment-guard.yml`](https://github.com/Far-Beyond-Pulsar/Pulsar-Native/blob/main/.github/workflows/comment-guard.yml),
pinned to a commit. To change the job, change it there, move the pin here and run the script with
`--replace --apply`.

The action does nothing in a repository of another owner. To use it elsewhere, fork this repository and edit
`alert.json`.

## What it does

1. Somebody writes or edits a comment, a review, a discussion or an issue.
2. `src/detect.mjs` looks for commands that download and run code: PowerShell, cmd and Unix shells, one-line scripts,
   Windows tools such as `mshta`, encoded or split-up commands, and password-protected downloads.
3. `src/guard.mjs` leaves the author alone if they are a member, a collaborator, a past contributor, an installed app,
   or have write access.
4. Otherwise it hides the comment and posts one notice per author in that thread. The notice never repeats what was
   written.

GitHub cannot hide the text of an issue, a pull request or a discussion, so those only get the notice.

Hiding is not deleting: a maintainer can choose **Unhide** in the comment's menu, and the guard then leaves that
comment alone unless its author edits it.

Reviews of pull requests from forks need another way, because GitHub gives their events a read-only token. Every other
event also looks for such reviews from the last three hours. A sweep on a schedule reads everything from the last day.
It is set to run hourly, but GitHub can start it hours late.

## Who is told

[`alert.json`](alert.json) says who, for every repository:

- `github`: the logins the notice mentions.
- `discordRole`: the id of the Discord role to ping, in quotes, or `null` to ping nobody. To copy the id, turn on
  Developer Mode in Discord, then right-click the role.

The guard posts to Discord when the organization secret `COMMENT_GUARD_DISCORD_WEBHOOK` holds the address of a channel's
webhook. The message says where the comment is and who wrote it, and nothing of what it said. Without the secret only
GitHub is told. To try it, run the workflow by hand with "Only post a test message to Discord". Anyone who has the
address can post in the channel, so it belongs in the secret and nowhere else.

`github` lists people and not a team, because a workflow's own token cannot see the organization's teams, so its mention
of one notifies nobody. That would take a token that can read the organization's members.

## What it does not catch

- The time before the comment is hidden, and the email GitHub has already sent. It is a few seconds when a machine is
  free, and longer when the organization's builds use all of them.
- A command disguised in a way the rules don't know, a plain link to malware, or a harmful package or repository named
  by its ordinary name.
- Comments on a commit: hiding those needs permission to write code, which the guard should not have.

## Rules for changing it

- What people write is data. Read it from the event file or the API, and never put it in a `run:` line, a workflow
  expression or a posted message.
- The action has no dependencies. Keep it on Node's standard library.
- A new rule comes with an attack and a harmless look-alike in `test/detect.test.mjs`. Use `.example` addresses only.

```
node --test test/*.test.mjs
```
