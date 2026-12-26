// Tells a Discord channel that the guard found something.
//
// The webhook's address is a secret: whoever has it can post in the channel. No error here carries it.

const WEBHOOK = /^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/;
const SUPPRESS_EMBEDS = 1 << 2; // a preview of the link would show what was written

/** The message. It holds none of what was written, only where it is and who wrote it. */
export function discordMessage({ url, author }, reason, role, state) {
  const what = state === "hidden" ? "Hid a comment" : "Found something it could not hide";
  return {
    content:
      `${role ? `<@&${role}> ` : ""}⚠️ **${what}: it ${reason}.**\n` +
      `Written by \`${author}\`: <${url}>\n` +
      "Do not run it. If it is an attack, delete it and report the account.",
    allowed_mentions: { parse: [], roles: role ? [role] : [] },
    flags: SUPPRESS_EMBEDS,
  };
}

export const TEST_MESSAGE = {
  content: "The comment guard can post here. This is a test, nothing was found.",
  allowed_mentions: { parse: [] },
};

/** Posts to the webhook, or does nothing while there is none. */
export async function postToDiscord(webhook, message) {
  const address = webhook?.trim();
  if (!address) {
    console.log("No Discord webhook is set, so Discord was not told.");
    return;
  }
  if (!WEBHOOK.test(address)) throw new Error("The Discord secret is not the address of a Discord webhook");
  let response;
  try {
    response = await fetch(address, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "comment-guard" },
      body: JSON.stringify(message),
      redirect: "error",
    });
  } catch {
    throw new Error("Discord could not be reached"); // the original error can name the address
  }
  if (!response.ok) throw new Error(`Discord answered ${response.status}`);
}
