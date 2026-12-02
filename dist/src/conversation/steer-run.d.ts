import type { Context } from "openclaw/plugin-sdk/llm";
import type { NativeImageContent } from "../native-images.js";
import type { SteerModel } from "../model-input.js";
type PendingInput = {
    sequence: number;
    images: NativeImageContent[];
    model?: SteerModel;
    delivered: boolean;
    onDelivered: (takeOver: boolean) => void;
    onUndelivered: () => void;
};
export declare class SteerRun {
    readonly sessionId: string;
    readonly sessionKey: string;
    private readonly pending;
    private chars;
    private sequence;
    private lastHandoff;
    private imageReady;
    private modelReady;
    private closed;
    private lastModelSequence;
    private selectedModel?;
    constructor(sessionId: string, sessionKey: string);
    prepare(text: string, images: NativeImageContent[], callbacks: Pick<PendingInput, "onDelivered" | "onUndelivered">, model?: SteerModel): {
        text: string;
        discard: () => void;
    } | undefined;
    /** A later text steer already owns the output, even if an image has yet to arrive. */
    noteTextHandoff(): void;
    enable(supportsModelSteer?: boolean, supportsImages?: boolean): void;
    get canSteerModel(): boolean;
    get hasModelSteer(): boolean;
    get model(): SteerModel | undefined;
    resolve(reference: string, received: Set<PendingInput>, supportsImages: boolean, supportsModelSteer: boolean): NativeImageContent[];
    confirm(received: Set<PendingInput>): void;
    close(): void;
}
export declare function startSteerRun(sessionId: string, sessionKey: string): SteerRun;
export declare function findSteerRun(sessionId: string, sessionKey?: string): SteerRun | undefined;
/** Project only the model request. The OpenClaw transcript retains the text reference. */
export declare function projectSteeredInput(context: Context, run?: SteerRun, supportsImages?: boolean, supportsModelSteer?: boolean): Context;
export {};
