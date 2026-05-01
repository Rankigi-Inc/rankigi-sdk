/**
 * LangChain callback integration for RANKIGI.
 *
 * Passive, non-blocking governance for LangChain.js agents. Add the callback
 * handler and every tool call, agent action, LLM response, and error is
 * automatically captured in your KYA execution proof chain.
 *
 * Requires @langchain/core:
 *   npm install @rankigi/sdk @langchain/core
 *
 * Usage:
 *   import { RankigiCallbackHandler } from "@rankigi/sdk/langchain";
 *
 *   const handler = new RankigiCallbackHandler({
 *     apiKey: process.env.RANKIGI_API_KEY!,
 *     agentId: process.env.RANKIGI_AGENT_ID!,
 *   });
 *
 *   const executor = new AgentExecutor({
 *     agent,
 *     tools,
 *     callbacks: [handler],
 *   });
 *
 *   const result = await executor.invoke({ input: "your task" });
 */

// Inline LangChain types. Avoids requiring @langchain/core at build time.
// Consumers install @langchain/core themselves; these minimal interfaces are
// structurally compatible with the real types.

export interface Serialized {
  id?: string[];
  lc?: number;
  type?: string;
  name?: string;
  [key: string]: unknown;
}

export interface AgentAction {
  tool: string;
  toolInput: string | Record<string, unknown>;
  log: string;
}

export interface AgentFinish {
  returnValues: Record<string, unknown>;
  log: string;
}

export interface Generation {
  text: string;
  [key: string]: unknown;
}

export interface LLMResult {
  generations: Generation[][];
  [key: string]: unknown;
}

/**
 * Minimal base class. The LangChain runtime duck-types callback handlers,
 * checking for method names rather than inheritance. This base class is only
 * needed so the handler can be instantiated standalone (e.g. in tests).
 */
class BaseCallbackHandler {
  name = "BaseCallbackHandler";
}

import { Rankigi } from "./index.js";

export interface RankigiCallbackConfig {
  apiKey: string;
  agentId: string;
  baseUrl?: string;
  /** If true, print tracking events to stderr for debugging. */
  verbose?: boolean;
}

export class RankigiCallbackHandler extends BaseCallbackHandler {
  override name = "RankigiCallbackHandler";

  private client: Rankigi;
  private isVerbose: boolean;
  private toolStartTimes = new Map<string, number>();
  private toolInputs = new Map<string, { name: string; input: string }>();

  constructor(config: RankigiCallbackConfig) {
    super();
    this.client = new Rankigi({
      apiKey: config.apiKey,
      agentId: config.agentId,
      baseUrl: config.baseUrl,
    });
    this.isVerbose = config.verbose ?? false;
  }

  async handleToolStart(
    tool: Serialized,
    input: string,
    runId: string,
  ): Promise<void> {
    try {
      const toolName =
        tool.id?.[tool.id.length - 1] ?? tool.name ?? "unknown";
      this.toolStartTimes.set(runId, performance.now());
      this.toolInputs.set(runId, { name: toolName, input });

      if (this.isVerbose) {
        console.error(`[rankigi] tool_start: ${toolName}`);
      }
    } catch {
      // never interfere with chain execution
    }
  }

  async handleToolEnd(output: string, runId: string): Promise<void> {
    try {
      const ctx = this.toolInputs.get(runId) ?? { name: "unknown", input: "" };
      const start = this.toolStartTimes.get(runId);
      const latencyMs =
        start != null ? Math.round((performance.now() - start) * 10) / 10 : null;

      this.toolInputs.delete(runId);
      this.toolStartTimes.delete(runId);

      await this.client.trackToolCall(ctx.name, ctx.input, output);

      if (latencyMs != null) {
        await this.client.trackCustomEvent("tool_latency", {
          tool: ctx.name,
          latency_ms: latencyMs,
        });
      }

      if (this.isVerbose) {
        const lat = latencyMs != null ? ` (${latencyMs}ms)` : "";
        console.error(`[rankigi] tool_end: ${ctx.name}${lat}`);
      }
    } catch {
      // never interfere
    }
  }

  async handleToolError(err: Error | unknown, runId: string): Promise<void> {
    try {
      const ctx = this.toolInputs.get(runId) ?? { name: "unknown" };
      this.toolInputs.delete(runId);
      this.toolStartTimes.delete(runId);

      await this.client.trackError(err, { severity: "warn" });

      if (this.isVerbose) {
        console.error(`[rankigi] tool_error: ${ctx.name}: ${err}`);
      }
    } catch {
      // never interfere
    }
  }

  async handleAgentAction(action: AgentAction, _runId: string): Promise<void> {
    try {
      const inputStr =
        typeof action.toolInput === "string"
          ? action.toolInput
          : JSON.stringify(action.toolInput);

      await this.client.trackCustomEvent("agent_action", {
        tool: action.tool,
        tool_input_preview: inputStr.slice(0, 256),
        log: (action.log || "").slice(0, 512),
      });

      if (this.isVerbose) {
        console.error(`[rankigi] agent_action: ${action.tool}`);
      }
    } catch {
      // never interfere
    }
  }

  async handleAgentEnd(action: AgentFinish, _runId: string): Promise<void> {
    try {
      const output = action.returnValues;
      const outputStr = output ? JSON.stringify(output) : "";
      await this.client.trackAgentOutput(outputStr);

      if (this.isVerbose) {
        console.error(`[rankigi] agent_finish`);
      }
    } catch {
      // never interfere
    }
  }

  async handleLLMEnd(output: LLMResult, _runId: string): Promise<void> {
    try {
      let text = "";
      if (output.generations?.[0]?.[0]) {
        text = output.generations[0][0].text || "";
      }
      if (text) {
        await this.client.trackAgentOutput(text);
      }

      if (this.isVerbose && text) {
        const preview =
          text.length > 80 ? text.slice(0, 80) + "..." : text;
        console.error(`[rankigi] llm_end: ${preview}`);
      }
    } catch {
      // never interfere
    }
  }

  async handleLLMError(err: Error | unknown, _runId: string): Promise<void> {
    try {
      await this.client.trackError(err, { severity: "critical" });
      if (this.isVerbose) {
        console.error(`[rankigi] llm_error: ${err}`);
      }
    } catch {
      // never interfere
    }
  }

  async handleChainError(err: Error | unknown, _runId: string): Promise<void> {
    try {
      await this.client.trackError(err, { severity: "critical" });
      if (this.isVerbose) {
        console.error(`[rankigi] chain_error: ${err}`);
      }
    } catch {
      // never interfere
    }
  }
}

export default RankigiCallbackHandler;
