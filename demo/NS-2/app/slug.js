// NS-2 builder stand-in (used when Tirion writes nothing). One bug on purpose: the cut can leave a trailing dash.
export function slug(title) {
  return title.toLowerCase().split(/[^a-z0-9]/).filter(Boolean).join('-').slice(0, 30);
}
