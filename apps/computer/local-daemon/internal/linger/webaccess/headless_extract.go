package webaccess

type rawDOMExtraction struct {
	URL              string     `json:"url"`
	Title            string     `json:"title"`
	Text             string     `json:"text"`
	HasPasswordInput bool       `json:"has_password_input"`
	IframeURLs       []string   `json:"iframe_urls"`
	Links            []serpLink `json:"links"`
}

const openPageExtractJS = `(() => {
  const isVisible = (el) => {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rects = el.getClientRects();
    return rects && rects.length > 0 && (el.offsetWidth > 0 || el.offsetHeight > 0 || rects[0].width > 0);
  };
  const hasPasswordInput = Array.from(document.querySelectorAll('input[type="password"]')).some(isVisible);
  const iframeURLs = Array.from(document.querySelectorAll('iframe[src]'))
    .map((f) => f.src || f.getAttribute('src') || '')
    .filter(Boolean);
  const root = document.querySelector('main, article, [role="main"]') || document.body;
  let text = '';
  if (root) {
    const clone = root.cloneNode(true);
    clone.querySelectorAll('script, style, noscript, svg, template').forEach((n) => n.remove());
    text = (clone.innerText || clone.textContent || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  }
  return {
    url: location.href,
    title: document.title || '',
    text,
    has_password_input: hasPasswordInput,
    iframe_urls: iframeURLs,
    links: []
  };
})()`

const serpExtractJS = `(() => {
  const isVisible = (el) => {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  };
  const hasPasswordInput = Array.from(document.querySelectorAll('input[type="password"]')).some(isVisible);
  const iframeURLs = Array.from(document.querySelectorAll('iframe[src]'))
    .map((f) => f.src || f.getAttribute('src') || '')
    .filter(Boolean);
  const links = [];
  const host = (location.hostname || '').toLowerCase();
  if (host.includes('bing.')) {
    document.querySelectorAll('li.b_algo').forEach((item) => {
      const a = item.querySelector('h2 a[href]');
      if (!a) return;
      const snippetEl = item.querySelector('.b_caption p, .b_algoSlug, p');
      links.push({
        title: (a.innerText || a.textContent || '').trim(),
        url: a.href || '',
        snippet: snippetEl ? (snippetEl.innerText || snippetEl.textContent || '').trim() : ''
      });
    });
  } else if (host.includes('baidu.com')) {
    document.querySelectorAll('#content_left .result, #content_left .c-container').forEach((item) => {
      const a = item.querySelector('h3 a[href], .t a[href]');
      if (!a) return;
      const mu = (item.getAttribute('mu') || '').trim();
      const rawUrl = mu && /^https?:\/\//i.test(mu) ? mu : (a.href || '');
      const unresolved = !(mu && /^https?:\/\//i.test(mu)) && /baidu\.com\/link/i.test(rawUrl);
      const snippetEl = item.querySelector('.content-right_8Zs40, .c-abstract, .c-span-last, [class*="content-right"]');
      links.push({
        title: (a.innerText || a.textContent || '').trim(),
        url: rawUrl,
        snippet: snippetEl ? (snippetEl.innerText || snippetEl.textContent || '').trim() : '',
        unresolved
      });
    });
  } else if (host.includes('search.brave.com')) {
    document.querySelectorAll('#results .snippet[data-type="web"], #results [data-type="web"], .result-wrapper').forEach((item) => {
      const a = item.querySelector('a[href]');
      if (!a) return;
      const titleEl = item.querySelector('.title, .heading-serpresult, h2, h3') || a;
      const snippetEl = item.querySelector('.snippet-description, .snippet-content, p');
      links.push({
        title: (titleEl.innerText || titleEl.textContent || '').trim(),
        url: a.href || '',
        snippet: snippetEl ? (snippetEl.innerText || snippetEl.textContent || '').trim() : ''
      });
    });
  } else if (host.includes('sogou.com')) {
    document.querySelectorAll('.results .vrwrap, .results .rb').forEach((item) => {
      const a = item.querySelector('h3 a[href], .vr-title a[href], .pt a[href]');
      if (!a) return;
      const dataUrl = (a.getAttribute('data-url') || item.getAttribute('data-url') || '').trim();
      const rawUrl = dataUrl && /^https?:\/\//i.test(dataUrl) ? dataUrl : (a.href || '');
      const unresolved = !(dataUrl && /^https?:\/\//i.test(dataUrl)) && /sogou\.com\/link/i.test(rawUrl);
      const snippetEl = item.querySelector('.star-wiki, .space-txt, .ft, p');
      links.push({
        title: (a.innerText || a.textContent || '').trim(),
        url: rawUrl,
        snippet: snippetEl ? (snippetEl.innerText || snippetEl.textContent || '').trim() : '',
        unresolved
      });
    });
  } else if (host.includes('search.yahoo.com')) {
    document.querySelectorAll('#web ol li div.dd.algo, #web ol li div.algo, div.dd.algo').forEach((item) => {
      const a = item.querySelector('h3.title a[href], h3 a[href], a.ac-algo[href]');
      if (!a) return;
      const snippetEl = item.querySelector('.compText, .compText p, p');
      links.push({
        title: (a.innerText || a.textContent || '').trim(),
        url: a.href || '',
        snippet: snippetEl ? (snippetEl.innerText || snippetEl.textContent || '').trim() : ''
      });
    });
  } else if (host.includes('yandex.')) {
    document.querySelectorAll('li.serp-item').forEach((item) => {
      const a = item.querySelector('h2 a[href], a.OrganicTitle-Link[href], a.Link[href]');
      if (!a) return;
      const titleEl = item.querySelector('h2, .OrganicTitleContentSpan') || a;
      const snippetEl = item.querySelector('.OrganicTextContentSpan, .TextContainer, .organic__text');
      links.push({
        title: (titleEl.innerText || titleEl.textContent || '').trim(),
        url: a.href || '',
        snippet: snippetEl ? (snippetEl.innerText || snippetEl.textContent || '').trim() : ''
      });
    });
  } else {
    const container = document.querySelector('#search, #rso') || document.body;
    if (container) {
      container.querySelectorAll('a[href]').forEach((a) => {
        const h3 = a.querySelector('h3');
        if (!h3) return;
        const block = a.closest('.g, .MjjYud, [data-hveid]') || a.parentElement;
        let snippet = '';
        if (block) {
          const snipEl = block.querySelector('[data-sncf], .VwiC3b, [style*="-webkit-line-clamp"]');
          if (snipEl) snippet = (snipEl.innerText || snipEl.textContent || '').trim();
        }
        links.push({
          title: (h3.innerText || h3.textContent || '').trim(),
          url: a.href || '',
          snippet
        });
      });
    }
  }
  const text = (document.body ? (document.body.innerText || '') : '').slice(0, 6000);
  return {
    url: location.href,
    title: document.title || '',
    text,
    has_password_input: hasPasswordInput,
    iframe_urls: iframeURLs,
    links
  };
})()`
