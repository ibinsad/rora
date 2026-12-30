
import { expect, test } from "bun:test";
const o = { a: 1 };
test("x", () => { expect(o).not.toHaveProperty("reasoning"); });
