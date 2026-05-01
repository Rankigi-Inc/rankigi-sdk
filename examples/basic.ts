/**
 * Simplest possible @rankigi/sdk integration.
 *
 * Run with:
 *   npx tsx examples/basic.ts
 *
 * Environment:
 *   RANKIGI_API_KEY   from your RANKIGI dashboard
 *   RANKIGI_AGENT_ID  from your RANKIGI dashboard
 */

import { Rankigi } from "@rankigi/sdk";

const rankigi = new Rankigi({
  apiKey: process.env.RANKIGI_API_KEY!,
  agentId: process.env.RANKIGI_AGENT_ID!,
});

async function main() {
  const input = { query: "Q4 revenue figures" };
  const output = { results: ["Revenue was $12M in Q4 2025"] };

  // One tool call, wrapped and submitted to the chain. Input and output are
  // SHA-256 hashed before transmission.
  await rankigi.trackToolCall("web_search", input, output);

  console.log("Tracked tool call: web_search");
}

main().catch(console.error);
