// The first tailoring node. Keep execution dependencies in the factory's
// closure so graph state contains data, not credentials or runtime objects.
import type { JdAnalysis } from "../lib/tailor/types";
import { ask as askModel, type LlmConfig, type RunOptions } from "./models";
import * as prompts from "./prompts";
import { JDAnalysis } from "./schemas";
import * as store from "./store";
import type { TailorState } from "./tailor-state";

/** Bump when the JD-analysis prompt/schema changes, to skip stale cache entries. */
const JD_ANALYSIS_VERSION = "v2";

interface JdCache {
  read(key: string): Promise<JdAnalysis | null>;
  write(key: string, analysis: JdAnalysis): Promise<void>;
}

const databaseCache: JdCache = {
  read: (key) => store.getCachedJdAnalysis<JdAnalysis>(key),
  write: (key, analysis) => store.cacheJdAnalysis(key, analysis),
};

export function createAnalyzeJdNode(
  llm: LlmConfig,
  { signal, ask = askModel }: RunOptions = {},
  cache: JdCache = databaseCache,
) {
  return async ({ jdText }: Pick<TailorState, "jdText">) => {
    const cacheKey = `${JD_ANALYSIS_VERSION}-${store.jdHash(jdText)}`;
    let jd = await cache.read(cacheKey);
    const cached = jd !== null;
    if (!jd) {
      jd = await ask(llm, JDAnalysis, prompts.jdAnalysis(jdText), { signal });
      await cache.write(cacheKey, jd);
    }
    return { jdAnalysis: jd, jdCached: cached };
  };
}
