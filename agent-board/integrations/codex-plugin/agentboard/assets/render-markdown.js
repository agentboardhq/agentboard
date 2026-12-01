/* Render untrusted board/model text with Markdown structure, never executable HTML. */
(function () {
  const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const parser = new marked.Marked({gfm: true, breaks: false, renderer: {
    html: token => escape(token.text),
    image: token => escape(token.text || 'Image')
  }});
  window.renderMarkdown = function (target, value) {
    const text = String(value || '');
    if (target.markdownSource === text) return;
    target.markdownSource = text;
    try {
      const fragment = DOMPurify.sanitize(parser.parse(text), {
        RETURN_DOM_FRAGMENT: true,
        ALLOWED_TAGS: ['p','br','hr','h1','h2','h3','h4','h5','h6','strong','em','del','blockquote','ul','ol','li','pre','code','a','table','thead','tbody','tr','th','td','input'],
        ALLOWED_ATTR: ['href','title','start','type','checked','disabled','align'],
        ALLOW_DATA_ATTR: false,
        ALLOW_ARIA_ATTR: false
      });
      for (const link of fragment.querySelectorAll('a')) {
        const href = link.getAttribute('href') || '';
        if (!/^(https?:|mailto:|#)/i.test(href)) link.removeAttribute('href');
        else { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
      }
      for (const input of fragment.querySelectorAll('input')) {
        input.type = 'checkbox'; input.disabled = true;
      }
      target.replaceChildren(fragment);
    } catch (_) {
      target.textContent = text;
    }
  };
})();
