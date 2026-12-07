// One-time setup: creates the agent and its environment at Anthropic and prints their ids.
// Run again after changing src/agent-def.ts: with AGENT_ID set, it updates the agent instead.
//
//   npm run setup-agent
//
import Anthropic from "@anthropic-ai/sdk";
import { AGENT_NAME, MODEL, SYSTEM, TOOLS } from "../src/agent-def.js";

const client = new Anthropic();

async function main() {
  let environmentId = process.env.ENVIRONMENT_ID;
  if (!environmentId) {
    // The agent only uses web search/fetch (which run on Anthropic's servers) and our own tools,
    // so its container holds no secrets. Companies' websites can't be listed in advance,
    // so the web tools need unrestricted networking.
    const env = await client.beta.environments.create({
      name: "beshmi",
      config: { type: "cloud", networking: { type: "unrestricted" } },
    });
    environmentId = env.id;
    console.log(`Created environment: ENVIRONMENT_ID=${env.id}`);
  }

  const body = { name: AGENT_NAME, model: MODEL, system: SYSTEM, tools: TOOLS };
  if (process.env.AGENT_ID) {
    const agent = await client.beta.agents.update(process.env.AGENT_ID, body);
    console.log(`Updated agent ${agent.id} to version ${agent.version}`);
  } else {
    const agent = await client.beta.agents.create(body);
    console.log(`Created agent: AGENT_ID=${agent.id} (version ${agent.version})`);
  }
  console.log("\nPut these values in your .env (or your host's environment settings):");
  console.log(`ENVIRONMENT_ID=${environmentId}`);
  if (!process.env.AGENT_ID) console.log("AGENT_ID=<the id printed above>");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
