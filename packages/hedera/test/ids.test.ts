import { describe, expect, it } from "vitest";
import { entityEvmAddress } from "../src/ids.js";

describe("entityEvmAddress", () => {
  it("pads the entity number to 20 bytes", () => {
    expect(entityEvmAddress("0.0.429274")).toBe("0x0000000000000000000000000000000000068cDa");
    expect(entityEvmAddress("0.0.11720957").toLowerCase()).toBe("0x0000000000000000000000000000000000b2d8fd");
  });
  it("rejects other formats", () => {
    expect(() => entityEvmAddress("0x12")).toThrow();
  });
});
