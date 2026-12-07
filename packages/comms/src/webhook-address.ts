import { isIP } from "node:net";

/** Whether an IPv4 address (dotted, already parsed by URL) is one a webhook must not call: private, loopback, link-local, shared, reserved or multicast. */
function privateV4(host: string): boolean {
  const [a, b, c] = host.split(".").map(Number) as [number, number, number];
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224
    // Documentation ranges (TEST-NET-2 and -3); TEST-NET-1 is inside 192.0/16 above.
    || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

/**
 * Whether a webhook may call this IP address: a public IPv4 address, or global unicast IPv6
 * (2000::/3). Used on the endpoint as typed and again on every address DNS answers at delivery.
 */
export function isPublicAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "");
  const kind = isIP(bare);
  if (kind === 4) return !privateV4(bare);
  if (kind !== 6) return false;
  // 2000::/3: the first group, as a number, from 0x2000 to 0x3fff ("2::1" is 0x0002, not global).
  const first = bare.split(":")[0]!;
  return /^[0-9a-f]{1,4}$/i.test(first) && parseInt(first, 16) >= 0x2000 && parseInt(first, 16) <= 0x3fff;
}
