// A stack name is also its folder name in the stacks folder and its Docker Compose project name:
// lower-case letters, digits, "-" and "_", starting with a letter or digit – never a path.
export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

// Stackmoor's own Docker Compose projects: the panel ("stackmoor"), Caddy ("stackmoor-caddy"),
// Newt ("stackmoor-newt") and VPN tunnels ("stackmoor-vpn-…"). A stack with such a name would
// share their project, so `up --remove-orphans` or `down` could stop or remove them.
export function isReservedName(name) {
  const n = String(name || '');
  return n === 'stackmoor' || n.startsWith('stackmoor-');
}

/** A name a user's stack may have: a valid folder/project name that is not one of Stackmoor's own. */
export function isStackName(name) {
  return NAME_RE.test(String(name || '')) && !isReservedName(name);
}
