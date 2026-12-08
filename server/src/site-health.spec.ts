import {
  checkSite,
  frameBlockReason,
  HEALTHY,
  healthAfterUrlChange,
  HIDE_AFTER_FAILURES,
  isNetworkFailure,
  isPrivateAddress,
  nextHealthState,
} from './site-health';

describe('frameBlockReason', () => {
  it.each([
    [{}, null],
    [{ 'x-frame-options': 'DENY' }, 'x_frame_options'],
    [{ 'x-frame-options': 'sameorigin' }, 'x_frame_options'],
    [{ 'x-frame-options': 'ALLOW-FROM https://webofdevs.com' }, null],
    [{ 'content-security-policy': "default-src 'self'" }, null],
    [
      { 'content-security-policy': "frame-ancestors 'self'" },
      'csp_frame_ancestors',
    ],
    [
      { 'content-security-policy': "frame-ancestors 'none'" },
      'csp_frame_ancestors',
    ],
    [{ 'content-security-policy': 'frame-ancestors *' }, null],
    [{ 'content-security-policy': 'frame-ancestors https:' }, null],
    [
      {
        'content-security-policy':
          "frame-ancestors 'self' https://webofdevs.com",
      },
      null,
    ],
    [{ 'content-security-policy': 'frame-ancestors webofdevs.com/' }, null],
    [
      { 'content-security-policy': 'frame-ancestors https://*.webofdevs.com' },
      'csp_frame_ancestors',
    ],
    [
      {
        'content-security-policy':
          'frame-ancestors https://webofdevs.com.evil.example',
      },
      'csp_frame_ancestors',
    ],
    // Every policy is enforced: one that leaves the directory out blocks.
    [
      {
        'content-security-policy': [
          'frame-ancestors *',
          "frame-ancestors 'self'",
        ],
      },
      'csp_frame_ancestors',
    ],
    // frame-ancestors overrides X-Frame-Options, in both directions.
    [
      {
        'x-frame-options': 'SAMEORIGIN',
        'content-security-policy':
          "frame-ancestors 'self' webweekly.email webofdevs.com",
      },
      null,
    ],
    [
      {
        'x-frame-options': 'SAMEORIGIN',
        'content-security-policy': "frame-ancestors 'self'",
      },
      'csp_frame_ancestors',
    ],
    // CSP3: http: sources also match https.
    [{ 'content-security-policy': 'frame-ancestors http:' }, null],
    [
      { 'content-security-policy': 'frame-ancestors http://webofdevs.com' },
      null,
    ],
    // X-Frame-Options as the HTML standard processes it.
    [{ 'x-frame-options': 'DENY-FOO' }, null],
    [{ 'x-frame-options': 'ALLOWALL' }, null],
    [{ 'x-frame-options': 'ALLOWALL, foo' }, 'x_frame_options'],
    [{ 'x-frame-options': 'foo, bar' }, null],
    [{ 'x-frame-options': 'DENY, deny' }, 'x_frame_options'],
    [{ 'x-frame-options': ['sameorigin', 'SAMEORIGIN'] }, 'x_frame_options'],
  ])('%j -> %s', (headers, expected) => {
    expect(frameBlockReason(headers)).toBe(expected);
  });
});

describe('isPrivateAddress', () => {
  it.each([
    ['127.0.0.1', true],
    ['10.1.2.3', true],
    ['172.20.0.5', true],
    ['192.168.1.1', true],
    ['169.254.169.254', true],
    ['::1', true],
    ['::ffff:10.0.0.1', true],
    ['fd00::1', true],
    // IPv4 embedded in IPv6, in the forms the URL parser produces.
    ['::ffff:7f00:1', true],
    ['::ffff:a9fe:a9fe', true],
    ['::7f00:1', true],
    ['64:ff9b::7f00:1', true],
    ['0.1.2.3', true],
    ['100.64.0.1', true],
    ['192.0.0.170', true],
    ['198.18.0.1', true],
    ['224.0.0.1', true],
    ['255.255.255.255', true],
    ['ff02::1', true],
    ['fe80::1', true],
    ['not an address', true],
    ['93.184.216.34', false],
    ['8.8.8.8', false],
    ['2606:4700::1111', false],
    ['2a00:1450:4001::1', false],
  ])('%s -> %s', (address, expected) => {
    expect(isPrivateAddress(address)).toBe(expected);
  });
});

describe('checkSite without the network', () => {
  it('fails a plain http URL', async () => {
    expect(await checkSite('http://example.com')).toEqual({
      outcome: 'fail',
      reason: 'not_https',
    });
  });
  it('fails a malformed URL', async () => {
    expect(await checkSite('not a url')).toEqual({
      outcome: 'fail',
      reason: 'bad_url',
    });
  });
  it.each([
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:169.254.169.254]/latest/meta-data/',
    'https://[64:ff9b::127.0.0.1]/',
    'https://0x7f.1/',
    'https://2130706433/',
  ])('refuses the private IP literal %s', async (url) => {
    expect(await checkSite(url)).toEqual({
      outcome: 'fail',
      reason: 'private_address',
    });
  });
  it('refuses a private IP literal', async () => {
    expect(await checkSite('https://127.0.0.1/')).toEqual({
      outcome: 'fail',
      reason: 'private_address',
    });
  });
});

