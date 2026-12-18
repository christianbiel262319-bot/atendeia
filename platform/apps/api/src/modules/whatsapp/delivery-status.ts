import type { MessageStatus } from "../../generated/prisma/enums.js";

export function nextOutboundStatus(current: MessageStatus, providerStatus: string): MessageStatus {
  // A late sent/failed receipt must not erase confirmed delivery or reading.
  if (current === "RECEIVED" || current === "READ") return current;
  if (providerStatus === "read") return "READ";
  if (current === "DELIVERED") return current;
  if (providerStatus === "delivered") return "DELIVERED";
  if (providerStatus === "failed" && (current === "QUEUED" || current === "SENT")) return "FAILED";
  if (providerStatus === "sent" && current === "QUEUED") return "SENT";
  return current;
}
