/**
 * ERC-8004 agent registration file ("Agent URI and Agent Registration File").
 * "The agentURI ... MAY use any URI scheme such as ipfs://, https://, or a base64-encoded
 * data: URI (e.g., data:application/json;base64,eyJ0eXBlIjoi...) for fully on-chain metadata."
 *
 * paidcheck stores the file on-chain as a data: URI: nothing to host, and a reader that
 * pins tokenURI to a block gets the exact file that was valid at that block.
 */
export const REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";

/** ERC-8478 section 6: a payee the seller may be paid at (CAIP-2 network + payTo). */
export interface Payee {
  network: string;
  payTo: string;
  delegation?: { message: Record<string, string>; signature: string };
}

export interface Service {
  name: string;
  endpoint: string;
  version?: string;
  /** ERC-8478 section 6, on the x402 service. */
  payees?: Payee[];
}

export interface Registration {
  agentId: number;
  agentRegistry: string;
}

export interface RegistrationFile {
  type: string;
  name: string;
  description: string;
  image?: string;
  services: Service[];
  registrations: Registration[];
  supportedTrust?: string[];
  [extra: string]: unknown;
}

const DATA_PREFIX = "data:application/json;base64,";

export function encodeDataUri(file: RegistrationFile): string {
  return DATA_PREFIX + Buffer.from(JSON.stringify(file), "utf8").toString("base64");
}

/** Decodes a data: agentURI. Other schemes are fetched by the readers package (later milestones). */
export function decodeDataUri(uri: string): RegistrationFile {
  if (!uri.startsWith(DATA_PREFIX)) throw new Error("not a base64 JSON data: URI");
  const file = JSON.parse(Buffer.from(uri.slice(DATA_PREFIX.length), "base64").toString("utf8"));
  if (file?.type !== REGISTRATION_TYPE) throw new Error("not an ERC-8004 registration-v1 file");
  if (!Array.isArray(file.services) || !Array.isArray(file.registrations)) throw new Error("malformed registration file");
  return file as RegistrationFile;
}

/** The ENS name the registration file claims ({"name":"ENS","endpoint":"<name>"}), if any. */
export function ensNameOf(file: RegistrationFile): string | undefined {
  return file.services.find((s) => s.name === "ENS")?.endpoint;
}
