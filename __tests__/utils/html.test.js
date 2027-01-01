import { expect, it } from '@jest/globals';
import { cleanHtml, isWebLink, plainText } from '../../src/utils/html.js';

it.each([
  '<img src=x onerror=alert(1)>', '<svg><animate onbegin=alert(1)></svg>', '<a href="java&#115;cript:alert(1)">x</a>', '<a href="JaVaScRiPt:alert(1)">x</a>', '<a href="java\tscript:alert(1)">x</a>',
  '<iframe src="https://evil.test/"></iframe>', '<iframe srcdoc="<script>alert(1)</script>"></iframe>', '<form action="https://evil.test"><input name=p></form>', '<meta http-equiv=refresh content="0;url=javascript:alert(1)">',
  '<p style="background:url(javascript:alert(1))">x</p>', '<scr<script>ipt>alert(1)</script>', '<img src="data:text/html,<script>alert(1)</script>">', '<a href="//evil.test">x</a>', '<math><mi xlink:href="javascript:alert(1)">',
])('removes %s', (html) => {
  expect(cleanHtml(html)).not.toMatch(/<(script|svg|form|input|meta|math|animate)|\son\w+=|srcdoc|style=|javascript:|evil|data:/i);
});

it('keeps ordinary formatting, pictures and videos', () => {
  const html = '<h2 id="a">Title</h2><p><strong>Hi</strong> <a href="https://x.test/?a=1&amp;b=2" target="_blank">link</a></p><img src="/a.png" alt="A"><iframe src="https://www.youtube-nocookie.com/embed/x"></iframe>';
  expect(cleanHtml(html)).toBe(html);
  expect(cleanHtml(cleanHtml(html))).toBe(html);
});
it('reads text and links', () => {
  expect(plainText('<p>Fees &amp; dates</p><p>Now</p>')).toBe('Fees & dates Now');
  expect(['/a', 'https://a.b'].every(isWebLink)).toBe(true);
  expect(['//a', '/\\a', 'javascript:x', 'data:x'].some(isWebLink)).toBe(false);
});
