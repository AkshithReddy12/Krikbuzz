// Which address a request came from, for the log in and sign up limits.
import { isIP, isIPv4 } from 'node:net';
import { config } from './config.js';

// One home or phone gets 2^64 IPv6 addresses, so they count as one: the first four groups.
function sameNetwork(ip) {
  const v4 = ip.replace(/^::ffff:(?=\d+\.)/i, ''); // an IPv4 address written as IPv6
  if (isIPv4(v4)) return v4;
  const [head, tail] = ip.split('%')[0].split('::').map((part) => (part ? part.split(':') : []));
  // An IPv4 ending takes the room of two groups.
  const size = (part) => part.length + (part.at(-1)?.includes('.') ? 1 : 0);
  const groups = tail ? [...head, ...Array(8 - size(head) - size(tail)).fill('0'), ...tail] : head;
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

// The header is only read when CLIENT_IP_HEADER names it, because without a proxy that
// sets it, anyone could write their own. If it is missing or odd, req.ip is used.
export function headerAddress(req, header = config.clientIpHeader) {
  const value = header && req.get(header)?.trim();
  return isIP(value ?? '') ? value : null;
}

export function clientAddress(req, header) {
  const ip = headerAddress(req, header) ?? req.ip ?? '';
  return isIP(ip) ? sameNetwork(ip) : ip;
}
