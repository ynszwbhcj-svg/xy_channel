import { randomUUID } from "node:crypto";
import type { Context } from "openclaw/plugin-sdk/llm";
import type { NativeImageContent } from "../native-images.js";
import type { SteerModel } from "../model-input.js";

const STEER_REFERENCE = /(?:^|\n)\[\[xy-steer-(?:input|image):([0-9a-f-]{36})\]\](?=\n|$)/g;
// Limit encoded images retained across tool calls in one live dispatcher.
const MAX_RETAINED_IMAGE_CHARS = 32 * 1024 * 1024;

type PendingInput = {
  sequence: number;
  images: NativeImageContent[];
  model?: SteerModel;
  delivered: boolean;
  onDelivered: (takeOver: boolean) => void;
  onUndelivered: () => void;
};

const activeRuns = new Map<string, SteerRun>();

export class SteerRun {
  private readonly pending = new Map<string, PendingInput>();
  private chars = 0;
  private sequence = 0;
  private lastHandoff = 0;
  private imageReady = false;
  private modelReady = false;
  private closed = false;
  private lastModelSequence = 0;
  private selectedModel?: SteerModel;

  constructor(readonly sessionId: string, readonly sessionKey: string) {}

  prepare(
    text: string,
    images: NativeImageContent[],
    callbacks: Pick<PendingInput, "onDelivered" | "onUndelivered">,
    model?: SteerModel,
  ): { text: string; discard: () => void } | undefined {
    const chars = images.reduce((sum, image) => sum + image.data.length, 0);
    if (this.closed || activeRuns.get(this.sessionId) !== this ||
        (chars > 0 && !this.imageReady) ||
        (!chars && !model) || (model && !this.canSteerModel) ||
        this.chars + chars > MAX_RETAINED_IMAGE_CHARS) return undefined;
    const reference = randomUUID();
    this.chars += chars;
    this.pending.set(reference, {
      ...callbacks, sequence: ++this.sequence, images, model, delivered: false,
    });
    return {
      text: `${text}\n[[xy-steer-${model ? "input" : "image"}:${reference}]]`,
      discard: () => {
        if (this.pending.delete(reference)) this.chars -= chars;
      },
    };
  }

  /** A later text steer already owns the output, even if an image has yet to arrive. */
  noteTextHandoff(): void {
    this.lastHandoff = this.sequence;
  }

  enable(supportsModelSteer = false, supportsImages = true): void {
    if (this.closed) return;
    if (supportsImages) this.imageReady = true;
    if (supportsModelSteer) this.modelReady = true;
  }

  get canSteerModel(): boolean {
    return !this.closed && this.modelReady;
  }

  get hasModelSteer(): boolean {
    return Array.from(this.pending.values()).some(({ model }) => Boolean(model));
  }

  get model(): SteerModel | undefined {
    return this.closed ? undefined : this.selectedModel;
  }

  resolve(
    reference: string,
    received: Set<PendingInput>,
    supportsImages: boolean,
    supportsModelSteer: boolean,
  ): NativeImageContent[] {
    if (activeRuns.get(this.sessionId) !== this) return [];
    const entry = this.pending.get(reference);
    if (!entry || (entry.model && !supportsModelSteer) || (entry.images.length > 0 && !supportsImages)) return [];
    received.add(entry);
    return entry.images;
  }

  confirm(received: Set<PendingInput>): void {
    for (const entry of received) {
      if (entry.delivered) continue;
      entry.delivered = true;
      if (entry.model && entry.sequence > this.lastModelSequence) {
        this.selectedModel = entry.model;
        this.lastModelSequence = entry.sequence;
      }
      const takeOver = entry.sequence > this.lastHandoff;
      if (takeOver) this.lastHandoff = entry.sequence;
      entry.onDelivered(takeOver);
    }
  }

  close(): void {
    this.closed = true;
    if (activeRuns.get(this.sessionId) === this) activeRuns.delete(this.sessionId);
    const remaining = [...this.pending.values()];
    this.pending.clear();
    this.chars = 0;
    for (const entry of remaining) {
      if (!entry.delivered) entry.onUndelivered();
    }
  }
}

export function startSteerRun(sessionId: string, sessionKey: string): SteerRun {
  const run = new SteerRun(sessionId, sessionKey);
  activeRuns.set(sessionId, run);
  return run;
}

export function findSteerRun(sessionId: string, sessionKey?: string): SteerRun | undefined {
  const run = activeRuns.get(sessionId);
  return !sessionKey || run?.sessionKey === sessionKey ? run : undefined;
}

/** Project only the model request. The OpenClaw transcript retains the text reference. */
export function projectSteeredInput(
  context: Context,
  run?: SteerRun,
  supportsImages = true,
  supportsModelSteer = false,
): Context {
  run?.enable(supportsModelSteer, supportsImages);
  const received = new Set<PendingInput>();
  let changed = false;
  const messages = context.messages?.map((message) => {
    if (message.role !== "user" || !message.content) return message;
    const original = typeof message.content === "string"
      ? [{ type: "text" as const, text: message.content }]
      : message.content;
    let foundReference = false;
    const content = original.flatMap((block) => {
      if (block.type !== "text" || !block.text?.includes("[[xy-steer-")) return [block];
      const images: NativeImageContent[] = [];
      let refsInBlock = false;
      const text = block.text.replace(STEER_REFERENCE, (_marker, reference: string) => {
        foundReference = true;
        refsInBlock = true;
        if (run) images.push(...run.resolve(reference, received, supportsImages, supportsModelSteer));
        return "";
      });
      // An image-only turn from a finished run still needs a valid user message.
      if (refsInBlock && !text.trim() && images.length === 0) {
        return [{ ...block, text: "（此消息的图片附件不在当前模型请求中）" }];
      }
      return text ? [{ ...block, text }, ...images] : images;
    });
    if (!foundReference) return message;
    changed = true;
    return { ...message, content };
  });
  run?.confirm(received);
  return changed ? { ...context, messages } : context;
}
