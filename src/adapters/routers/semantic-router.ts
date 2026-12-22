import { createOpenAiCompatEngine } from "./openai-compat";

/** vLLM Semantic Router backend — URL read at call time from SEMANTIC_ROUTER_URL. */
export const semanticRouterEngine = createOpenAiCompatEngine("semantic-router", "SEMANTIC_ROUTER_URL", "http://localhost:8080");