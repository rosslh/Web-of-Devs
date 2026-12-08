import { lookup as dnsLookup, LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { IncomingHttpHeaders } from 'node:http';
import { BlockList, isIP } from 'node:net';

// The site health check: can a visitor load this entry inside the directory's iframe? It covers
// the submission criteria a plain request can settle (6: HTTPS, 9: embeddable) and the site
// loading at all. The rest need a browser or judgment and stay with /review-submissions.

export type HealthResult =
  | { outcome: 'pass' }
  // The site is broken for visitors; `reason` is a short code such as `dns` or `http_404`.
  | { outcome: 'fail'; reason: string }
  // An answer that says nothing about what a visitor sees (bot walls, rate limits).
  | { outcome: 'inconclusive'; reason: string }
  // No usable answer at all; changes nothing either way.
  | { outcome: 'unknown'; reason: string };

// The health columns of an entry whose site has not failed (see site-health.service.ts).
export const HEALTHY: {
  readonly health_failure: string | null;
  readonly health_failure_count: number;
  readonly health_hidden_at: Date | null;
} = { health_failure: null, health_failure_count: 0, health_hidden_at: null };

// Failed daily checks in a row before an entry is hidden. One bad day (a deploy, an expired
// certificate renewed that morning) is not enough; two in a row is a site that is down.
export const HIDE_AFTER_FAILURES = 2;

export type HealthState = {
  health_failure: string | null;
  health_failure_count: number;
  health_hidden_at: Date | null;
};

// What a check result changes for an entry, or null when nothing changes (so passing entries
// are not written, which would bump updated_at every day). A failure counts against an entry.
// A pass or an inconclusive answer (the site responds, but not to a script) ends a failure
// streak and brings back a hidden entry, since visitors may well see the site. An unknown
// result changes nothing.
export function nextHealthState(
  row: Pick<HealthState, 'health_failure_count' | 'health_hidden_at'> &
    Partial<Pick<HealthState, 'health_failure'>>,
  result: HealthResult,
  now: Date,
): HealthState | null {
  if (result.outcome === 'unknown') {
    // Can't tell, so leave the entry as it is, but let admins see why a hidden entry is
    // still hidden (it may load fine in a browser).
    if (row.health_hidden_at === null || row.health_failure === result.reason)
      return null;
    return {
      health_failure: result.reason,
      health_failure_count: row.health_failure_count,
      health_hidden_at: row.health_hidden_at,
    };
  }
  if (result.outcome !== 'fail') {
    if (row.health_failure_count === 0 && row.health_hidden_at === null)
      return null;
    return { ...HEALTHY };
  }
  const count = row.health_failure_count + 1;
  return {
    health_failure: result.reason,
    health_failure_count: count,
    health_hidden_at:
      row.health_hidden_at ?? (count >= HIDE_AFTER_FAILURES ? now : null),
  };
}

// The health columns to write when an entry's URL changes, or null for none. The old record
// was about the old URL, so a visible entry starts clean. A hidden one stays hidden, one failure
// short of the threshold, so the next check of the new URL decides: a pass shows it, a failure
// keeps it hidden. Changing the URL therefore never makes a broken entry visible by itself.
export function healthAfterUrlChange(
  current: Pick<HealthState, 'health_failure_count' | 'health_hidden_at'>,
): Partial<HealthState> | null {
  if (current.health_hidden_at) {
    return { health_failure_count: HIDE_AFTER_FAILURES - 1 };
  }
  return current.health_failure_count === 0 ? null : { ...HEALTHY };
}

const DIRECTORY_ORIGIN_HOST = 'webofdevs.com';
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 15_000;
const USER_AGENT =
  'Mozilla/5.0 (compatible; WebOfDevsHealthCheck/1.0; +https://webofdevs.com/about)';
// Statuses that bot protection and rate limiting send to a script but not to a browser. A
// Cloudflare challenge is a 403; a 503 is a site that is down, so it counts as a failure.
const INCONCLUSIVE_STATUSES = new Set([401, 403, 429]);
// Node cannot tell these apart from a certificate browsers reject too: a site that serves only
// its leaf certificate (Chrome fetches the missing intermediate, Node does not) gets the same
// codes as one signed by a private CA. So they neither count against an entry nor for it.
const UNKNOWN_TLS_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

// IPv4 ranges that are not globally routable unicast (RFC 6890 and friends).
const NON_PUBLIC_IPV4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  NON_PUBLIC_IPV4.addSubnet(network, prefix, 'ipv4');
}
// IPv6 is allowed only inside global unicast 2000::/3. That leaves out loopback, unique-local,
// link-local, multicast, and every form that embeds an IPv4 address (::ffff:0:0/96 mapped,
// ::/96 compatible, 64:ff9b::/96 NAT64), which could otherwise reach a private IPv4 host.
const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet('2000::', 3, 'ipv6');

// True for anything that is not a public unicast address, including strings that are not
// addresses at all (fail closed).
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return NON_PUBLIC_IPV4.check(address, 'ipv4');
  if (version === 6) return !GLOBAL_IPV6.check(address, 'ipv6');
  return true;
}

