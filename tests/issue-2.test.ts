import { expect, test } from "bun:test";
import { createApp } from "../src/server";

for (const fields of [{ local_only: true }, { privacy: "local_only" }, { local_only: "true" }]) {
  test(`plan privacy ${JSON.stringify(fields)}`, async () => {
    const response = await createApp().request("/v1/plan", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hello", ...fields }),
    });
    if (typeof fields.local_only === "string") expect(response.status).toBe(400);
    else expect(await response.json()).toMatchObject({ privacy: "local_only" });
  });
}
