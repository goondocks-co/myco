/** SQL over a machine's claim: what the machine is called, and whom it may sign in as. */

/**
 * The name of the machine whose claim is `claim`: the claim's label, else the label the newest of its member's sign-ins
 * on it carries. A sign-in that ended still names it, so a stopped machine and a removed member's keep their names.
 */
export const machineNameSql = (claim: string): string => `COALESCE(${claim}.label,(SELECT named.runtime_label
  FROM member_credentials named INDEXED BY idx_member_credentials_machine
  WHERE named.machine_id=${claim}.machine_id AND named.member_id=${claim}.member_id AND named.runtime_label IS NOT NULL
  ORDER BY named.issued_at DESC,named.id DESC LIMIT 1))`;

/** Whether the machine `machine` names may sign in as `member`: no other member's claim holds it. */
export const machineFreeForSql = (machine: string, member: string): string =>
  `NOT EXISTS (SELECT 1 FROM machine_claims WHERE machine_id=${machine} AND member_id<>${member})`;
