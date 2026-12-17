// Automatically upgrades relative Open Graph / X (Twitter) social card image URLs
// and injects canonical URL metadata on whatever Pages or custom domain is used.

export async function onRequest(context) {
  const response = await context.next();
  const contentType = response.headers.get('content-type') || '';

  if (!contentType.includes('text/html') || typeof HTMLRewriter === 'undefined') {
    return response;
  }

  const origin = new URL(context.request.url).origin;

  return new HTMLRewriter()
    .on('meta[property="og:image"], meta[name="twitter:image"]', {
      element(el) {
        const content = el.getAttribute('content');
        if (content && content.startsWith('/')) {
          el.setAttribute('content', `${origin}${content}`);
        }
      }
    })
    .on('head', {
      element(el) {
        el.append(
          `<meta property="og:url" content="${origin}/" /><link rel="canonical" href="${origin}/" />`,
          { html: true }
        );
      }
    })
    .transform(response);
}
