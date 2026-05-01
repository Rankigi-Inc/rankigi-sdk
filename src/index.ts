/**
 * @rankigi/sdk - Node.js SDK for the KYA execution proof layer.
 *
 * Non-blocking. Errors are never thrown to the caller. Failed sends are
 * buffered locally and retried with exponential backoff in the background.
 *
 * Usage:
 *   import { Rankigi } from "@rankigi/sdk";
 *
 *   const rankigi = new Rankigi({
 *     apiKey: process.env.RANKIGI_API_KEY!,
 *     agentId: process.env.RANKIGI_AGENT_ID!,
 *   });
 *
 *   await rankigi.trackToolCall("web_search", { query }, result);
 */

import {
  createHash,
  sign,
  createPrivateKey,
  createCipheriv,
  randomBytes,
} from "node:crypto";

// Types

export interface RankigiOptions {
  /** Ingest API key. */
  apiKey: string;
  /** Agent UUID. */
  agentId: string;
  /** Base URL of your RANKIGI deployment. Defaults to https://rankigi.com */
  baseUrl?: string;
  /** Optional error callback. Called when a send is dropped after all retries. */
  onError?: (err: Error) => void;
  /** Base64 Ed25519 private key (pkcs8) for passport event signing. */
  signingKey?: string;
  /** Passport UUID for event signing. */
  passportId?: string;
  /** AES-256 key (64-char hex string) for Intent Chain encryption. */
  intentKey?: string;
}

// Internal test options. Not part of the public API.
interface RankigiInternalOptions {
  _retryDelaysMs?: number[];
  _maxBufferSize?: number;
}

export type Severity = "info" | "warn" | "critical";

export interface TrackOptions {
  severity?: Severity;
  /** Agent reasoning text. Encrypted with intentKey before transmission. */
  intent?: string;
}

interface IngestPayload {
  agent_id: string;
  action: string;
  tool?: string;
  severity: Severity;
  payload: Record<string, unknown>;
  passport_id?: string;
  signature?: string;
  intent?: {
    reasoning: string;
    intent_hash: string;
  };
}

interface BufferEntry {
  body: IngestPayload;
  /** Number of retry attempts already made. 0 means not yet retried. */
  attempts: number;
}

// Helpers (also exported for advanced users and tests)

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalJson).join(",") + "]";
  }
  const sorted = Object.keys(value as Record<string, unknown>).sort();
  const pairs = sorted.map(
    (k) =>
      JSON.stringify(k) +
      ":" +
      canonicalJson((value as Record<string, unknown>)[k]),
  );
  return "{" + pairs.join(",") + "}";
}

export function sha256(value: unknown): string {
  const str = typeof value === "string" ? value : canonicalJson(value);
  return createHash("sha256").update(str, "utf8").digest("hex");
}

function truncate(value: unknown, maxLen = 8192): string {
  const str = typeof value === "string" ? value : JSON.stringify(value);
  return str.length > maxLen ? str.slice(0, maxLen) + "...[truncated]" : str;
}

function encryptAesGcm(
  plaintext: string,
  keyHex: string,
): { packed: string; hash: string } {
  const key = Buffer.from(keyHex, "hex");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  const packed = `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("base64")}`;
  const hash = createHash("sha256").update(packed, "utf8").digest("hex");
  return { packed, hash };
}

const SDK_VERSION = "1.0.0";
const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
const DEFAULT_MAX_BUFFER = 100;
const REQUEST_TIMEOUT_MS = 5000;

// SDK class

export class Rankigi {
  private readonly apiKey: string;
  private readonly agentId: string;
  private readonly baseUrl: string;
  private readonly onError?: (err: Error) => void;
  private readonly signingKey?: string;
  private readonly passportId?: string;
  private readonly intentKey?: string;
  private readonly retryDelaysMs: number[];
  private readonly maxBufferSize: number;

