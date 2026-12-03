import 'dotenv/config'
import mongoose from 'mongoose'

import AuthorProfile from '../models/authorProfile.js'
import BookSale from '../models/bookSale.js'
/*
  Imported for its side effect, which is the whole reason it is here.

  `--undo` populates the payment behind each sale, and mongoose will only
  populate a ref whose model has been registered. A script that imports just
  the collections it names directly gets `MissingSchemaError` at the moment it
  tries -- after connecting, after reporting, with nothing written.
*/
import Payment from '../models/payment.js'
import User from '../models/User.js'
import { CLEARING_DAYS } from '../services/authorWallet.js'

/**
 * Moves a demo author's sales back past the clearing window, so the payout
 * queue can be exercised without waiting a week.
 *
 * This exists because the seven-day wait is deliberate and correct, and the
 * only way to test what happens after it is either to wait or to move the
 * clock. Waiting is right for real money and useless for a staging check.
 *
 * It is dangerous by nature -- ageing a sale is exactly how money becomes
 * withdrawable early -- so the blast radius is bounded in three ways, and all
 * three have to hold:
 *
 *   It refuses to run against production, by name. Not a convention, a check.
 *   It touches only sales whose author signed up as `demo.*@readhub.study`,
 *   which is the seeded demo set and nobody real.
 *   It reports and changes nothing unless told `--apply`, like every other
 *   script here.
 *
 * `--undo` puts the dates back where it found them, because a sale's `soldAt`
 * is the basis of an author's statement and a test should not leave one
 * permanently claiming to have happened in the past.
 *
 * Usage:
 *   node dist/scripts/ageDemoSales.js              # report, change nothing
 *   node dist/scripts/ageDemoSales.js --apply
 *   node dist/scripts/ageDemoSales.js --undo --apply
 */

/** Only these accounts. The seeded demo authors and nobody else. */
const DEMO_EMAIL = /^demo\.[a-z]+@readhub\.study$/i

/**
 * `--undo` restores a sale's date from the payment that settled it.
 *
 * The first version stamped the original `soldAt` onto the sale under a key
 * of its own and restored from that. The key is not in the schema, and
 * Mongoose strips unknown paths on an update without saying so -- so the
 * marker was never written, `--undo` found nothing, and the dates it promised
 * to restore were gone the moment it ran.
 *
 * Restoring from `payment.paidAt` is better than the marker would have been
 * even if it had worked. It is an independent record of when the money
 * actually moved, written by settlement rather than by this script, so the
 * undo derives the truth instead of trusting something this file wrote about
 * itself.
 */

/**
 * Runs only where staging can be positively identified.
 *
 * The first version asked whether this looked like production and keyed on
 * `NODE_ENV === 'production'` among other things -- which is true on staging
 * too, because `NODE_ENV` selects an optimised build and says nothing about
 * which environment it is deployed to. So the guard refused everywhere and
 * the script could not run at all.
 *
 * Inverted rather than corrected. Asking "is this production?" fails open the
 * day a signal is missing or renamed; asking "can I prove this is staging?"
 * fails closed, which is the direction a tool that makes money withdrawable
 * early should fail in. An environment it cannot recognise is one it refuses.
 */
function requireStaging(): void {
  const signals = [
    process.env.APP_ENV,
    process.env.FRONTEND_URL,
    process.env.MONGO_URI,
    process.env.MONGODB_URI,
  ]
    .filter(Boolean)
    .join(' ')

  if (/prod/i.test(process.env.APP_ENV ?? '')) {
    console.error('[age] refusing: APP_ENV says production.')
    process.exit(1)
  }

  if (!/staging/i.test(signals)) {
    console.error(
      '[age] refusing: nothing here says staging. Ageing a sale makes money withdrawable early, which is the one thing the clearing window exists to prevent, so this runs only where staging can be proved rather than merely assumed.',
    )
    process.exit(1)
  }
}

