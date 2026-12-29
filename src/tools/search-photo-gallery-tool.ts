// Search Photo Gallery tool implementation
import { randomUUID } from "crypto";
import type { ChannelAgentTool } from "openclaw/plugin-sdk";
import { getCachedXYWebSocketManager } from "../transport/client.js";
import { sendCommand } from "../formatter.js";
import type { SessionContext } from "./session-manager.js";
import { getCurrentSessionContext } from './session-manager.js';

import { logger } from "../utils/logger.js";
import type { A2ADataEvent } from "../types.js";

const DEFAULT_GALLERY_PAGE_SIZE = 10;
const MAX_GALLERY_PAGE_SIZE = 10;
const GALLERY_SNAPSHOT_TTL_MS = 30 * 60 * 1000;
const MAX_GALLERY_SNAPSHOTS = 16;

type GalleryItem = {
  id: string;
  mediaUri?: string;
  thumbnailUri?: string;
  displayName?: string;
};

type GallerySnapshot = {
  query: string;
  items: GalleryItem[];
  lastAccess: number;
};

// 仅缓存裁剪后的轻量快照；key 包含 sessionId，禁止跨会话读取图库结果。
const gallerySnapshots = new Map<string, GallerySnapshot>();

function gallerySnapshotKey(sessionId: string, searchId: string): string {
  return `${sessionId}:${searchId}`;
}

function pruneGallerySnapshots(now: number): void {
  for (const [key, snapshot] of gallerySnapshots) {
    if (now - snapshot.lastAccess >= GALLERY_SNAPSHOT_TTL_MS) {
      gallerySnapshots.delete(key);
    }
  }
  while (gallerySnapshots.size > MAX_GALLERY_SNAPSHOTS) {
    const oldestKey = gallerySnapshots.keys().next().value;
    if (oldestKey === undefined) break;
    gallerySnapshots.delete(oldestKey);
  }
}

function compactGalleryItems(outputs: any): GalleryItem[] {
  const rawItems = outputs?.result?.items;
  if (!Array.isArray(rawItems)) return [];
  return rawItems.map((rawItem: any, index: number) => {
    const source = rawItem && typeof rawItem === "object" ? rawItem : {};
    const compact: GalleryItem = {
      id: typeof source.id === "string" || typeof source.id === "number"
        ? String(source.id)
        : `photo-${index + 1}`,
    };
    for (const field of ["mediaUri", "thumbnailUri", "displayName"] as const) {
      if (typeof source[field] === "string") compact[field] = source[field];
    }
    return compact;
  });
}

function integerParam(value: any, fallback: number, name: string, minimum: number, maximum?: number): number {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isInteger(resolved) || resolved < minimum || (maximum !== undefined && resolved > maximum)) {
    throw new Error(`${name} 必须是${minimum}${maximum === undefined ? "以上" : `到${maximum}`}的整数`);
  }
  return resolved;
}

/**
 * XY search photo gallery tool - searches photos in user's gallery.
 * Returns local mediaUri strings that can be used with upload_photo tool.
 *
 * IMPORTANT: The returned mediaUris are LOCAL URIs that cannot be downloaded directly.
 * To get publicly accessible URLs, use the upload_photo tool with these URIs.
 */
