import xss from 'xss';

const VIDEO = /^https:\/\/(www\.youtube-nocookie\.com|www\.youtube\.com|player\.vimeo\.com)\//;
const plain = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'div', 'span', 'section', 'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup', 'small', 'blockquote', 'code', 'pre',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'caption', 'figure', 'figcaption'];
const filter = new xss.FilterXSS({
  whiteList: {
    ...Object.fromEntries(plain.map((t) => [t, ['id']])),
    a: ['href', 'title', 'target', 'id'], img: ['src', 'alt', 'title', 'width', 'height', 'loading'], iframe: ['src', 'title', 'width', 'height', 'allowfullscreen', 'loading'],
    th: ['scope', 'colspan', 'rowspan'], td: ['colspan', 'rowspan'],
  },
  stripIgnoreTag: true,
  stripIgnoreTagBody: ['script', 'style', 'noscript', 'template', 'svg', 'math'],
  css: false,
  safeAttrValue: (tag, name, value) => {
    const v = xss.friendlyAttrValue(value).trim();
    if (name === 'href' && !(isWebLink(v) || /^(mailto:|tel:|#)/i.test(v))) return '';
    if (name === 'src' && !(tag === 'iframe' ? VIDEO.test(v) : isWebLink(v))) return '';
    return xss.escapeAttrValue(v);
  },
});

// A web address, or a path on this site. Refuses javascript:, data: and //other-site.
export const isWebLink = (v) => typeof v === 'string' && v.length <= 2000 && (/^https?:\/\/[^\s]+$/i.test(v) || /^\/(?![/\\])[^\s]*$/.test(v));
// Staff write in a visual editor, so bodies are HTML. Anything that could run a script is removed before saving.
// Links that open a new tab need no rel="noopener": browsers now assume it.
export const cleanHtml = (html) => filter.process(html ?? '');

const noTags = new xss.FilterXSS({ whiteList: {}, stripIgnoreTag: true, stripIgnoreTagBody: ['script', 'style'] });
export const plainText = (html) => noTags.process((html ?? '').replace(/<\/(p|li|h\d|div|td|th)>|<br\s*\/?>/gi, ' $&'))
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
