/**
 * Enhanced Access Control role bits.
 *
 * Resolver roles: contracts-v2 src/resolver/libraries/PermissionedResolverLib.sol.
 * Registry roles: contracts-v2 src/registry/libraries/RegistryRolesLib.sol.
 * Docs (https://docs.ens.domains/ensv2/permissioned-resolver): "Each role has a
 * corresponding admin role at role << 128".
 */
export const admin = (role: bigint): bigint => role << 128n;

export const ROOT_RESOURCE = 0n;

export const ResolverRoles = {
  SET_ADDRESS: 1n << 0n,
  SET_TEXT: 1n << 4n,
  SET_CONTENTHASH: 1n << 8n,
  SET_ABI: 1n << 12n,
  SET_INTERFACE: 1n << 16n,
  SET_NAME: 1n << 20n,
  SET_DATA: 1n << 24n,
  LINK: 1n << 28n,
  UPGRADE: 1n << 124n,
} as const;

export const RegistryRoles = {
  REGISTRAR: 1n << 0n,
  REGISTER_RESERVED: 1n << 4n,
  SET_PARENT: 1n << 8n,
  UNREGISTER: 1n << 12n,
  RENEW: 1n << 16n,
  SET_SUBREGISTRY: 1n << 20n,
  SET_RESOLVER: 1n << 24n,
  /** Admin-only role: (1 << 28) << 128. */
  CAN_TRANSFER_ADMIN: (1n << 28n) << 128n,
  SET_URI: 1n << 36n,
  UPGRADE: 1n << 124n,
} as const;

/** Every resolver role plus its admin, excluding UPGRADE (kept with the operator only). */
export const RESOLVER_OWNER_ROLES = Object.entries(ResolverRoles)
  .filter(([k]) => k !== "UPGRADE")
  .reduce((acc, [, r]) => acc | r | admin(r), 0n);

/** All resolver roles including UPGRADE, for paidcheck's own operator. */
export const RESOLVER_OPERATOR_ROLES = Object.values(ResolverRoles).reduce(
  (acc, r) => acc | r | admin(r),
  0n,
);

/** All registry roles for the operator of a per-name UserRegistry. */
export const REGISTRY_OPERATOR_ROLES = Object.values(RegistryRoles).reduce(
  (acc, r) => (r === RegistryRoles.CAN_TRANSFER_ADMIN ? acc | r : acc | r | admin(r)),
  0n,
);

/**
 * Roles the ETHRegistrar grants to a .eth owner (REGISTRATION_ROLE_BITMAP in
 * contracts-v2 src/registrar/ETHRegistrar.sol). Reused for subnames.
 */
export const NAME_OWNER_ROLES =
  RegistryRoles.SET_SUBREGISTRY |
  admin(RegistryRoles.SET_SUBREGISTRY) |
  RegistryRoles.SET_RESOLVER |
  admin(RegistryRoles.SET_RESOLVER) |
  RegistryRoles.CAN_TRANSFER_ADMIN;

/**
 * Registry roles for a subname owned by a seller: none.
 * The seller holds the token but cannot setResolver, setSubregistry, renew, unregister or
 * transfer it (transfers need ROLE_CAN_TRANSFER_ADMIN on the token, PermissionedRegistry._update).
 * paidcheck keeps control through its root roles on the UserRegistry. This matters because
 * resolver roles are per key, not per name: the binding is only safe while the name keeps
 * pointing at the resolver instance paidcheck deployed for it.
 */
export const SELLER_NAME_ROLES = 0n;
