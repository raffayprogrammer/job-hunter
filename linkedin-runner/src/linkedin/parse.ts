/** linkedin.com/company/acme-inc/about -> acme-inc */
export function slugFromUrl(url: string): string | null {
  const m = url.match(/linkedin\.com\/company\/([^/?#]+)/i);
  return m ? decodeURIComponent(m[1]).toLowerCase() : null;
}

/** Any company href -> one canonical company URL. */
export function normaliseCompanyUrl(href: string): string | null {
  const slug = slugFromUrl(href);
  if (!slug || /^(setup|unavailable)$/.test(slug)) return null;
  return `https://www.linkedin.com/company/${slug}/`;
}
