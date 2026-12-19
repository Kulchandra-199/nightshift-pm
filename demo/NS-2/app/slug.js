// NS-2 builder stand-in (used when Tirion writes nothing). One bug on purpose: the cut can leave a trailing dash.
export function slug(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
}
