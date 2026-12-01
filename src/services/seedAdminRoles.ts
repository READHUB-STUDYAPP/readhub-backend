import User from '../models/User.js'

/**
 * Gives the administrators who predate roles a role.
 *
 * Before this, admin access was one bit, so there is no record of who was
 * meant to be able to do what. Two rules, chosen so that nobody loses the
 * ability to do their job and nobody silently gains a power they never had:
 *
 *   The bootstrap account -- the one SEED_ADMIN_EMAIL names -- becomes owner.
 *   It is the account the system was set up with, and somebody has to be able
 *   to invite the others.
 *
 *   Everyone else becomes manager. They keep plans, gating, moderation and
 *   reconciliation, and lose only the two powers that are hard to undo:
 *   inviting administrators, and stopping payments for every customer.
 *
 * Runs on every boot and only ever fills a blank. An administrator who has
 * been given a role deliberately is never overwritten by a restart -- which
 * is the difference between a migration and a policy that reasserts itself
 * every time the process cycles.
 */
export async function seedAdminRoles(): Promise<void> {
  try {
    const ownerEmail = (process.env.SEED_ADMIN_EMAIL ?? '').trim().toLowerCase()

    if (ownerEmail) {
      const promoted = await User.updateOne(
        { email: ownerEmail, role: 'admin', adminRole: { $exists: false } },
        { $set: { adminRole: 'owner' } },
      )
      if (promoted.modifiedCount) {
        console.log('[admin] the bootstrap account is now the owner', { email: ownerEmail })
      }
    } else {
      console.warn('[admin] SEED_ADMIN_EMAIL is not set, so no owner could be identified')
    }

    /*
      Everyone else, and only where the field is absent.

      If no owner exists at all -- no SEED_ADMIN_EMAIL, or it names nobody --
      this would leave a panel where nobody can invite anyone. Said loudly
      rather than left to be discovered.
    */
    const rest = await User.updateMany(
      { role: 'admin', adminRole: { $exists: false } },
      { $set: { adminRole: 'manager' } },
    )

    if (rest.modifiedCount) {
      console.log('[admin] existing administrators defaulted to manager', {
        count: rest.modifiedCount,
      })
    }

    const owners = await User.countDocuments({ role: 'admin', adminRole: 'owner' })
    if (owners === 0) {
      console.error(
        '[admin] NO OWNER EXISTS. Nobody can invite administrators or pause payments. ' +
          'Set SEED_ADMIN_EMAIL to an existing admin and restart, or promote one directly.',
      )
    }
  } catch (error) {
    // Not fatal to boot. Without it, admins fall back to manager at the
    // capability check, which is the safe end of the range.
    console.error('[admin] could not seed admin roles', error)
  }
}
