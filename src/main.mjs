// What GitHub Actions runs. A schedule or a run by hand sweeps. Any other event is about one text, and then
// looks for reviews that had no usable event of their own.

import { readFile } from "node:fs/promises";
import { postToDiscord, TEST_MESSAGE } from "./discord.mjs";
import { check, createClient, isFromFork, itemFromEvent, sweep } from "./guard.mjs";

const { env } = process;
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const ownerOf = (repository) => repository?.split("/")[0].toLowerCase();

const tellDiscord = (message) => postToDiscord(env["INPUT_DISCORD-WEBHOOK"], message);

async function main() {
  if (env["INPUT_DISCORD-TEST"] === "true") return tellDiscord(TEST_MESSAGE);
  // Someone's fork of a repository has its own comments, and they are not ours to alert about.
  if (env.GITHUB_ACTION_REPOSITORY && ownerOf(env.GITHUB_ACTION_REPOSITORY) !== ownerOf(env.GITHUB_REPOSITORY)) {
    console.log("This repository has another owner than the guard, so there is nothing to do.");
    return;
  }
  const client = createClient({
    token: env["INPUT_GITHUB-TOKEN"],
    repository: env.GITHUB_REPOSITORY,
    apiUrl: env.GITHUB_API_URL,
    graphqlUrl: env.GITHUB_GRAPHQL_URL,
  });
  const options = { alert: await readJson(new URL("../alert.json", import.meta.url)), tellDiscord };
  if (env.GITHUB_EVENT_NAME === "schedule" || env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    return sweep(client, options);
  }
  const event = await readJson(env.GITHUB_EVENT_PATH);
  if (isFromFork(event)) {
    console.log("The token cannot write for a pull request from a fork. The next sweep reads this.");
    return;
  }
  const target = itemFromEvent(event);
  if (target && !(await check(client, target, options))) console.log("Nothing to hide.");
  await sweep(client, { ...options, reviewsOnly: true });
}

await main();
