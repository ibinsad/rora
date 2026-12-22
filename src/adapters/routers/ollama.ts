import { createOpenAiCompatEngine } from "./openai-compat";

/** Ollama backend — URL read at call time from OLLAMA_URL (default http://localhost:11434). */
export const ollamaEngine = createOpenAiCompatEngine("ollama", "OLLAMA_URL", "http://localhost:11434");