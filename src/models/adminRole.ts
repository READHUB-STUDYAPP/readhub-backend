/**
 * What an administrator may do, now that administrators can move money.
 *
 * Until this, admin access was one bit: anybody who held it could archive a
 * plan, gate a feature, read the whole audit trail, stop payments for every
 * customer, and invite more administrators. That was survivable when the panel
 * only listed readers and books. It stopped being survivable the moment a
 * switch in it could halt revenue.
 *
 * Three tiers rather than a grid of checkboxes. A permissions matrix is more
 * flexible and nobody maintains it; by the second month everyone has been
 * granted everything because it was quicker than thinking about it. Three
 * named roles stay legible, and the names say what they are for.
 *
 * `role` on the User model stays `'user' | 'admin'`, untouched. Every existing
 * check keeps working, and this sits beside it rather than replacing it --
 * which is what keeps a change to permissions from becoming a change to
 * authentication.
 */

export type AdminRole = 'owner' | 'manager' | 'support'

export const ADMIN_ROLES: AdminRole[] = ['owner', 'manager', 'support']

/**
 * The things an administrator can be allowed to do.
 *
 * Named for the action rather than the screen, because screens get renamed and
 * split and a permission called `viewBillingPage` means nothing a year later.
 */
export type AdminCapability =
  /** See the panel at all: readers, books, the dashboard. */
  | 'panel.view'
  /** Create, edit and archive plans. */
  | 'billing.plans'
  /** Decide which features require a plan. */
  | 'billing.gating'
  /** Run reconciliation by hand. */
  | 'billing.reconcile'
  /** Stop and resume payments for everybody. */
  | 'billing.switch'
  /** Read the audit trail. */
  | 'audit.read'
  /** Invite administrators and change their roles. */
  | 'admins.manage'
  /** Decide reports, hide profiles. */
  | 'moderation.act'
  /**
   * Approve or reject an author's identity, and open the document they sent.
   *
   * Separate from `moderation.act` because the thing being handled is
   * different in kind: a moderator decides whether a post stays up, this
   * decides whether to open somebody's passport photograph. Support can see
   * that a submission exists and cannot look at it.
   */
  | 'authors.verify'
  /**
   * Read and change the commission ReadHub takes from a book sale.
   *
   * Its own capability because it is the only setting here that changes what
   * a third party -- the author -- is paid. `billing.plans` is about what we
   * charge our own customers; this is about what we deduct from somebody
   * else's money, and the two deserve to be grantable apart.
   */
  | 'commission.manage'
  /**
   * Decide a withdrawal, and read the bank mandate behind it.
   *
   * Not `commission.manage`, although both concern money leaving. That one is
   * granted to a manager on the explicit grounds that a rate change "is not
   * hard to undo: a change binds nothing already sold" -- and that argument
   * does not survive being reused for a transfer, which cannot be undone at
   * all once a bank has made it.
   *
   * This file's own threshold for owner-only is `billing.switch`, "the two
   * things that are hard to undo". A payout is harder to undo than pausing
   * payments, so it belongs at that tier rather than one below it.
   */
  | 'payouts.manage'

/**
 * Who may do what.
 *
 * Read down a column to see what a role cannot do, which is the question
 * actually asked when somebody is being given access.
 */
const GRANTS: Record<AdminRole, AdminCapability[]> = {
  /*
    Owner. Everything, including the two that can hurt: inviting more
    administrators, and stopping payments for every customer at once.
  */
  owner: [
    'panel.view',
    'billing.plans',
    'billing.gating',
    'billing.reconcile',
    'billing.switch',
    'audit.read',
    'admins.manage',
    'moderation.act',
    'authors.verify',
    'commission.manage',
    'payouts.manage',
  ],

  /*
    Manager. Runs the product day to day -- prices, gating, moderation,
    reconciliation -- and cannot do the two things that are hard to undo. A
    manager who needs to stop payments can still ask an owner, and that
    conversation is the point.
  */
  manager: [
    'panel.view',
    'billing.plans',
    'billing.gating',
    'billing.reconcile',
    'audit.read',
    'moderation.act',
    'authors.verify',
    /*
      A commission rate is a pricing decision a manager already makes for
      plans, and it is not hard to undo: a change binds nothing already sold,
      because every sale froze its own rate.
    */
    'commission.manage',
  ],

  /*
    Support. Reads nearly everything, and changes one thing.

    This used to say "changes nothing", and that was its best feature: an
    investigation could rule a support account out of having altered what was
    being investigated. Book review is no longer behind a capability, so it is
    no longer true -- support decides a listing like anybody else. Every
    decision is still recorded against the administrator who made it, so the
    log still answers who; it no longer answers "not them" for free.

    The two capabilities below are still all it holds. What changed is that
    this list is no longer the whole answer to "what can support do?", and a
    reader who assumes it is will be wrong about listings.
  */
  support: ['panel.view', 'audit.read'],
}

/** Whether a role carries a capability. Unknown roles carry nothing. */
export function adminCan(role: AdminRole | undefined | null, capability: AdminCapability): boolean {
  if (!role) return false
  return GRANTS[role]?.includes(capability) ?? false
}

/** Everything a role may do, for the panel to shape itself around. */
export function capabilitiesOf(role: AdminRole | undefined | null): AdminCapability[] {
  if (!role) return []
  return [...(GRANTS[role] ?? [])]
}

/**
 * The role assumed for an administrator whose account has none recorded.
 *
 * The accounts that predate roles. Manager is the tier that can run the
 * product but cannot invite administrators or halt payments, which is the
 * right thing to assume about somebody whose access was granted before those
 * powers were separable.
 */
export const FALLBACK_ADMIN_ROLE: AdminRole = 'manager'

/**
 * Capabilities the fallback does NOT confer.
 *
 * The fallback exists to grandfather what an account could already do, and it
 * quietly hands over anything later added to `manager` as well. Adding
 * `commission.manage` there gave every pre-roles administrator the power to
 * change what authors are paid -- a thing that did not exist when their access
 * was granted, so nobody ever decided they should have it. Capabilities listed
 * here are granted only to a role somebody chose. Nothing is taken away by
 * that: there was nothing there to take.
 */
export const GRANTED_BY_ROLE_ONLY: AdminCapability[] = ['commission.manage', 'payouts.manage']

/**
 * What an administrator may actually do, given the role recorded on their
 * account -- or the absence of one.
 *
 * The single answer, used by the capability middleware and by the panel's own
 * `/me`, so a screen never offers a control the server will refuse.
 */
export function effectiveCapabilities(
  recorded: AdminRole | undefined | null,
): AdminCapability[] {
  const granted = capabilitiesOf(recorded ?? FALLBACK_ADMIN_ROLE)
  if (recorded) return granted
  return granted.filter((capability) => !GRANTED_BY_ROLE_ONLY.includes(capability))
}

/** For the invite screen, newest-tier-last so the list reads as it escalates. */
export const ADMIN_ROLE_LABELS: Record<AdminRole, { label: string; description: string }> = {
  support: {
    label: 'Support',
    description: 'Reads the panel and the audit log. Reviews book listings.',
  },
  manager: {
    label: 'Manager',
    description: 'Runs plans, gating, moderation, reconciliation and book review.',
  },
  owner: {
    label: 'Owner',
    description: 'Everything, including inviting admins and pausing payments.',
  },
}
