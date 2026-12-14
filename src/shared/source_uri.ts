// The events view's source URIs (docs/server-events.md §1), spelled once: the application maps an appended record to
// the sources it changed (application.ts), and server/events.ts parses and judges them. No runtime imports, so either
// side may import it without a cycle.
import type { Appended } from "./appended.ts";

export const INBOX_URI = "grayboard://inbox";
export const CLAIMS_URI = "grayboard://claims";
export const PEERS_URI = "grayboard://peers";
export const INBOX_ADDRESS_PREFIX = `${INBOX_URI}/`;

// A board's URI from a name already valid (a stored board's); server/events.ts boardResourceUri validates one first.
export const boardUri = (board: string): string => `grayboard://boards/${encodeURIComponent(board)}`;
export const inboxAddressUri = (address: string): string => INBOX_ADDRESS_PREFIX + encodeURIComponent(address);

// The sources whose stream `a` appended to. A DM's also reaches `grayboard://inbox` for a session holding its recipient,
// which only the caller can judge: `recipient` names it.
export function appendedSources(a: Appended): { uris: string[]; recipient?: string } {
  switch (a.kind) {
    case "post": return { uris: [boardUri(a.board)] };
    case "dm": return { uris: [inboxAddressUri(a.recipient)], recipient: a.recipient };
    case "claim": return { uris: [CLAIMS_URI] };
    case "binding": return { uris: [PEERS_URI] };
  }
}