describe('nextHealthState', () => {
  const now = new Date('2026-12-08T04:00:00Z');
  const earlier = new Date('2026-12-07T04:00:00Z');
  const healthy = {
    health_failure_count: 0,
    health_hidden_at: null as Date | null,
  };

  it('writes nothing for a healthy entry that passes', () => {
    expect(nextHealthState(healthy, { outcome: 'pass' }, now)).toBeNull();
  });

  it('writes nothing for a healthy entry that is inconclusive', () => {
    expect(
      nextHealthState(
        healthy,
        { outcome: 'inconclusive', reason: 'http_403' },
        now,
      ),
    ).toBeNull();
  });

  it('ends a failure streak on an inconclusive answer', () => {
    expect(
      nextHealthState(
        { health_failure_count: 1, health_hidden_at: null },
        { outcome: 'inconclusive', reason: 'http_403' },
        now,
      ),
    ).toEqual({ ...HEALTHY });
  });

  it('restores a hidden entry that is inconclusive', () => {
    expect(
      nextHealthState(
        { health_failure_count: 4, health_hidden_at: earlier },
        { outcome: 'inconclusive', reason: 'http_429' },
        now,
      ),
    ).toEqual({ ...HEALTHY });
  });

  it('counts a first failure without hiding', () => {
    expect(
      nextHealthState(healthy, { outcome: 'fail', reason: 'dns' }, now),
    ).toEqual({
      health_failure: 'dns',
      health_failure_count: 1,
      health_hidden_at: null as Date | null,
    });
  });

  it(`hides on failure number ${HIDE_AFTER_FAILURES}`, () => {
    const row = {
      health_failure_count: HIDE_AFTER_FAILURES - 1,
      health_hidden_at: null as Date | null,
    };
    expect(
      nextHealthState(row, { outcome: 'fail', reason: 'http_404' }, now)
        ?.health_hidden_at,
    ).toEqual(now);
  });

  it('keeps the original hide time while the site stays down', () => {
    const row = { health_failure_count: 5, health_hidden_at: earlier };
    expect(
      nextHealthState(row, { outcome: 'fail', reason: 'dns' }, now)
        ?.health_hidden_at,
    ).toEqual(earlier);
  });

  it('restores a hidden entry that passes', () => {
    const row = { health_failure_count: 3, health_hidden_at: earlier };
    expect(nextHealthState(row, { outcome: 'pass' }, now)).toEqual({
      health_failure: null,
      health_failure_count: 0,
      health_hidden_at: null as Date | null,
    });
  });

  it('changes nothing on an unknown result for a visible entry', () => {
    expect(
      nextHealthState(
        { health_failure_count: 1, health_hidden_at: null },
        { outcome: 'unknown', reason: 'tls_unverified_chain' },
        now,
      ),
    ).toBeNull();
  });

  it('keeps a hidden entry hidden on an unknown result, noting why', () => {
    const row = {
      health_failure: 'dns',
      health_failure_count: 3,
      health_hidden_at: earlier,
    };
    const unknown = {
      outcome: 'unknown',
      reason: 'tls_unverified_chain',
    } as const;
    expect(nextHealthState(row, unknown, now)).toEqual({
      health_failure: 'tls_unverified_chain',
      health_failure_count: 3,
      health_hidden_at: earlier,
    });
    expect(
      nextHealthState(
        { ...row, health_failure: 'tls_unverified_chain' },
        unknown,
        now,
      ),
    ).toBeNull();
  });
});

describe('healthAfterUrlChange', () => {
  const earlier = new Date('2026-12-07T04:00:00Z');

  it('leaves a healthy entry alone', () => {
    expect(
      healthAfterUrlChange({ health_failure_count: 0, health_hidden_at: null }),
    ).toBeNull();
  });
  it('clears a visible entry with failures on the old URL', () => {
    expect(
      healthAfterUrlChange({ health_failure_count: 1, health_hidden_at: null }),
    ).toEqual({ ...HEALTHY });
  });
  it('keeps a hidden entry hidden until the new URL is checked', () => {
    const update = healthAfterUrlChange({
      health_failure_count: 7,
      health_hidden_at: earlier,
    });
    expect(update).toEqual({ health_failure_count: HIDE_AFTER_FAILURES - 1 });
    // The next failure on the new URL keeps it hidden; a pass shows it.
    const row = {
      health_failure_count: HIDE_AFTER_FAILURES - 1,
      health_hidden_at: earlier,
    };
    expect(
      nextHealthState(row, { outcome: 'fail', reason: 'dns' }, new Date())
        ?.health_hidden_at,
    ).toEqual(earlier);
    expect(nextHealthState(row, { outcome: 'pass' }, new Date())).toEqual({
      ...HEALTHY,
    });
  });
});

describe('isNetworkFailure', () => {
  it.each([
    [{ outcome: 'fail', reason: 'dns' }, true],
    [{ outcome: 'fail', reason: 'timeout' }, true],
    [{ outcome: 'fail', reason: 'tls' }, true],
    [{ outcome: 'fail', reason: 'network_econnreset' }, true],
    [{ outcome: 'fail', reason: 'private_address' }, true],
    [{ outcome: 'unknown', reason: 'tls_unverified_chain' }, true],
    [{ outcome: 'fail', reason: 'x_frame_options' }, false],
    [{ outcome: 'fail', reason: 'http_404' }, false],
    [{ outcome: 'inconclusive', reason: 'http_403' }, false],
    [{ outcome: 'pass' }, false],
  ] as const)('%j -> %s', (result, expected) => {
    expect(isNetworkFailure(result)).toBe(expected);
  });
});
