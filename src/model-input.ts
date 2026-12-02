import { isDeepStrictEqual } from "node:util";
import type { ClawdbotConfig } from "openclaw/plugin-sdk";

/** Per-message model input policy supplied by Xiaoyi clients. */
export type XYModelInput = "text" | "image";

export interface ModelInputCapabilities {
  input: XYModelInput[];
  supportsNativeImages: boolean;
  source: "request" | "missing" | "invalid";
}

/** Missing/invalid declarations deliberately do not inherit model capabilities. */
export function resolveModelInput(raw: unknown): ModelInputCapabilities {
  const source = raw === undefined
    ? "missing"
    : Array.isArray(raw) && raw.every((value) => typeof value === "string")
      ? "request"
      : "invalid";
  const supportsNativeImages = source === "request" && (raw as string[]).includes("image");
  return {
    input: supportsNativeImages ? ["text", "image"] : ["text"],
    supportsNativeImages,
    source,
  };
}

/** MIME first, with an extension fallback for older clients omitting MIME. */
export function isImageAttachment(file: { name?: string; path?: string; mimeType?: string }): boolean {
  const mime = file.mimeType?.trim().toLowerCase();
  if (mime?.startsWith("image/")) return true;
  // An explicit non-image MIME wins over a misleading file extension.
  if (mime && mime !== "application/octet-stream") return false;
  return /\.(?:avif|bmp|gif|heic|heif|jpe?g|png|tiff?|webp)$/i.test(file.name || file.path || "");
}

export interface ModelSelection {
  modelName?: string | null;
  modelCapabilities: ModelInputCapabilities;
}

function comparableModelName(value: string | null | undefined): string | undefined {
  const name = value?.trim();
  if (!name || name.toLowerCase() === "none") return undefined;
  return name.replace(/^xiaoyiprovider\//i, "");
}

/** Omitted modelName retains existing session selection; omitted input never does. */
export function modelSelectionChanged(active: ModelSelection | undefined, incoming: ModelSelection): boolean {
  if (!active) {
    return Boolean(comparableModelName(incoming.modelName)) || incoming.modelCapabilities.supportsNativeImages;
  }
  const nextName = comparableModelName(incoming.modelName);
  return (nextName !== undefined && nextName !== comparableModelName(active.modelName)) ||
    incoming.modelCapabilities.supportsNativeImages !== active.modelCapabilities.supportsNativeImages;
}

export function inheritSelectedModelName(active: ModelSelection | undefined, incoming: ModelSelection): ModelSelection {
  return {
    modelName: comparableModelName(incoming.modelName) ?? comparableModelName(active?.modelName),
    modelCapabilities: { ...incoming.modelCapabilities, input: [...incoming.modelCapabilities.input] },
  };
}

type ConfiguredModel = NonNullable<NonNullable<ClawdbotConfig["models"]>["providers"]>[string]["models"][number];
export type SteerModel = Pick<ConfiguredModel, "id" | "name" | "cost">;

/** The live run retains its tools and budgets. Only exchange models with the same execution settings. */
export function resolveModelSteerTarget(
  cfg: ClawdbotConfig,
  active: ModelSelection | undefined,
  incoming: ModelSelection,
): SteerModel | undefined {
  const provider = cfg.models?.providers?.xiaoyiprovider;
  const activeName = comparableModelName(active?.modelName);
  const incomingName = comparableModelName(incoming.modelName);
  if (!provider?.baseUrl || !activeName || !incomingName ||
      active?.modelCapabilities.supportsNativeImages !== incoming.modelCapabilities.supportsNativeImages) return undefined;

  const current = provider.models?.find(({ id }) => id === activeName);
  const next = provider.models?.find(({ id }) => id === incomingName);
  if (!current || !next || (current.api ?? provider.api ?? "openai-completions") !== "openai-completions" ||
      (next.api ?? provider.api ?? "openai-completions") !== "openai-completions" ||
      (current.baseUrl ?? provider.baseUrl) !== (next.baseUrl ?? provider.baseUrl) ||
      current.input?.includes("image") !== incoming.modelCapabilities.supportsNativeImages ||
      !current.input?.includes("text")) return undefined;

  const { id: _currentId, name: _currentName, cost: _currentCost, api: _currentApi, baseUrl: _currentUrl, ...currentSettings } = current;
  const { id, name, cost, api: _nextApi, baseUrl: _nextUrl, ...nextSettings } = next;
  return isDeepStrictEqual(currentSettings, nextSettings) ? { id, name, cost } : undefined;
}