async function main(): Promise<void> {
  requireStaging()
  // Referenced so the import is not elided; registration is what matters.
  void Payment

  const apply = process.argv.includes('--apply')
  const undo = process.argv.includes('--undo')

  const uri = process.env.MONGO_URI ?? process.env.MONGODB_URI
  if (!uri) {
    console.error('[age] no MONGO_URI')
    process.exit(1)
  }
  await mongoose.connect(uri)
  console.log(`[age] connected${apply ? '' : '  (dry run -- nothing will change)'}`)

  const demoUsers = await User.find({ email: { $regex: DEMO_EMAIL } }).select('_id email').lean()
  if (demoUsers.length === 0) {
    console.log('[age] no demo accounts found. Nothing to do.')
    await mongoose.disconnect()
    return
  }
  console.log(`[age] demo accounts: ${demoUsers.map((u) => u.email).join(', ')}`)

  const ids = demoUsers.map((u) => u._id)

  if (undo) {
    /*
      Every demo sale whose date no longer matches the payment that settled
      it. That difference is what ageing produced, so it is also what undoing
      it has to remove -- and a sale this script never touched has the two in
      agreement and is left alone.
    */
    const sales = await BookSale.find({ author: { $in: ids }, payment: { $exists: true } })
      .populate<{ payment: { paidAt: Date } }>('payment', 'paidAt')
      .lean()

    const moved = sales.filter(
      (sale) =>
        sale.payment?.paidAt && sale.soldAt.getTime() !== sale.payment.paidAt.getTime(),
    )

    console.log(`[age] ${moved.length} sale(s) to put back`)
    for (const sale of moved) {
      console.log(
        `  "${sale.bookTitle}"  ${sale.soldAt.toISOString()} -> ${sale.payment.paidAt.toISOString()}`,
      )
    }

    if (!apply) {
      console.log('[age] dry run. Re-run with --undo --apply.')
      await mongoose.disconnect()
      return
    }

    for (const sale of moved) {
      await BookSale.updateOne({ _id: sale._id }, { $set: { soldAt: sale.payment.paidAt } })
    }
    console.log(`[age] put ${moved.length} sale(s) back to when they were paid`)
    await mongoose.disconnect()
    return
  }

  /*
    One day past the window, not a year. Far enough that the sale has cleared,
    close enough that the dates on the statement still look like something
    that could have happened.
  */
  const target = new Date(Date.now() - (CLEARING_DAYS + 1) * 86_400_000)

  const sales = await BookSale.find({
    author: { $in: ids },
    soldAt: { $gt: target },
  }).lean()

  console.log(`[age] ${sales.length} sale(s) inside the clearing window`)
  for (const sale of sales) {
    console.log(
      `  "${sale.bookTitle}"  ${sale.soldAt.toISOString()} -> ${target.toISOString()}  (${sale.authorEarningsMinor / 100} ${sale.currency})`,
    )
  }

  if (!apply) {
    console.log('[age] dry run. Re-run with --apply.')
    await mongoose.disconnect()
    return
  }

  for (const sale of sales) {
    await BookSale.updateOne({ _id: sale._id }, { $set: { soldAt: target } })
  }
  console.log(`[age] moved ${sales.length} sale(s) past the ${CLEARING_DAYS}-day window`)

  /* What the author will now see, so the operator can check it took. */
  for (const user of demoUsers) {
    const profile = await AuthorProfile.findOne({ user: user._id }).select('penName').lean()
    const total = await BookSale.aggregate([
      { $match: { author: user._id } },
      { $group: { _id: null, total: { $sum: '$authorEarningsMinor' } } },
    ])
    if (total[0]?.total) {
      console.log(`[age] ${profile?.penName ?? user.email}: ${total[0].total / 100} earned`)
    }
  }

  await mongoose.disconnect()
}

main().catch((error) => {
  console.error('[age] failed', error)
  process.exit(1)
})
