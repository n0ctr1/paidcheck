import { describe, expect, it } from "vitest";
import { keccak256, toHex } from "viem";
import { dnsEncode, keyResource, labelId } from "../src/names.js";
import { resolverSalt, userRegistrySalt } from "../src/salts.js";
import { ResolverRoles, admin, RESOLVER_OWNER_ROLES } from "../src/roles.js";

describe("dnsEncode", () => {
  it("encodes a two-label name", () => {
    expect(dnsEncode("nick.eth")).toBe("0x046e69636b0365746800");
  });
  it("encodes the root", () => {
    expect(dnsEncode("")).toBe("0x00");
  });
  it("rejects empty labels", () => {
    expect(() => dnsEncode("a..eth")).toThrow();
  });
});

describe("resources and ids", () => {
  it("key resource is keccak256 of the key bytes", () => {
    expect(keyResource("avatar")).toBe(BigInt(keccak256(toHex("avatar"))));
  });
  it("labelId is keccak256 of the label", () => {
    expect(labelId("nick")).toBe(BigInt(keccak256(toHex("nick"))));
  });
});

describe("salts", () => {
  it("are deterministic and name-specific", () => {
    expect(resolverSalt("a.paidcheck.eth")).toBe(resolverSalt("a.paidcheck.eth"));
    expect(resolverSalt("a.paidcheck.eth")).not.toBe(resolverSalt("b.paidcheck.eth"));
    expect(resolverSalt("paidcheck.eth")).not.toBe(userRegistrySalt("paidcheck.eth"));
  });
});

describe("roles", () => {
  it("admin role is role << 128", () => {
    expect(admin(ResolverRoles.SET_TEXT)).toBe(1n << 132n);
  });
  it("owner roles exclude UPGRADE", () => {
    expect(RESOLVER_OWNER_ROLES & ResolverRoles.UPGRADE).toBe(0n);
    expect(RESOLVER_OWNER_ROLES & admin(ResolverRoles.SET_TEXT)).not.toBe(0n);
  });
});
