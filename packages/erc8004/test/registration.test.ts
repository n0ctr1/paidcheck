import { describe, expect, it } from "vitest";
import { REGISTRATION_TYPE, decodeDataUri, encodeDataUri, ensNameOf, type RegistrationFile } from "../src/registration.js";
import { agentRegistryId } from "../src/addresses.js";

const file: RegistrationFile = {
  type: REGISTRATION_TYPE,
  name: "seller",
  description: "test",
  services: [
    { name: "web", endpoint: "https://seller.example/api" },
    { name: "ENS", endpoint: "seller.paidcheck.eth" },
  ],
  registrations: [{ agentId: 7, agentRegistry: agentRegistryId(296, "0x8004A818BFB912233c491871b3d84c89A494BD9e") }],
};

describe("registration file", () => {
  it("round-trips through a data: URI", () => {
    const uri = encodeDataUri(file);
    expect(uri.startsWith("data:application/json;base64,")).toBe(true);
    expect(decodeDataUri(uri)).toEqual(file);
  });
  it("exposes the claimed ENS name", () => {
    expect(ensNameOf(file)).toBe("seller.paidcheck.eth");
  });
  it("rejects other types", () => {
    const bad = "data:application/json;base64," + Buffer.from(JSON.stringify({ ...file, type: "x" })).toString("base64");
    expect(() => decodeDataUri(bad)).toThrow();
  });
  it("formats agentRegistry as eip155:<chain>:<address>", () => {
    expect(file.registrations[0]!.agentRegistry).toBe("eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e");
  });
});
