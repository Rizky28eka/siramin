// Who may do what, checked on the server for every request. Hiding a button is never the control.
// Roles follow README "Roles and permissions"; device identities are not API users.
export type Role = 'owner' | 'operator' | 'admin';
export type Permission = 'read' | 'pump' | 'clear-fault' | 'ack' | 'zone-config' | 'tokens' | 'audit';

const MATRIX: Record<Role, ReadonlySet<Permission>> = {
  owner: new Set<Permission>(['read', 'pump', 'clear-fault', 'ack', 'zone-config', 'tokens', 'audit']),
  operator: new Set<Permission>(['read', 'pump', 'clear-fault', 'ack']),
  admin: new Set<Permission>(['read', 'audit']),
};

export const ROLES: readonly Role[] = ['owner', 'operator', 'admin'];

export function can(role: Role, p: Permission): boolean {
  return MATRIX[role]?.has(p) ?? false;
}

export function isRole(v: unknown): v is Role {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v);
}