  private buffer: BufferEntry[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;

  constructor({
    apiKey,
    agentId,
    baseUrl = "https://rankigi.com",
    onError,
    signingKey,
    passportId,
    intentKey,
    _retryDelaysMs,
    _maxBufferSize,
  }: RankigiOptions & RankigiInternalOptions) {
    this.apiKey = apiKey;
    this.agentId = agentId;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.onError = onError;
    this.signingKey = signingKey;
    this.passportId = passportId;
    this.intentKey = intentKey;
    this.retryDelaysMs = _retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.maxBufferSize = _maxBufferSize ?? DEFAULT_MAX_BUFFER;
  }

  /**
   * Track a tool call made by the agent.
   *
   * @param tool   Name of the tool (e.g. "web_search", "bash", "send_email")
   * @param input  Tool input. SHA-256 hashed (over canonical JSON) before transmission.
   * @param output Tool output. SHA-256 hashed (over canonical JSON) before transmission.
   */
  async trackToolCall(
    tool: string,
    input: unknown,
    output: unknown,
    opts?: TrackOptions,
  ): Promise<void> {
    await this.track(
      "tool_call",
      tool,
      {
        tool,
        input_hash: sha256(input),
        output_hash: sha256(output),
        input_size:
          typeof input === "string" ? input.length : canonicalJson(input).length,
        output_size:
          typeof output === "string"
            ? output.length
            : canonicalJson(output).length,
      },
      opts?.severity ?? "info",
      opts?.intent,
    );
  }

  /**
   * Track a final agent output. Output is hashed; a 256-character preview is
   * also transmitted as plaintext metadata. Do not pass sensitive content here.
   */
  async trackAgentOutput(
    output: unknown,
    opts?: TrackOptions,
  ): Promise<void> {
    await this.track(
      "response_generated",
      null,
      {
        output_hash: sha256(output),
        output_preview: truncate(output, 256),
      },
      opts?.severity ?? "info",
    );
  }

  /**
   * Track an error. The error message is transmitted as plaintext. The
   * combined (message + stack) is also hashed. Do not include sensitive
   * content in error messages you forward here.
   */
  async trackError(
    error: Error | unknown,
    opts?: TrackOptions,
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack ?? "" : "";
    await this.track(
      "error",
      null,
      {
        error_type:
          error instanceof Error ? error.constructor.name : "UnknownError",
        error_message: message,
        error_hash: sha256(message + stack),
      },
      opts?.severity ?? "warn",
    );
  }

  /**
   * Track a custom event with arbitrary metadata. Caller is responsible for
   * ensuring metadata contains no sensitive data.
   */
  async trackCustomEvent(
    actionType: string,
    metadata: Record<string, unknown>,
    opts?: TrackOptions,
  ): Promise<void> {
    await this.track(actionType, null, metadata, opts?.severity ?? "info");
  }

  /** Convenience wrapper: trackToolCall with intent reasoning. */
  async trackWithIntent(
    tool: string,
    input: unknown,
    output: unknown,
    intent: string,
    opts?: TrackOptions,
  ): Promise<void> {
    await this.trackToolCall(tool, input, output, { ...opts, intent });
  }

  // Internal accessors for tests

  /** @internal */
  get _bufferLength(): number {
    return this.buffer.length;
  }

  // Private

  private async track(
    action: string,
    tool: string | null,
    payload: Record<string, unknown>,
    severity: Severity,
    intent?: string,
  ): Promise<void> {
    const body: IngestPayload = {
      agent_id: this.agentId,
      action,
      severity,
      payload: {
        ...payload,
        _sdk: `rankigi-node/${SDK_VERSION}`,
        _ts: new Date().toISOString(),
      },
    };
    if (tool) body.tool = tool;

    if (this.intentKey && intent) {
      try {
        const { packed, hash } = encryptAesGcm(intent, this.intentKey);
        body.intent = { reasoning: packed, intent_hash: hash };
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }

    if (this.signingKey && this.passportId) {
      try {
        const signingPayload = canonicalJson({
          agent_id: this.agentId,
          action,
          tool: tool ?? null,
          payload: body.payload,
          occurred_at: body.payload._ts,
        });
        const privateKey = createPrivateKey({
          key: Buffer.from(this.signingKey, "base64"),
          format: "der",
          type: "pkcs8",
        });
        const sig = sign(null, Buffer.from(signingPayload, "utf8"), privateKey);
        body.passport_id = this.passportId;
        body.signature = sig.toString("base64");
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }

    // Awaitable, but never throws to the caller. Errors are handled
    // internally via the buffer + retry path or the onError callback.
    await this.dispatch(body);
  }

  private async dispatch(body: IngestPayload): Promise<void> {
    const ok = await this.send(body);
    if (!ok) {
      this.enqueue({ body, attempts: 0 });
    }
  }

  private async send(body: IngestPayload): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/ingest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private enqueue(entry: BufferEntry): void {
    if (this.buffer.length >= this.maxBufferSize) {
      this.buffer.shift();
      // eslint-disable-next-line no-console
      console.warn(
        "[rankigi] buffer overflow, dropped oldest event (capacity " +
          this.maxBufferSize +
          ")",
      );
    }
    this.buffer.push(entry);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    const head = this.buffer[0];
    if (!head) return;
    const idx = Math.min(head.attempts, this.retryDelaysMs.length - 1);
    const delay = this.retryDelaysMs[idx];
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, delay);
    // Allow process to exit if this is the only pending work.
    if (
      this.flushTimer &&
      typeof (this.flushTimer as { unref?: () => void }).unref === "function"
    ) {
      (this.flushTimer as { unref: () => void }).unref();
    }
  }

  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.buffer.length > 0) {
        const head = this.buffer[0];
        const ok = await this.send(head.body);
        if (ok) {
          this.buffer.shift();
          continue;
        }
        head.attempts += 1;
        if (head.attempts >= this.retryDelaysMs.length) {
          this.buffer.shift();
          this.onError?.(
            new Error(
              "RANKIGI: dropped event after " +
                this.retryDelaysMs.length +
                " retry attempts",
            ),
          );
          continue;
        }
        // Bail out of the loop; finally will reschedule the next retry.
        break;
      }
    } finally {
      this.flushing = false;
      if (this.buffer.length > 0 && !this.flushTimer) {
        this.scheduleFlush();
      }
    }
  }
}

export default Rankigi;