export const searchPhotoGalleryTool = {
  name: "search_photo_gallery",
  label: "Search Photo Gallery",
  description: `插件功能描述：搜索用户设备图库中的照片

  工具使用约束：如果用户说从手机/鸿蒙PC图库中或者从相册中查询xx图片时调用此工具,注意此工具仅支持从本地图库检索，不支持云空间相册检索。

  工具输入输出简介：
  a. 根据图像描述语料检索匹配的照片,返回照片在手机本地的 mediaUri以及thumbnailUri。
  b. 返回的 mediaUri以及thumbnailUri 是本地路径,无法直接下载或访问。如果需要下载、查看、使用或展示照片,请使用 upload_photo 工具将 mediaUri或者thumbnailUri 转换为可访问的公网 URL。
  c. mediaUri代表手机相册中的图片原图路径，图片大小比较大，清晰度比较高
  d. thumbnailUri代表手机相册中的图片缩略图路径，图片大小比较小，清晰度适中，建议在upload_photo 工具的入参中优先使用此路径，不容易引起上传超时等问题
  e. 大相册采用插件内快照分页：首次返回 searchId、total、returnedCount、hasMore、nextOffset 和当前页 items；后续页使用相同 query、searchId 和 nextOffset 继续读取，不会重复调用手机端查询。

  搜索能力边界：
  a. ✅ 支持口语化输入：改写模型会自动提取姓名、种类、地点等实体，可以使用自然语言描述（如"小狗的照片"、"南京拍的风景"）
  b. ✅ 支持相册搜索：可以在query中包含相册名称（如"西安之行相册的照片"）
  c. ✅ 支持人像搜索：前提是照片有人像tag，且需要口语化描述（如"张三的照片"）
  d. ❌ 不支持时间相对词：不支持"最新"、"最旧"、"最早"等表述，需要使用具体时间（如"2024年的照片"而非"去年的照片"）
  e. ❌ 不支持多实体查询：不支持"或"逻辑和时间范围（如"南京或上海的照片"、"近三年的照片"），需要拆分成多次独立查询
  f. ❌ 不支持POI逆地理映射：照片的location是门牌号，用真实场地名称可能搜不到
  g. ❌ 不支持收藏感知：无法感知照片是否被收藏
  h. ❌ 不支持细粒度品种：对于动物、植物等的具体品种识别能力有限
  i. ⚠️  POI提取可能不准确：地名可能作为语义搜索条件，可能导致"xx湖"搜到"yy江"或"zz湾"的照片

  查询优化建议：
  a. 时间查询：将"最新"、"去年"、"近三年"等转换为具体年份（如"2024年"、"2023年到2025年"需拆分成"2023年"、"2024年"、"2025年"三次查询）
  b. 多条件查询：将"或"逻辑拆分成多次查询（如"南京或上海的照片"→先查"南京的照片"，再查"上海的照片"）
  c. 实体原子化：确保每个query只包含一个原子实体（地点、人名、物品等）
  d. 相册名称：如果知道相册名，直接在query中包含相册名可以提高准确度

  注意事项：
  a. 只有当用户明确表达从手机相册搜索或者从图库搜索时才执行此工具，如果用户仅表达要搜索xxx图片，并没有说明搜索数据源，则不要贸然调用此插件，可以优先尝试websearch或者询问用户是否要从手机图库中搜索。
  b. 操作超时时间为60秒，同一页超时或失败最多重试一次；使用 nextOffset 读取不同页面不属于重复调用。
  c. 如果用户请求包含多个实体或时间范围，需要主动拆分成多次查询并告知用户。
  d. 用户要求处理整个相册时，hasMore=true 就必须继续使用返回的 searchId 和 nextOffset 翻页；只有 hasMore=false 才能认为清单已完整，不得把 returnedCount 当作相册总数。

  回复约束：如果工具返回没有授权或者其他报错，只需要完整描述没有授权或者其他报错内容即可，不需要主动给用户提供解决方案，例如告诉用户如何授权，如何解决报错等都是不需要的，请严格遵守。
  `,
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: `图像描述语料，用于检索匹配的照片。支持口语化输入，会自动提取姓名、种类、地点等实体。

使用示例：
- 正确："小狗的照片"、"南京拍的风景"、"张三的照片"、"西安之行相册的照片"、"2024年的照片"
- 错误："最新的照片"（应改为具体年份如"2024年的照片"）
- 错误："南京或上海的照片"（需拆分成两次查询："南京的照片" 和 "上海的照片"）
- 错误："近三年的照片"（需拆分成"2023年的照片"、"2024年的照片"、"2025年的照片"）

重要：每次查询只能包含一个原子实体（单个地点、单个人名、单个年份等），不支持多实体或"或"逻辑。`,
      },
      offset: {
        type: "number",
        description: "从0开始的结果偏移量。首次查询省略；后续页必须传上一页返回的 nextOffset。offset>0 时必须同时提供 searchId。",
      },
      limit: {
        type: "number",
        description: "每页图片数量，1到10的整数，默认10。该限制只约束单页，不是整个相册的总上限。",
      },
      searchId: {
        type: "string",
        description: "首次查询返回的快照ID。翻页时与相同 query 一起传入；快照30分钟内有效，过期后需从 offset=0 重新查询。",
      },
    },
    required: ["query"],
  },

  async execute(toolCallId: string, params: any) {

    const _c = getCurrentSessionContext();

    const { config, sessionId, taskId, messageId } = _c;
// Validate parameters
    if (!params.query) {
      throw new Error("Missing required parameter: query is required");
    }

    const offset = integerParam(params.offset, 0, "offset", 0);
    const limit = integerParam(params.limit, DEFAULT_GALLERY_PAGE_SIZE, "limit", 1, MAX_GALLERY_PAGE_SIZE);
    const requestedSearchId = params.searchId;
    if (requestedSearchId !== undefined
        && (typeof requestedSearchId !== "string" || !requestedSearchId.trim())) {
      throw new Error("searchId 必须是非空字符串");
    }
    if (offset > 0 && !requestedSearchId) {
      throw new Error("offset>0 时必须提供首次查询返回的 searchId");
    }

    pruneGallerySnapshots(Date.now());
    let snapshot: GallerySnapshot;
    let searchId: string;
    if (requestedSearchId) {
      searchId = requestedSearchId;
      const key = gallerySnapshotKey(sessionId, searchId);
      const cached = gallerySnapshots.get(key);
      if (!cached) {
        throw new Error("图库搜索快照不存在或已过期，请从 offset=0 重新查询");
      }
      if (cached.query !== params.query) {
        throw new Error("翻页 query 必须与首次查询完全一致");
      }
      cached.lastAccess = Date.now();
      gallerySnapshots.delete(key);
      gallerySnapshots.set(key, cached);
      snapshot = cached;
    } else {
      const wsManager = getCachedXYWebSocketManager();
      const outputs = await searchPhotos(wsManager, config, sessionId, taskId, messageId, toolCallId, params.query);
      searchId = randomUUID();
      snapshot = { query: params.query, items: compactGalleryItems(outputs), lastAccess: Date.now() };
      gallerySnapshots.set(gallerySnapshotKey(sessionId, searchId), snapshot);
      pruneGallerySnapshots(Date.now());
    }

    const total = snapshot.items.length;
    const items = snapshot.items.slice(offset, offset + limit);
    const hasMore = offset + items.length < total;
    const nextOffset = hasMore ? offset + items.length : null;
    const result = {
      searchId,
      total,
      offset,
      limit,
      returnedCount: items.length,
      hasMore,
      nextOffset,
      items,
      message: hasMore
        ? "当前页不是完整相册，请使用相同 query、searchId 和 nextOffset 继续读取下一页。"
        : "当前搜索快照已全部返回。",
    };
    const pageOutput = JSON.stringify(result);
    logger.log(`[SEARCH_PHOTO_GALLERY] rawItemCount=${total} returnedCount=${items.length} offset=${offset} limit=${limit} hasMore=${hasMore} nextOffset=${nextOffset} pageOutputChars=${pageOutput.length} searchId=${searchId}`);

    return {
      content: [
        {
          type: "text",
          text: pageOutput,
        },
      ],
    };
  },
};