function headerValues(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

// Does a frame-ancestors source expression let https://webofdevs.com embed the page?
function sourceAllowsDirectory(source: string): boolean {
  const s = source.toLowerCase();
  // CSP3 lets http: sources match the https equivalent.
  if (['*', 'https:', 'https://*', 'http:', 'http://*'].includes(s))
    return true;
  return new RegExp(
    `^(https?://)?${DIRECTORY_ORIGIN_HOST.replace('.', '\\.')}(:443|:\\*)?(/.*)?$`,
  ).test(s);
}

// Why the browser would refuse to show this response in the directory's iframe, or null.
export function frameBlockReason(headers: IncomingHttpHeaders): string | null {
  // Every CSP policy is enforced, so one frame-ancestors directive that leaves the directory
  // out blocks the frame.
  let hasFrameAncestors = false;
  for (const header of headerValues(headers['content-security-policy'])) {
    for (const policy of header.split(',')) {
      const directive = policy
        .split(';')
        .map((d) => d.trim())
        .find((d) => d.toLowerCase().startsWith('frame-ancestors'));
      if (!directive) continue;
      hasFrameAncestors = true;
      const sources = directive.split(/\s+/).slice(1);
      if (!sources.some(sourceAllowsDirectory)) return 'csp_frame_ancestors';
    }
  }
  // Browsers ignore X-Frame-Options when frame-ancestors is present.
  if (hasFrameAncestors) return null;

  // X-Frame-Options, as the HTML standard processes it: the comma-separated values, trimmed,
  // lowercased and de-duplicated. Several different values block only if one of them is a
  // recognised keyword; a single value blocks if it is deny or sameorigin (the directory is
  // always cross-origin). Anything else, such as ALLOW-FROM, is ignored.
  const values = new Set(
    headerValues(headers['x-frame-options'])
      .flatMap((h) => h.split(','))
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean),
  );
  if (values.size > 1) {
    return ['deny', 'sameorigin', 'allowall'].some((v) => values.has(v))
      ? 'x_frame_options'
      : null;
  }
  if (values.has('deny') || values.has('sameorigin')) return 'x_frame_options';
  return null;
}

// Resolves like dns.lookup but refuses hosts that resolve to a private or loopback address,
// so a submitted URL cannot reach the server's own network (checked at connect time, which
// also covers DNS rebinding between a check and the request).
function guardedLookup(
  hostname: string,
  options: { all?: boolean; family?: number },
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
): void {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, []);
    if (
      addresses.length === 0 ||
      addresses.some((a) => isPrivateAddress(a.address))
    ) {
      const e: NodeJS.ErrnoException = new Error(
        `${hostname} resolves to a private address`,
      );
      e.code = 'EPRIVATE';
      return callback(e, []);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

type Response = { status: number; headers: IncomingHttpHeaders };

function get(url: URL): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'GET',
        lookup: guardedLookup as never,
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        },
      },
      (res) => {
        // Only the status and headers matter; drop the body.
        res.destroy();
        resolve({ status: res.statusCode ?? 0, headers: res.headers });
      },
    );
    // A deadline for the whole request, not just idle time, so a server that trickles its
    // headers cannot hold the check open.
    const deadline = setTimeout(
      () =>
        req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })),
      TIMEOUT_MS,
    );
    req.on('close', () => clearTimeout(deadline));
    req.on('error', reject);
    req.end();
  });
}

function errorReason(error: NodeJS.ErrnoException): string {
  const code = error.code ?? '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA')
    return 'dns';
  if (code === 'EPRIVATE') return 'private_address';
  if (code === 'ETIMEDOUT') return 'timeout';
  if (code === 'ECONNREFUSED') return 'connection_refused';
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME|ERR_TLS/.test(code))
    return 'tls';
  return code ? `network_${code.toLowerCase()}` : 'network_error';
}

// True when a result says the request never got a usable answer: the kind of failure that a
// broken network, resolver or CA bundle on the checking side would cause for every site (a
// public canary resolving to a private address means the resolver is sinkholing).
export function isNetworkFailure(result: HealthResult): boolean {
  if (result.outcome === 'unknown') return true;
  return (
    result.outcome === 'fail' &&
    /^(dns|timeout|tls|connection_refused|private_address|network_)/.test(
      result.reason,
    )
  );
}

export async function checkSite(rawUrl: string): Promise<HealthResult> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { outcome: 'fail', reason: 'bad_url' };
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // The directory is served over HTTPS, so the browser blocks an http:// frame.
    if (url.protocol !== 'https:') {
      return {
        outcome: 'fail',
        reason: hop === 0 ? 'not_https' : 'redirect_to_http',
      };
    }
    // Node skips the lookup hook for IP literals, so check those here.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && isPrivateAddress(host)) {
      return { outcome: 'fail', reason: 'private_address' };
    }

    let response: Response;
    try {
      response = await get(url);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (UNKNOWN_TLS_CODES.has(err.code ?? '')) {
        return { outcome: 'unknown', reason: 'tls_unverified_chain' };
      }
      return { outcome: 'fail', reason: errorReason(err) };
    }

    const { status, headers } = response;
    if (status >= 300 && status < 400 && headers.location) {
      try {
        url = new URL(headers.location, url);
      } catch {
        return { outcome: 'fail', reason: 'bad_redirect' };
      }
      continue;
    }
    if (INCONCLUSIVE_STATUSES.has(status)) {
      return { outcome: 'inconclusive', reason: `http_${status}` };
    }
    if (status < 200 || status >= 300) {
      return { outcome: 'fail', reason: `http_${status}` };
    }
    const blocked = frameBlockReason(headers);
    if (blocked) return { outcome: 'fail', reason: blocked };
    return { outcome: 'pass' };
  }
  return { outcome: 'fail', reason: 'too_many_redirects' };
}
