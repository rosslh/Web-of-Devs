import { effectiveUrl } from './app.service';

describe('effectiveUrl', () => {
  const current = {
    manual_website_url: null as string | null,
    website_url: 'https://a.dev',
  };

  it('is unchanged when the update names no URL column', () => {
    expect(effectiveUrl({ name: 'X' }, current)).toBe('https://a.dev');
  });
  it('ignores an undefined URL column, as the update does', () => {
    expect(effectiveUrl({ website_url: undefined }, current)).toBe(
      'https://a.dev',
    );
  });
  it('prefers a new manual URL', () => {
    expect(effectiveUrl({ manual_website_url: 'https://b.dev' }, current)).toBe(
      'https://b.dev',
    );
  });
  it('sees a changed scraped URL', () => {
    expect(effectiveUrl({ website_url: 'https://c.dev' }, current)).toBe(
      'https://c.dev',
    );
  });
  it('keeps a manual URL over a changed scraped one', () => {
    expect(
      effectiveUrl(
        { website_url: 'https://c.dev' },
        { manual_website_url: 'https://m.dev', website_url: 'https://a.dev' },
      ),
    ).toBe('https://m.dev');
  });
});
