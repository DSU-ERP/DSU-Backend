import { isIP } from "node:net";

// A database on the same machine or a private network (e.g. the VPS Docker
// bridge 172.30.0.1) never sends traffic over the internet, so TLS is optional
// there. Anything else, including every hostname, must use verified TLS.
export function isPrivateDatabaseHost(hostname) {
  const host = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost") return true;
  if (isIP(host) === 6) return host === "::1";
  if (isIP(host) !== 4) return false;
  const [a, b] = host.split(".").map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
