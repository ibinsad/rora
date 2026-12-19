import { Hono } from "hono";
import { classifyL0, type PlanRequest } from "./core/2-planner/classifier";

const app = new Hono();

app.get("/health", (c) =>
  c.json({ status: "ok", service: "rora", version: "0.1.0-pre-alpha" })
);

app.post("/v1/plan", async (c) => {
  let body: PlanRequest;
  try {
    const raw = await c.req.json();
    if (typeof raw?.prompt !== "string") throw new Error("missing prompt");
    body = raw as PlanRequest;
  } catch {
    return c.json({ error: "invalid_body", detail: "expected JSON with string field 'prompt'" }, 400);
  }

  const plan = classifyL0(body);
  const explain = c.req.header("X-ControlPlane-Explain") === "true";

  if (explain) {
    return c.json({ plan, explain: true });
  }
  return c.json(plan);
});

const port = Number(process.env.PORT ?? 4000);

export default {
  port,
  fetch: app.fetch,
};

console.log(`[rora] control-plane listening on :${port} (v0.1.0-pre-alpha)`);