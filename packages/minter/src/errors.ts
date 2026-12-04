/** A failure that retrying cannot fix: the job goes straight to refund. */
export class TerminalError extends Error {}

/** Seller input rejected before payment (or found invalid at mint time: terminal). */
export class MintInputError extends Error {}

export const errorMessage = (e: unknown) => (e instanceof Error ? (e.message.split("\n")[0] ?? e.message) : String(e));
