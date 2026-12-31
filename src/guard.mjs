// Hides comments by outsiders that contain a download-and-run command, and says so in the thread.
//
// What people wrote reaches this script only as JSON, from the event file and the API. It is never put in
// a command, a workflow expression or a posted message.

import { findDownloadAndRun } from "./detect.mjs";
import { discordMessage } from "./discord.mjs";

const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"]);
const TRUSTED_PERMISSIONS = new Set(["admin", "maintain", "write"]);
const HOUR = 60 * 60_000;
const SWEEP_HOURS = 24; // far longer than the schedule, because GitHub starts scheduled runs hours late or skips them
const REVIEW_SWEEP_HOURS = 3;
const MARKER = /<!-- comment-guard author=(\S+) items=(\S+) -->/;

/** The few GitHub calls the guard makes. */
export function createClient({ token, repository, apiUrl = "https://api.github.com", graphqlUrl = `${apiUrl}/graphql` }) {
  async function call(url, method, body) {
    const response = await fetch(url, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "comment-guard",
        "x-github-api-version": "2022-11-28",
      },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      const error = new Error(`${method} ${new URL(url).pathname} answered ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }
  const rest = (method, path, body) => call(`${apiUrl}/repos/${repository}${path && `/${path}`}`, method, body);
  return {
    rest,
    async list(path) {
      const items = [];
      for (let page = 1; ; page++) {
        const batch = await rest("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
        items.push(...batch);
        if (batch.length < 100) return items;
      }
    },
    async graphql(query, variables) {
      const { data, errors } = await call(graphqlUrl, "POST", { query, variables });
      if (errors?.length) throw new Error(`GraphQL: ${errors.map((error) => error.message).join("; ")}`);
      return data;
    },
  };
}

/**
 * One thing somebody wrote. `hideable` is false for the text of an issue, pull request or discussion:
 * GitHub can hide comments and reviews only. `thread` is where the notice goes.
 */
function item(source, thread, hideable) {
  return {
    id: source.node_id,
    url: source.html_url,
    text: [source.title, source.body].filter(Boolean).join("\n"),
    author: source.user?.login ?? "ghost",
    isBot: source.user?.type === "Bot",
    association: source.author_association,
    thread,
    hideable,
  };
}

/** What the event is about, or null when there is nothing to read. */
export function itemFromEvent(event) {
  const issueThread = (issue) => ({ kind: "issue", number: issue.number });
  const discussionThread = (discussion) => ({ kind: "discussion", id: discussion.node_id });
  if (event.discussion) {
    const thread = discussionThread(event.discussion);
    return event.comment ? item(event.comment, thread, true) : item(event.discussion, thread, false);
  }
  const issue = event.issue ?? event.pull_request;
  if (!issue) return null;
  const written = event.comment ?? event.review;
  return written ? item(written, issueThread(issue), true) : item(issue, issueThread(issue), false);
}

/** Whether the event is about a pull request from a fork, for which GitHub hands out a read-only token. */
export function isFromFork({ pull_request: pull, repository }) {
  return Boolean(pull) && pull.head.repo?.full_name !== repository.full_name;
}

/**
 * The pull requests of a repository without issues, and what was said in them. GitHub answers 404 there when
 * asked for the issues and their comments, which hold those of pull requests elsewhere.
 */
async function recentPulls(client, since) {
  const pulls = [];
  for (let page = 1; ; page++) {
    const batch = await client.rest("GET", `pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`);
    const recent = batch.filter((pull) => new Date(pull.updated_at) >= since);
    pulls.push(...recent.map((pull) => ({ ...pull, pull_request: {} })));
    if (recent.length < 100) break;
  }
  const comments = [];
  for (const { number } of pulls) {
    comments.push(...(await client.list(`issues/${number}/comments?since=${since.toISOString()}`)));
  }
  return [pulls, comments];
}

/** Everything written in issues and pull requests since `since`, or only the reviews and their comments. */
async function recentItems(client, since, { reviewsOnly }) {
  const query = `since=${since.toISOString()}`;
  const threadOf = (url) => ({ kind: "issue", number: Number(url.split("/").pop()) });
  // A repository can have either turned off, and GitHub then answers 404 when asked for them.
  const { has_issues: hasIssues, has_pull_requests: hasPulls = true } = await client.rest("GET", "");
  const [[issues, comments], reviewComments] = await Promise.all([
    hasIssues
      ? Promise.all([
          client.list(`issues?state=all&${query}`),
          reviewsOnly ? [] : client.list(`issues/comments?${query}`),
        ])
      : hasPulls
        ? recentPulls(client, since)
        : [[], []],
    hasPulls ? client.list(`pulls/comments?${query}`) : [],
  ]);
  const items = [
    ...(reviewsOnly ? [] : issues).map((issue) => item(issue, { kind: "issue", number: issue.number }, false)),
    ...(reviewsOnly ? [] : comments).map((comment) => item(comment, threadOf(comment.issue_url), true)),
    ...reviewComments.map((comment) => item(comment, threadOf(comment.pull_request_url), true)),
  ];
  for (const { number } of issues.filter((issue) => issue.pull_request)) {
    const reviews = await client.list(`pulls/${number}/reviews`);
    items.push(
      ...reviews
        .filter((review) => new Date(review.submitted_at) >= since)
        .map((review) => item(review, { kind: "issue", number }, true)),
    );
  }
  return items;
}

async function isTrusted(client, { author, isBot, association }) {
  // An app can only write here after an owner installed it.
  if (isBot || TRUSTED_ASSOCIATIONS.has(association)) return true;
  // A member who keeps the membership private looks like an outsider in `author_association`.
  try {
    const { permission } = await client.rest("GET", `collaborators/${encodeURIComponent(author)}/permission`);
    return TRUSTED_PERMISSIONS.has(permission);
  } catch (error) {
    if (error.status !== 404) console.log(`Could not read the permission of the author: ${error.message}`);
    return false;
  }
}

/** The guard's own notices in a thread. Only the bot's comments count, so nobody else can forge one. */
async function readNotices(client, thread) {
  let comments;
  if (thread.kind === "discussion") {
    const { node } = await client.graphql(
      `query($id: ID!) { node(id: $id) { ... on Discussion { comments(last: 100) { nodes { id body author { __typename login } } } } } }`,
      { id: thread.id },
    );
    comments = node.comments.nodes.map(({ id, body, author }) => ({
      id,
      body,
      byGuard: author?.__typename === "Bot" && author.login === "github-actions",
    }));
  } else {
    comments = (await client.list(`issues/${thread.number}/comments`)).map(({ id, body, user }) => ({
      id,
      body,
      byGuard: user?.type === "Bot" && user.login === "github-actions[bot]",
    }));
  }
  return comments.flatMap(({ id, body, byGuard }) => {
    const marker = byGuard && MARKER.exec(body);
    return marker ? [{ id, body, author: marker[1], items: marker[2].split(",") }] : [];
  });
}

const markerFor = (author, items) => `<!-- comment-guard author=${author} items=${items.join(",")} -->`;

const HEADLINES = {
  hidden: "A comment here was hidden",
  visible: "Be careful with a comment here",
  opening: "Be careful with the text that opens this thread",
};

/** `logins` are the people to mention. `state` is a key of `HEADLINES`: what became of the text. */
export function noticeFor({ id, url, author }, reason, logins, state) {
  return [
    `⚠️ **${HEADLINES[state]}: it ${reason}.**`,
    "",
    "Do not run it, and do not give it to an AI agent. We never ask you to paste a command from a comment. " +
      "Fake fixes like this are used to steal passwords and keys. If you already ran it, disconnect that computer " +
      "from the internet and change your passwords from another one.",
    "",
    `${logins.map((login) => `@${login}`).join(" ") || "Maintainers"}, please check [what \`${author}\` wrote](${url}). ` +
      "If it is an attack, delete it and report the account. " +
      (state === "hidden"
        ? "If it is harmless, choose **Unhide** in the comment's menu."
        : "It could not be hidden, so it is still visible."),
    "",
    markerFor(author, [id]),
  ].join("\n");
}

async function postNotice(client, target, reason, logins, state, notices) {
  const { thread } = target;
  const earlier = notices.find((notice) => notice.author === target.author);
  if (earlier?.items.includes(target.id)) return;
  if (earlier) {
    // One notice for each author in a thread, so that a flood of comments does not become a flood of alerts.
    const body = earlier.body.replace(
      MARKER,
      () => `Also ${state === "hidden" ? "hidden" : "found, and still visible"}: ${target.url}\n\n${markerFor(earlier.author, [...earlier.items, target.id])}`,
    );
    if (thread.kind === "discussion") {
      await client.graphql(
        `mutation($id: ID!, $body: String!) { updateDiscussionComment(input: { commentId: $id, body: $body }) { comment { id } } }`,
        { id: earlier.id, body },
      );
    } else {
      await client.rest("PATCH", `issues/comments/${earlier.id}`, { body });
    }
    return;
  }
  const body = noticeFor(target, reason, logins, state);
  if (thread.kind === "discussion") {
    await client.graphql(
      `mutation($id: ID!, $body: String!) { addDiscussionComment(input: { discussionId: $id, body: $body }) { comment { id } } }`,
      { id: thread.id, body },
    );
  } else {
    await client.rest("POST", `issues/${thread.number}/comments`, { body });
  }
}

async function hide(client, id) {
  const { node } = await client.graphql(
    `query($id: ID!) { node(id: $id) { ... on Minimizable { isMinimized } } }`,
    { id },
  );
  if (node.isMinimized) return;
  await client.graphql(
    `mutation($id: ID!) { minimizeComment(input: { subjectId: $id, classifier: ABUSE }) { minimizedComment { isMinimized } } }`,
    { id },
  );
}

/**
 * Reads one item and acts on it. Answers the reason when it was a download-and-run command.
 *
 * `alert` is what `alert.json` holds. `tellDiscord` posts a message there.
 */
export async function check(client, target, { alert, tellDiscord, isSweep = false }) {
  const reason = findDownloadAndRun(target.text);
  if (!reason || (await isTrusted(client, target))) return null;
  let notices;
  if (isSweep) {
    // Already handled. If it is visible now, a maintainer chose to show it again.
    notices = await readNotices(client, target.thread);
    if (notices.some((notice) => notice.items.includes(target.id))) return null;
  }
  console.log(`${target.url} ${reason}.`);
  // Each step matters more when another one fails, so all of them are tried before the run fails.
  const failures = [];
  const attempt = (step) => step.catch((error) => void failures.push(error));

  let state = target.hideable ? "hidden" : "opening";
  if (target.hideable) {
    await attempt(hide(client, target.id));
    if (failures.length) state = "visible";
  }
  notices ??= (await attempt(readNotices(client, target.thread))) ?? [];
  const isFirst = !notices.some((notice) => notice.author === target.author);
  await attempt(postNotice(client, target, reason, alert.github, state, notices));
  if (isFirst) await attempt(tellDiscord(discordMessage(target, reason, alert.discordRole, state)));
  if (failures.length) throw new AggregateError(failures, failures.map((error) => error.message).join("\n"));
  return reason;
}

/**
 * Reads everything recent again. With `reviewsOnly` it reads just the reviews and their comments: after
 * another event, that finds the reviews of pull requests from forks long before a late schedule does. The
 * rest has events of its own, and reading it here too could post a second notice at the same moment.
 */
export async function sweep(client, { reviewsOnly = false, ...options }, now = new Date()) {
  const hours = reviewsOnly ? REVIEW_SWEEP_HOURS : SWEEP_HOURS;
  const items = await recentItems(client, new Date(now.getTime() - hours * HOUR), { reviewsOnly });
  const failures = [];
  for (const target of items) {
    await check(client, target, { ...options, isSweep: true }).catch((error) => failures.push(error));
  }
  console.log(`Looked at ${items.length} recent items.`);
  if (failures.length) throw new AggregateError(failures, failures.map((error) => error.message).join("\n"));
}
