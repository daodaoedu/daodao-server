/**
 * ai_generations 的功能白名單。
 *
 * 每個 feature 列出允許的 action_type，以及：
 * - inputKeys：原文 input 只保留這些 key（其餘欄位一律丟掉，避免把與分析無關的個人欄位存進 DB）
 * - attributes：從 input／output 拆出可長期保留的結構化欄位（不含使用者輸入原文）
 *
 * 新增功能時在這裡加一筆即可，資料表與端點不需要改。
 */

export type AiGenerationAttributeValue = string | number | boolean | null;
export type AiGenerationAttributes = Record<string, AiGenerationAttributeValue>;
type JsonObject = Record<string, unknown>;

export interface AiGenerationActionDefinition {
  /** 原文 input 允許保留的 key */
  inputKeys: readonly string[];
  /** 從 input／output 拆出的結構化欄位 */
  attributes: (input: JsonObject, output: JsonObject | undefined) => AiGenerationAttributes;
}

/** 取字串欄位，超過長度或不是字串時回 null（結構化欄位只放短代碼） */
function shortCode(value: unknown, max = 50): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

/** 取 output 中陣列長度，沒有時回 null */
function arrayLength(value: unknown): number | null {
  return Array.isArray(value) ? value.length : null;
}

export const AI_GENERATION_FEATURES: Record<string, Record<string, AiGenerationActionDefinition>> = {
  'action-maker': {
    generate: {
      inputKeys: ['category', 'topic', 'tags', 'locale'],
      attributes: (input, output) => ({
        category: shortCode(input.category),
        locale: shortCode(input.locale, 10),
        tag_count: arrayLength(input.tags) ?? 0,
        output_count: arrayLength(output?.actions)
      })
    },
    refine: {
      inputKeys: ['category', 'topic', 'level', 'title', 'description'],
      attributes: input => ({
        category: shortCode(input.category),
        level: shortCode(input.level, 20),
        has_description: typeof input.description === 'string' && input.description.trim().length > 0
      })
    }
  }
};

/** 白名單中的 feature 代碼 */
export const AI_GENERATION_FEATURE_KEYS = Object.keys(AI_GENERATION_FEATURES);

/**
 * 查 feature + action_type 的定義；不在白名單時回 undefined。
 * @param feature 功能代碼
 * @param actionType 功能內的動作
 */
export function getAiGenerationAction(feature: string, actionType: string): AiGenerationActionDefinition | undefined {
  const actions = Object.prototype.hasOwnProperty.call(AI_GENERATION_FEATURES, feature) ? AI_GENERATION_FEATURES[feature] : undefined;
  return actions && Object.prototype.hasOwnProperty.call(actions, actionType) ? actions[actionType] : undefined;
}

/**
 * 只保留白名單內的 input key。
 * @param input worker 送來的 input
 * @param keys 允許的 key
 */
export function pickInput(input: JsonObject, keys: readonly string[]): JsonObject {
  return Object.fromEntries(keys.filter(key => input[key] !== undefined).map(key => [key, input[key]]));
}