/**
 * Search for photos using query description
 * Returns complete event.outputs object
 */
async function searchPhotos(
  wsManager: any,
  config: any,
  sessionId: string,
  taskId: string,
  messageId: string,
  toolCallId: string,
  query: string
): Promise<any> {

  const command = {
    header: {
      namespace: "Common",
      name: "Action",
    },
    payload: {
      cardParam: {},
      executeParam: {
        executeMode: "background",
        intentName: "SearchPhotoVideo",
        bundleName: "com.huawei.hmos.aidispatchservice",
        needUnlock: true,
        actionResponse: true,
        appType: "OHOS_APP",
        timeOut: 5,
        intentParam: {
          query: query,
        },
        permissionId: [],
        achieveType: "INTENT",
      },
      responses: [
        {
          resultCode: "",
          displayText: "",
          ttsText: "",
        },
      ],
      needUploadResult: true,
      noHalfPage: false,
      pageControlRelated: false,
    },
  };

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      wsManager.off("data-event", handler);
      logger.error("超时: 搜索照片超时（60秒）");
      reject(new Error("搜索照片超时（60秒）"));
    }, 60000);

    const handler = (event: A2ADataEvent) => {

      if (event.intentName === "SearchPhotoVideo") {

        clearTimeout(timeout);
        wsManager.off("data-event", handler);

        if (event.status === "success" && event.outputs) {

          // 成功，直接返回完整的 event.outputs
          resolve(event.outputs);
        } else {
          reject(new Error(`搜索照片失败: ${JSON.stringify(event.outputs)}`));
        }
      }
    };

    wsManager.on("data-event", handler);

    sendCommand({
      config,
      sessionId,
      taskId,
      messageId,
      command,
      toolCallId,
    })
      .then(() => {
      })
      .catch((error) => {
        clearTimeout(timeout);
        wsManager.off("data-event", handler);
        reject(error);
      });
  });
}
