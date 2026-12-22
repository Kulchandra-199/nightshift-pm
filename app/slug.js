export function slug(title) {
  let slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  slug = slug.replace(/^-*|-*$/g, '');
  if (slug.length > 30) {
    slug = slug.slice(0, 30);
    if (slug.endsWith('-')) {
      slug = slug.slice(0, -1);
    }
  }
  return slug;
}