import { isIP } from "node:net";

/** Whether an IPv4 address (dotted, already parsed by URL) is one a webhook must not call: private, loopback, link-local, shared, reserved or multicast. */
function privateV4(host: string): boolean {
  const [a, b] = host.split(".").map(Number) as [number, number];
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

/**
 * Whether a webhook may call this IP address: a public IPv4 address, or global unicast IPv6
 * (2000::/3). Used on the endpoint as typed and again on every address DNS answers at delivery.
 */
export function isPublicAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "");
  const kind = isIP(bare);
  return kind === 4 ? !privateV4(bare) : kind === 6 ? /^[23][0-9a-f]{0,3}:/i.test(bare) : false;
}
