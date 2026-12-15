import { describe, expect, it } from 'vitest';
import { formatMoney, wonValue } from '../server/marketing/conversions';
import { helperSnippet } from '../server/marketing/helper-script';
import { escapeAttr, injectBeforeBodyEnd, isCompleteDocument, wireLeadForms } from '../server/marketing/html';
import { imageFileName, publicFileUrl, sniffImage } from '../server/marketing/images';
import { parseLeadFields, validateLead } from '../server/marketing/leads';
import { trackedDestination } from '../server/marketing/links';
import { SlidingWindowLimiter } from '../server/marketing/ratelimit';
import { channelFromQuery, cleanReferrer, isBot, normaliseChannel, normaliseLinkCode, stripControl } from '../server/marketing/visitor';
import { HttpError } from '../server/util/errors';

const WIRING = { action: '/p/demo/lead', channel: 'reddit', link: 'abc1234' };
const wire = (html: string) => wireLeadForms(html, WIRING);

describe('wireLeadForms', () => {
  it('rewrites only forms marked data-lead-form, keeping their other attributes', () => {
    const { html, forms } = wire(
      `<FORM Data-Lead-Form id="f1" class='a b' METHOD=get Action="https://x.test/a" enctype="text/plain" target=_top data-note="a > b" novalidate><input name=email></FORM><form id="other" action="/search"></form>`,
    );
    expect(forms).toBe(1);
    expect(html).toMatch(/^<form Data-Lead-Form id="f1" class='a b' data-note="a > b" novalidate method="post" action="\/p\/demo\/lead"><div data-rm-fields/);
    expect(html).not.toMatch(/x\.test|text\/plain|_top|METHOD/);
    expect(html).toContain('<input name=email></FORM><form id="other" action="/search"></form>');
  });

  it('adds the honeypot and the attribution fields to every lead form', () => {
    const { html, forms } = wire('<form data-lead-form></form><p>x</p><form data-lead-form="signup"/></form>');
    expect(forms).toBe(2);
    expect(html.match(/name="company_website"/g)).toHaveLength(2);
    expect(html.match(/<input type="hidden" name="ch" value="reddit">/g)).toHaveLength(2);
    expect(html.match(/<input type="hidden" name="l" value="abc1234">/g)).toHaveLength(2);
    expect(html).toContain('<form data-lead-form="signup" method="post" action="/p/demo/lead">');
  });

  it('escapes attribution values', () => {
    const { html } = wireLeadForms('<form data-lead-form></form>', { action: '/p/x/lead', channel: '"><script>', link: '' });
    expect(html).toContain('value="&quot;&gt;&lt;script&gt;"');
  });

  it('leaves forms inside comments, scripts, styles and textareas alone', () => {
    const src = [
      '<!-- <form data-lead-form> -->',
      '<script>document.write("<form data-lead-form>")</script>',
      '<SCRIPT type="text/template"><form data-lead-form></form></SCRIPT >',
      '<style>/* <form data-lead-form> */</style>',
      '<textarea><form data-lead-form></textarea>',
      '<!--><form data-lead-form id="real"></form>',
    ].join('\n');
    const { html, forms } = wire(src);
    expect(forms).toBe(1);
    expect(html).toContain('<form data-lead-form id="real" method="post"');
    expect(html.replace(/<form data-lead-form id="real"[\s\S]*$/, '')).toBe(src.replace(/<form data-lead-form id="real"[\s\S]*$/, ''));
  });

  it('copes with broken markup without hanging', () => {
    expect(wire('<form data-lead-form title="unterminated>').forms).toBe(0);
    expect(wire('a < b and <3 <form data-lead-form').forms).toBe(0);
    const big = `<a title='x>${'<b>'.repeat(50_000)}<form data-lead-form></form>`;
    const started = Date.now();
    expect(wire(big).forms).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('returns the document unchanged when there is no lead form', () => {
    const src = '<!doctype html><html><body><form action="/q"></form></body></html>';
    expect(wire(src)).toEqual({ html: src, forms: 0 });
  });
});

describe('injectBeforeBodyEnd / helperSnippet', () => {
  it('inserts before the last </body>, else </html>, else at the end', () => {
    expect(injectBeforeBodyEnd('<body><p>"</body>"</p></BODY ></html>', 'S')).toBe('<body><p>"</body>"</p>S</BODY ></html>');
    expect(injectBeforeBodyEnd('<html><p>x</p></html>', 'S')).toBe('<html><p>x</p>S</html>');
    expect(injectBeforeBodyEnd('<p>x</p>', 'S')).toBe('<p>x</p>S');
  });

  it('embeds the action as a safe script literal and hides forms on the thank-you view', () => {
    const plain = helperSnippet({ action: '/p/demo/lead', thanks: false });
    expect(plain.startsWith('<script data-rainmaker-helper>')).toBe(true);
    expect(plain).toContain('var ACTION = "/p/demo/lead";');
    expect(plain.match(/<\/script/gi)).toHaveLength(1);
    expect(plain).not.toContain('<!--');
    expect(plain).toContain("var FIELDS = 'data-rm-fields';");
    expect(plain).toContain("trap.name = 'company_website'");
    const hostile = helperSnippet({ action: '/p/</script><script>alert(1)//', thanks: true });
    expect(hostile.match(/<\/script/gi)).toHaveLength(1);
    expect(hostile.startsWith('<style data-rainmaker-helper>[data-lead-form]{display:none!important}</style>')).toBe(true);
  });

  it('recognises complete documents', () => {
    expect(isCompleteDocument('<!doctype html><HTML lang="en"><body></body></HTML>')).toBe(true);
    expect(isCompleteDocument('<div>fragment</div>')).toBe(false);
    expect(escapeAttr(`a&b"c'd<e>`)).toBe('a&amp;b&quot;c&#39;d&lt;e&gt;');
  });
});

describe('lead fields', () => {
  it('sorts fields into columns, attribution, honeypot and extra data', () => {
    const lead = parseLeadFields({
      NAME: ' Ada\tL ',
      email: 'A@B.CO',
      Phone: '555 0100',
      Message: ' line 1\r\nline 2\u0000 ',
      interests: ['seo', 'ads', ''],
      agree: false,
      nested: { a: 1 },
      __proto__: 'x',
      ch: 'Facebook Group',
      l: 'abc1234',
      company_website: '',
      link: 'mine',
    });
    expect(lead).toMatchObject({ honeypot: false, name: 'Ada L', email: 'a@b.co', phone: '555 0100', message: 'line 1\r\nline 2', channel: 'facebook-group', link: 'abc1234' });
    expect(lead.extra).toEqual([
      ['interests', 'seo, ads'],
      ['agree', 'no'],
      ['form_link', 'mine'],
    ]);
    const hostile = parseLeadFields(JSON.parse('{"__proto__":{"polluted":true},"constructor":"x","email":"a@b.co"}') as Record<string, unknown>);
    expect(hostile.extra).toEqual([]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(parseLeadFields({ company_website: ' x ' }).honeypot).toBe(true);
    expect(parseLeadFields({ company_website: '  ' }).honeypot).toBe(false);
  });

  it('validates contact details and sizes', () => {
    const ok = (fields: Record<string, unknown>) => () => validateLead(parseLeadFields(fields));
    expect(ok({ email: 'someone@example.co.uk' })).not.toThrow();
    expect(ok({ phone: '+44 (0)20 7946 0958 ext. 12' })).not.toThrow();
    expect(ok({ name: 'x' })).toThrow(HttpError);
    expect(ok({ email: 'a@b' })).toThrow(/valid email/);
    expect(ok({ email: 'a b@c.de' })).toThrow(/valid email/);
    expect(ok({ phone: 'call me' })).toThrow(/valid phone/);
    expect(ok({ phone: '1'.repeat(21) })).toThrow(/valid phone/);
  });
});

describe('SlidingWindowLimiter', () => {
  it('enforces every window and frees capacity as time passes', () => {
    const MIN = 60_000;
    const limiter = new SlidingWindowLimiter([
      { windowMs: MIN, max: 5 },
      { windowMs: 24 * 60 * MIN, max: 30 },
    ]);
    let now = 1_000_000;
    for (let i = 0; i < 5; i++) {
      expect(limiter.allows('v', now)).toBe(true);
      limiter.record('v', now);
    }
    expect(limiter.allows('v', now)).toBe(false);
    expect(limiter.allows('other', now)).toBe(true);
    now += MIN + 1;
    expect(limiter.allows('v', now)).toBe(true);
    for (let i = 5; i < 30; i++) {
      now += 13_000; // under 5 per minute
      expect(limiter.allows('v', now)).toBe(true);
      limiter.record('v', now);
    }
    now += 2 * MIN;
    expect(limiter.allows('v', now)).toBe(false); // 30 today
    now += 24 * 60 * MIN;
    expect(limiter.allows('v', now)).toBe(true);
  });

  it('keeps the key map bounded, dropping the least recently used keys', () => {
    const limiter = new SlidingWindowLimiter([{ windowMs: 60_000, max: 1 }], 100);
    limiter.record('keep', 0);
    for (let i = 0; i < 1000; i++) {
      limiter.record(`k${i}`, i);
      if (i % 50 === 0) limiter.record('keep', i); // recently used
    }
    expect(limiter.size).toBeLessThanOrEqual(100);
    expect(limiter.allows('keep', 999)).toBe(false);
  });
});

describe('trackedDestination', () => {
  const a = { channel: 'reddit', code: 'abc1234', campaignSlug: 'acme', ownHost: 'sell.example.com' };

  it('appends UTM parameters without re-encoding the existing query', () => {
    expect(trackedDestination('https://shop.test/buy?sig=a%2Bb+c&x=%7E#pay', a)).toBe(
      'https://shop.test/buy?sig=a%2Bb+c&x=%7E&utm_source=reddit&utm_medium=rainmaker&utm_campaign=acme#pay',
    );
    expect(trackedDestination('https://shop.test/?utm_medium=cpc&utm_campaign=spring', { ...a, channel: '' })).toBe(
      'https://shop.test/?utm_medium=cpc&utm_campaign=spring&utm_source=other',
    );
  });

  it('adds ch and l only for our own landing pages', () => {
    expect(trackedDestination('https://www.sell.example.com/p/offer/', a)).toBe(
      'https://www.sell.example.com/p/offer/?utm_source=reddit&utm_medium=rainmaker&utm_campaign=acme&ch=reddit&l=abc1234',
    );
    expect(trackedDestination('https://sell.example.com/pricing', a)).not.toContain('ch=');
    expect(trackedDestination('https://other.test/p/offer', a)).not.toContain('ch=');
  });
});

describe('visitor helpers', () => {
  it('spots obvious bots without flagging real browsers', () => {
    const bots = [
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
      'WhatsApp/2.23.20.0 A',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
      'python-requests/2.31.0',
      'RainmakerBot/1.0',
      'Go-http-client/2.0',
      '',
      'Mozilla',
    ];
    const humans = [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
      'Mozilla/5.0 (Linux; Android 10; CUBOT P40) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0]',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
    ];
    for (const ua of bots) expect(isBot(ua), ua).toBe(true);
    for (const ua of humans) expect(isBot(ua), ua).toBe(false);
  });

  it('normalises channels, link codes, referrers and text', () => {
    expect(normaliseChannel('  Facebook Group! ')).toBe('facebook-group');
    expect(normaliseChannel('Réseau.Social')).toBe('reseau.social');
    expect(normaliseChannel(42)).toBe('');
    expect(normaliseChannel('x'.repeat(80))).toHaveLength(40);
    expect(channelFromQuery({ utm_source: 'News Letter' })).toBe('news-letter');
    expect(channelFromQuery({ ch: 'reddit', utm_source: 'x' })).toBe('reddit');
    expect(normaliseLinkCode('abc1234')).toBe('abc1234');
    expect(normaliseLinkCode('abc 1234')).toBe('');
    expect(cleanReferrer('https://mail.example.com/inbox/1?email=a@b.co#x')).toBe('https://mail.example.com/inbox/1');
    expect(cleanReferrer('android-app://com.google.android.gm/')).toBe('');
    expect(cleanReferrer('not a url')).toBe('');
    expect(stripControl('a\u0000b\u0007c\td\ne')).toBe('abc\td\ne');
  });
});

describe('images and conversions helpers', () => {
  it('identifies image formats from their bytes', () => {
    expect(sniffImage(Buffer.from('89504e470d0a1a0a0000', 'hex'))?.mime).toBe('image/png');
    expect(sniffImage(Buffer.from('ffd8ffe000104a464946', 'hex'))?.ext).toBe('jpg');
    expect(sniffImage(Buffer.from('GIF89a....', 'latin1'))?.mime).toBe('image/gif');
    expect(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]))?.mime).toBe('image/webp');
    expect(sniffImage(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypavif')]))?.mime).toBe('image/avif');
    expect(sniffImage(Buffer.from('<svg></svg>'))).toBeNull();
  });

  it('names image files safely with the right extension', () => {
    expect(imageFileName('../../etc/passwd', 'x', 'png')).toBe('etc-passwd.png');
    expect(imageFileName('Hero.webp', 'x', 'jpg')).toBe('hero.jpg');
    expect(imageFileName(undefined, '   ', 'png')).toBe('image.png');
    expect(imageFileName('***', 'Sunset over Lisbon rooftops, golden hour, film look', 'png')).toBe('sunset-over-lisbon-rooftops-golden-hour.png');
    expect(publicFileUrl('https://a.test', { id: 'fil_1', name: 'a b#c.png' })).toBe('https://a.test/f/fil_1/a%20b%23c.png');
  });

  it('computes the won value and formats money', () => {
    expect(wonValue({ status: 'qualified', value: 900 }, 49)).toBe(49);
    expect(wonValue({ status: 'won', value: 49 }, 20.5)).toBe(69.5);
    expect(wonValue({ status: 'won', value: null }, 10)).toBe(10);
    expect(wonValue({ status: 'new', value: 300 }, null)).toBeUndefined();
    expect(formatMoney(1234.5, 'USD')).toBe('$1,234.50');
    expect(formatMoney(5, 'EUR')).toBe('€5.00');
  });
});
