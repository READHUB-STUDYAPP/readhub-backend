import type { Request, Response } from 'express'
import { Types } from 'mongoose'

import FeatureSetting, {
  FEATURE_AUDIENCE,
  FEATURE_KEYS,
  FEATURE_KIND,
  FEATURE_LABELS,
  FEATURE_UNIT,
  type FeatureKey,
} from '../models/feature.js'
import YearlyDiscount, {
  MAX_YEARLY_DISCOUNT_BPS,
  YEARLY_DISCOUNT_KEY,
  yearlyDiscountBps,
  yearlyPriceFrom,
} from '../models/yearlyDiscount.js'
import Plan, {
  FLW_INTERVAL,
  type PlanAudience,
  type PlanEntitlement,
  type PlanInterval,
} from '../models/plan.js'
import PaymentIntent from '../models/paymentIntent.js'
import Payment from '../models/payment.js'
import User from '../models/User.js'
import Community from '../models/community.js'
import Subscription from '../models/subscription.js'
import { isSupportedCurrency } from '../models/money.js'
import { createPaymentPlan, deactivatePaymentPlan } from '../services/billing/flutterwave.js'
import { reconcilePayments } from '../services/billing/reconcile.js'
import { audit } from '../services/audit.js'
import { forgetFreePlans } from '../services/billing/entitlements.js'
import BillingSwitch, {
  acceptingPayments,
  BILLING_SWITCH_KEY,
} from '../models/billingSwitch.js'

/**
 * The administrator's side of billing: what is sold, and what is gated.
 *
 * Two deliberate refusals in here.
 *
 * A price is never edited. Flutterwave charges existing subscribers against the
 * plan they joined, so changing an amount would alter what people already pay
 * without their agreement -- the first they would know is their statement. A
 * price change is an archive and a new plan.
 *
 * And gating is recorded with the name of whoever did it. Turning a feature on
 * takes it away from everyone who had it for free, which is a decision someone
 * made rather than a setting that drifted.
 */

/**
 * What a caller is told when something breaks.
 *
 * Never the underlying message, even here. An administrator is more trusted
 * than an anonymous caller, but a hijacked admin session is exactly the place
 * where a Mongoose cast error naming models and schema paths, or a driver
 * error fingerprinting the stack, is worth the most. The real error goes to
 * the log, where it is useful to someone who already has the server.
 */
function serverError(res: Response, where: string, error: unknown) {
  console.error(`[billing:admin] ${where}`, error)
  return res.status(500).json({ message: 'Something went wrong. Please try again.' })
}

const param = (value: unknown): string => (Array.isArray(value) ? value[0] : String(value ?? ''))

/* ------------------------------------------------------------------ plans */

export const adminListPlans = async (_req: Request, res: Response) => {
  try {
    const plans = await Plan.find({}).sort({ audience: 1, amountMinor: 1 }).lean()

    const planIds = plans.map((plan) => plan._id)
    const counts = await Subscription.aggregate([
      { $match: { plan: { $in: planIds }, status: { $in: ['active', 'past_due', 'cancelling'] } } },
      { $group: { _id: '$plan', subscribers: { $sum: 1 } } },
    ])
    const byPlan = new Map(counts.map((row) => [String(row._id), row.subscribers as number]))

    return res.json(
      plans.map((plan) => ({
        ...plan,
        subscribers: byPlan.get(String(plan._id)) ?? 0,
        // An archived plan still serving people must not look deletable.
        removable: (byPlan.get(String(plan._id)) ?? 0) === 0,
      })),
    )
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/**
 * Creates a plan here and at Flutterwave.
 *
 * Ours first, theirs second, and `flwPlanId` is what marks it sellable. If
 * their call fails the row survives without that field -- visible to an
 * administrator, invisible to buyers, and retryable. The opposite order would
 * leave a chargeable plan at the provider that we have no record of.
 */
/**
 * Reads the entitlements off a request body, or says why it cannot.
 *
 * Accepts the old flat `features: ['a','b']` shape as well, mapping each key
 * to no ceiling -- which is exactly what including a feature used to mean, so
 * a client that has not been updated keeps working and keeps meaning the same
 * thing.
 *
 * A switch always stores `null`. Letting a number land on one would put a
 * figure in the database that nothing reads, and the first person to find it
 * would reasonably assume it did something.
 */
function parseEntitlements(
  body: Record<string, unknown>,
): { ok: true; value: PlanEntitlement[] } | { ok: false; message: string } {
  const raw = body?.entitlements

  if (raw === undefined) {
    if (!Array.isArray(body?.features)) return { ok: true, value: [] }
    const keys = body.features as string[]
    const unknown = keys.find((key) => !FEATURE_KEYS.includes(key as FeatureKey))
    if (unknown) return { ok: false, message: `Unknown feature: ${unknown}` }
    return {
      ok: true,
      value: keys.map((key) => ({ feature: key as FeatureKey, limit: null })),
    }
  }

  if (!Array.isArray(raw)) return { ok: false, message: 'Entitlements must be a list' }

  const seen = new Set<string>()
  const value: PlanEntitlement[] = []

  for (const item of raw as Record<string, unknown>[]) {
    const feature = String(item?.feature ?? '') as FeatureKey
    if (!FEATURE_KEYS.includes(feature)) {
      return { ok: false, message: `Unknown feature: ${feature || '(blank)'}` }
    }
    if (seen.has(feature)) {
      return { ok: false, message: `${feature} is listed twice` }
    }
    seen.add(feature)

    if (FEATURE_KIND[feature] === 'switch') {
      value.push({ feature, limit: null })
      continue
    }

    const limit = item?.limit
    // null, or absent, is unlimited.
    if (limit === null || limit === undefined || limit === '') {
      value.push({ feature, limit: null })
      continue
    }

    const parsed = Number(limit)
    if (!Number.isInteger(parsed) || parsed < 0) {
      return {
        ok: false,
        message: `${FEATURE_LABELS[feature]?.label ?? feature} needs a whole number of none or more, or no limit at all.`,
      }
    }
    value.push({ feature, limit: parsed })
  }

  return { ok: true, value }
}

export const adminCreatePlan = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const name = String(req.body?.name ?? '').trim()
    const audience = param(req.body?.audience)
    const interval = param(req.body?.interval) as PlanInterval
    const amountMinor = Number(req.body?.amountMinor)
    const currency = param(req.body?.currency)
    const entitlements = parseEntitlements(req.body ?? {})

    if (!name) return res.status(400).json({ message: 'A plan needs a name' })
    if (!['reader', 'community'].includes(audience)) {
      return res.status(400).json({ message: 'Unknown audience' })
    }
    if (!['monthly', 'quarterly', 'yearly'].includes(interval)) {
      return res.status(400).json({ message: 'Unknown interval' })
    }
    if (!Number.isInteger(amountMinor) || amountMinor < 1) {
      return res.status(400).json({ message: 'The amount must be a whole number of minor units' })
    }
    if (!isSupportedCurrency(currency)) {
      return res.status(400).json({ message: 'Unsupported currency' })
    }

    if (!entitlements.ok) return res.status(400).json({ message: entitlements.message })

    const plan = await Plan.create({
      name,
      description: String(req.body?.description ?? '').trim() || undefined,
      audience: audience as PlanAudience,
      interval,
      amountMinor,
      currency,
      kind: 'paid',
      entitlements: entitlements.value,
      active: true,
      createdBy: new Types.ObjectId(req.user.id),
    })

    const created = await createPaymentPlan({
      name: `ReadHub ${name}`,
      money: { amountMinor, currency },
      interval: FLW_INTERVAL[interval],
    })

    if (!created.ok) {
      await audit(req, {
        category: 'privileged',
        action: 'plan.created',
        outcome: 'failure',
        target: { type: 'plan', id: plan._id, label: plan.name },
        metadata: { reason: created.message, stage: 'provider' },
      })

      return res.status(502).json({
        message: 'The plan was saved but Flutterwave would not accept it yet. Retry setup.',
        plan,
        reason: created.message,
      })
    }

    plan.flwPlanId = String(created.data.id)
    await plan.save()

    await audit(req, {
      category: 'privileged',
      action: 'plan.created',
      target: { type: 'plan', id: plan._id, label: plan.name },
      // The price is the part somebody will want to check years later, and it
      // can never be edited afterwards -- so it is recorded at birth.
      metadata: {
        amountMinor: plan.amountMinor,
        currency: plan.currency,
        interval: plan.interval,
        audience: plan.audience,
        entitlements: plan.entitlements,
      },
    })

    return res.status(201).json(plan)
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/** Finishes a plan whose Flutterwave half did not get made. */
export const adminRetryPlanSetup = async (req: Request, res: Response) => {
  try {
    const plan = await Plan.findById(param(req.params.planId))
    if (!plan) return res.status(404).json({ message: 'No such plan' })
    if (plan.flwPlanId) return res.json(plan)

    const created = await createPaymentPlan({
      name: `ReadHub ${plan.name}`,
      money: { amountMinor: plan.amountMinor, currency: plan.currency },
      interval: FLW_INTERVAL[plan.interval],
    })
    if (!created.ok) {
      return res.status(502).json({ message: created.message })
    }

    plan.flwPlanId = String(created.data.id)
    await plan.save()

    await audit(req, {
      category: 'privileged',
      action: 'plan.setup.retried',
      target: { type: 'plan', id: plan._id, label: plan.name },
      metadata: { flwPlanId: plan.flwPlanId },
    })

    return res.json(plan)
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/**
 * Changes what a plan says, never what it costs.
 *
 * Name, description and the feature list are safe to edit in place. Amount,
 * currency and interval are not, and are refused with the reason rather than
 * silently ignored.
 */
export const adminUpdatePlan = async (req: Request, res: Response) => {
  try {
    const plan = await Plan.findById(param(req.params.planId))
    if (!plan) return res.status(404).json({ message: 'No such plan' })

    if (req.body?.kind !== undefined && String(req.body.kind) !== plan.kind) {
      return res.status(409).json({
        message: 'A plan cannot change between free and paid. Create the one you want instead.',
      })
    }

    for (const locked of ['amountMinor', 'currency', 'interval'] as const) {
      if (req.body?.[locked] !== undefined && String(req.body[locked]) !== String(plan[locked])) {
        return res.status(409).json({
          message:
            'A price cannot be changed on a plan people are already paying. Archive it and create a new one.',
        })
      }
    }

    if (req.body?.name !== undefined) plan.name = String(req.body.name).trim()
    if (req.body?.description !== undefined) {
      plan.description = String(req.body.description).trim() || undefined
    }
    if (req.body?.entitlements !== undefined || Array.isArray(req.body?.features)) {
      const parsed = parseEntitlements(req.body ?? {})
      if (!parsed.ok) return res.status(400).json({ message: parsed.message })
      plan.entitlements = parsed.value
    }

    /*
      Which monthly plan this one is the same tier as.

      Editable because a longer period created by hand -- the "New plan" form
      makes one with no link at all -- is otherwise a row that happens to
      share a name, and nothing can work out what it saves. `offer-yearly`
      sets this itself; this is the way to say it about everything else.

      Every condition below is a way the link would produce a wrong number
      rather than no number, which is the worse failure: a saving compared
      against the wrong currency, against another longer period, or against
      itself.
    */
    if (req.body?.sameTierAs !== undefined) {
      const raw = req.body.sameTierAs

      if (raw === null || raw === '') {
        plan.sameTierAs = undefined
      } else {
        if (plan.interval === 'monthly') {
          return res.status(400).json({
            message: 'A monthly plan is the tier others are compared against, not one of them.',
          })
        }

        const target = await Plan.findById(param(raw)).select('interval audience currency').lean()
        if (!target) return res.status(404).json({ message: 'No such plan to pair it with' })
        if (String(target._id) === String(plan._id)) {
          return res.status(400).json({ message: 'A plan cannot be the same tier as itself' })
        }
        if (target.interval !== 'monthly') {
          return res.status(400).json({
            message: 'Pair it with the MONTHLY plan of the same tier. The saving is against a month.',
          })
        }
        if (target.audience !== plan.audience) {
          return res.status(400).json({ message: 'Those two plans are for different audiences' })
        }
        if (target.currency !== plan.currency) {
          return res.status(400).json({
            message: 'Those two plans are priced in different currencies, so nothing can be compared',
          })
        }

        plan.sameTierAs = target._id
      }
    }

    await plan.save()

    // The free tier is cached for a few seconds behind every permission check
    // in the app. An administrator who just raised a limit should see it take
    // effect before they have finished reading the confirmation.
    if (plan.kind === 'free') forgetFreePlans()

    await audit(req, {
      category: 'privileged',
      action: 'plan.updated',
      target: { type: 'plan', id: plan._id, label: plan.name },
      metadata: { name: plan.name, entitlements: plan.entitlements },
    })

    return res.json(plan)
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/**
 * Takes a plan off sale.
 *
 * Archive, never delete. People are subscribed to it, and a subscription
 * pointing at a row that no longer exists is a subscription nobody can explain.
 */
/**
 * Changes what a plan costs.
 *
 * An administrator should be able to reprice a product whenever they like,
 * and until now the API simply refused -- `adminUpdatePlan` answers 409 on
 * `amountMinor` and tells them to archive it and create a new one by hand.
 * That is the right mechanism and the wrong amount of work: it means retyping
 * the name, the description and every entitlement, and getting any of them
 * subtly wrong produces two plans that are meant to be the same product and
 * quietly are not.
 *
 * So this is that mechanism, done in one call and done exactly. The old plan
 * is archived, a new one is created carrying everything except the price, and
 * the two are linked in the audit trail so the history of what a product cost
 * is readable afterwards.
 *
 * What it deliberately does NOT do is change what existing subscribers pay.
 * Flutterwave enrols a subscription against a specific plan, and the amount on
 * that plan is what their card is charged -- so editing it in place would
 * charge people a price they never agreed to, and the first they would know is
 * their bank statement. They stay on what they signed up for until they
 * cancel; everybody arriving after this pays the new price.
 */
export const adminRepricePlan = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const plan = await Plan.findById(param(req.params.planId))
    if (!plan) return res.status(404).json({ message: 'No such plan' })

    /*
      The free tier has no price to change. Its whole point is costing
      nothing, and `amountMinor` on it is zero by definition -- what an
      administrator wants when they reach for this on a free plan is to edit
      its limits, which `adminUpdatePlan` already does.
    */
    if (plan.kind === 'free') {
      return res.status(409).json({
        message: 'The free tier has no price. Change its limits instead.',
      })
    }

    const amountMinor = Number(req.body?.amountMinor)
    if (!Number.isInteger(amountMinor) || amountMinor < 1) {
      return res.status(400).json({ message: 'The amount must be a whole number of minor units' })
    }

    const currency = param(req.body?.currency) || plan.currency
    if (!isSupportedCurrency(currency)) {
      return res.status(400).json({ message: 'Unsupported currency' })
    }

    const interval = (param(req.body?.interval) || plan.interval) as PlanInterval
    if (!['monthly', 'quarterly', 'yearly'].includes(interval)) {
      return res.status(400).json({ message: 'Unknown interval' })
    }

    if (
      amountMinor === plan.amountMinor &&
      currency === plan.currency &&
      interval === plan.interval
    ) {
      return res.status(409).json({ message: 'That is already what this plan costs' })
    }

    /*
      The replacement first, and the provider before the archive.

      Order matters because the two halves can fail independently. Archiving
      first would leave a moment -- or, if Flutterwave refuses the new plan, a
      permanent state -- where the product is on sale nowhere at all. Creating
      first means the worst outcome is briefly having both, which is visible,
      recoverable, and does not stop anybody buying.
    */
    const replacement = await Plan.create({
      name: plan.name,
      description: plan.description,
      audience: plan.audience,
      interval,
      amountMinor,
      currency,
      kind: 'paid',
      entitlements: plan.entitlements,
      active: true,
      createdBy: new Types.ObjectId(req.user.id),
      replaces: plan._id,
      /*
        The tier link travels with the price.

        Without this, repricing a quarterly or yearly plan produced a
        replacement that belonged to no tier: the catalogue could no longer
        tell which monthly price to compare it against, so the saving line
        vanished from a plan that still saved exactly as much. Both names are
        carried because both are read.
      */
      sameTierAs: plan.sameTierAs ?? plan.yearlyOf,
      yearlyOf: plan.yearlyOf,
      yearlyDiscountBps: plan.yearlyDiscountBps,
    })

    const created = await createPaymentPlan({
      name: `ReadHub ${plan.name}`,
      money: { amountMinor, currency },
      interval: FLW_INTERVAL[interval],
    })

    if (!created.ok) {
      /*
        The old plan is left on sale on purpose. Nothing has changed price,
        the replacement exists but cannot be bought, and an administrator can
        retry its setup -- which is strictly better than withdrawing a working
        product because the provider was having a bad minute.
      */
      await audit(req, {
        category: 'privileged',
        action: 'plan.repriced',
        outcome: 'failure',
        target: { type: 'plan', id: plan._id, label: plan.name },
        metadata: { reason: created.message, stage: 'provider', replacement: String(replacement._id) },
      })

      return res.status(502).json({
        message:
          'The new price was saved but Flutterwave would not accept it yet. The old price is still on sale. Retry setup on the new plan.',
        plan: replacement,
        reason: created.message,
      })
    }

    replacement.flwPlanId = String(created.data.id)
    await replacement.save()

    plan.active = false
    plan.archivedAt = new Date()
    await plan.save()

    // Stops new subscriptions starting on the old price. Existing ones keep
    // renewing at what they agreed to, which is the entire point.
    if (plan.flwPlanId) void deactivatePaymentPlan(plan.flwPlanId)

    await audit(req, {
      category: 'money',
      action: 'plan.repriced',
      target: { type: 'plan', id: replacement._id, label: replacement.name },
      /*
        Both prices, because "what did this product cost in March?" is the
        question this entry exists to answer, and neither figure can be
        recovered from the other afterwards.
      */
      metadata: {
        from: { plan: String(plan._id), amountMinor: plan.amountMinor, currency: plan.currency, interval: plan.interval },
        to: { amountMinor, currency, interval },
      },
    })

    console.log('[billing] plan repriced', {
      name: plan.name,
      from: plan.amountMinor,
      to: amountMinor,
      by: req.user.id,
    })

    /*
      The yearly half is now derived from a price that is no longer on sale.

      It is not touched. Whoever is on it is paying what they agreed to, and
      bringing a year into line is a second decision about somebody's money
      rather than a consequence of the first. But it is said out loud, because
      the alternative is a yearly price that quietly stops relating to the
      month it was calculated from.
    */
    const strandedYearly = await Plan.find({
      $or: [{ sameTierAs: plan._id }, { yearlyOf: plan._id }],
      active: true,
    })
      .select('name amountMinor currency')
      .lean()

    return res.status(201).json({
      plan: replacement,
      archived: plan,
      ...(strandedYearly.length
        ? {
            yearlyNeedsAttention: strandedYearly.map((row) => ({
              _id: row._id,
              name: row.name,
              amountMinor: row.amountMinor,
              currency: row.currency,
            })),
          }
        : {}),
    })
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/* ------------------------------------------------------------ paying yearly */

/** What a year saves today. Read by the panel. */
export const adminGetYearlyDiscount = async (_req: Request, res: Response) => {
  try {
    const row = await YearlyDiscount.findOne({ key: YEARLY_DISCOUNT_KEY }).lean()
    return res.json({
      discountBps: row?.discountBps ?? 0,
      maxBps: MAX_YEARLY_DISCOUNT_BPS,
      note: row?.note,
      changedAt: row?.changedAt,
    })
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/**
 * Sets what a year saves.
 *
 * Changes nothing already on sale. A yearly plan's price is frozen the moment
 * it exists, for the reason every other price is: Flutterwave charges a
 * subscriber against the plan they joined. So this decides what the NEXT
 * yearly plan is created at.
 *
 * Which makes "I changed the discount and nothing happened" a perfectly
 * reasonable thing to conclude, so the response names the plans that no
 * longer match rather than leaving them quietly stale.
 */
export const adminSetYearlyDiscount = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const discountBps = Number(req.body?.discountBps)
    if (!Number.isInteger(discountBps) || discountBps < 0) {
      return res
        .status(400)
        .json({ message: 'The discount must be a whole number of basis points' })
    }
    if (discountBps > MAX_YEARLY_DISCOUNT_BPS) {
      return res.status(400).json({
        message:
          'The most a year can be discounted is ' +
          String(MAX_YEARLY_DISCOUNT_BPS / 100) +
          '%. A paid plan priced at nothing is not a free tier, it is a subscription that renews and charges nobody.',
      })
    }

    const note = String(req.body?.note ?? '').trim() || undefined

    const setting = await YearlyDiscount.findOneAndUpdate(
      { key: YEARLY_DISCOUNT_KEY },
      {
        $set: {
          discountBps,
          note,
          changedBy: new Types.ObjectId(req.user.id),
          changedAt: new Date(),
        },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    )

    await audit(req, {
      category: 'money',
      action: 'billing.yearlyDiscount.set',
      target: { type: 'setting', id: YEARLY_DISCOUNT_KEY, label: 'Yearly discount' },
      metadata: { discountBps, note },
    })

    const stale = await Plan.find({
      kind: 'paid',
      active: true,
      interval: 'yearly',
      yearlyOf: { $exists: true },
      yearlyDiscountBps: { $ne: discountBps },
    })
      .select('name amountMinor currency yearlyDiscountBps')
      .lean()

    return res.json({
      setting,
      /*
        Named rather than counted. Each one is a price somebody may already be
        paying, so bringing it into line is a decision taken one plan at a
        time, not a sweep.
      */
      outOfStep: stale.map((plan) => ({
        _id: plan._id,
        name: plan.name,
        amountMinor: plan.amountMinor,
        currency: plan.currency,
        madeAtBps: plan.yearlyDiscountBps ?? 0,
      })),
    })
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/**
 * Offers an existing monthly tier as a year, at the discount in force.
 *
 * The price is derived here from the monthly amount and the discount -- never
 * sent by the caller, never worked out in a browser. One place for the
 * arithmetic and one rounding rule, so the saving a screen advertises is the
 * saving the card is charged.
 */
export const adminOfferYearly = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const monthly = await Plan.findById(param(req.params.planId))
    if (!monthly) return res.status(404).json({ message: 'No such plan' })

    if (monthly.kind === 'free') {
      return res.status(409).json({ message: 'The free tier is already free for a year.' })
    }
    if (monthly.interval !== 'monthly') {
      return res.status(409).json({
        message: 'Only a monthly plan can be offered as a year. This one is already longer.',
      })
    }
    if (!monthly.active) {
      return res.status(409).json({
        message: 'That plan is off sale. Put it back on sale before offering it as a year.',
      })
    }
    /*
      No provider plan means the monthly tier cannot be bought yet, and a year
      of something nobody can buy is not a product. Checked here rather than
      discovered when the derived plan fails the same way.
    */
    if (!monthly.flwPlanId) {
      return res
        .status(409)
        .json({ message: 'That plan is not finished being set up at Flutterwave yet.' })
    }

    const already = await Plan.findOne({ yearlyOf: monthly._id, active: true }).lean()
    if (already) {
      return res.status(409).json({
        message: monthly.name + ' is already sold by the year. Change that price if it is wrong.',
      })
    }

    const discountBps = await yearlyDiscountBps()
    const { fullMinor, savingMinor, priceMinor } = yearlyPriceFrom(monthly.amountMinor, discountBps)

    /*
      Belt to the setting's braces. The cap stops a discount reaching 100%, but
      the arithmetic is what has to produce something chargeable, and a low
      enough monthly price rounds a year down to nothing well before that.
    */
    if (!Number.isInteger(priceMinor) || priceMinor < 1) {
      return res.status(409).json({
        message:
          'That discount leaves nothing to charge for a year. Lower it, or raise the monthly price.',
      })
    }

    const yearly = await Plan.create({
      name: monthly.name,
      description: monthly.description,
      audience: monthly.audience,
      interval: 'yearly',
      amountMinor: priceMinor,
      currency: monthly.currency,
      kind: 'paid',
      entitlements: monthly.entitlements,
      active: true,
      createdBy: new Types.ObjectId(req.user.id),
      yearlyOf: monthly._id,
      // Both, deliberately. `sameTierAs` is what everything reads now; the
      // older name stays written because the admin panel still asks it which
      // monthly plans are already sold by the year.
      sameTierAs: monthly._id,
      // Frozen beside the price it produced, so "why is this the figure?" is
      // answerable later without knowing what the setting happens to say then.
      yearlyDiscountBps: discountBps,
    })

    const created = await createPaymentPlan({
      name: 'ReadHub ' + monthly.name + ' (yearly)',
      money: { amountMinor: priceMinor, currency: monthly.currency },
      interval: FLW_INTERVAL.yearly,
    })

    if (!created.ok) {
      await audit(req, {
        category: 'privileged',
        action: 'plan.yearlyOffered',
        outcome: 'failure',
        target: { type: 'plan', id: yearly._id, label: yearly.name },
        metadata: { reason: created.message, stage: 'provider' },
      })
      return res.status(502).json({
        message: 'The yearly plan was saved but Flutterwave would not accept it yet. Retry setup.',
        plan: yearly,
        reason: created.message,
      })
    }

    yearly.flwPlanId = String(created.data.id)
    await yearly.save()

    await audit(req, {
      category: 'money',
      action: 'plan.yearlyOffered',
      target: { type: 'plan', id: yearly._id, label: yearly.name },
      metadata: {
        monthlyPlan: String(monthly._id),
        monthlyAmountMinor: monthly.amountMinor,
        discountBps,
        fullMinor,
        savingMinor,
        amountMinor: priceMinor,
        currency: monthly.currency,
      },
    })

    return res.status(201).json({ plan: yearly, fullMinor, savingMinor, discountBps })
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

export const adminArchivePlan = async (req: Request, res: Response) => {
  try {
    const plan = await Plan.findById(param(req.params.planId))
    if (!plan) return res.status(404).json({ message: 'No such plan' })

    /*
      The free tier is not a product and cannot be withdrawn. Archiving it
      would leave `allowanceFor` with no row to fall back to, and its answer
      for a missing free plan is "no ceiling" -- so the panel's archive button
      would silently hand every free account unlimited everything.
    */
    if (plan.kind === 'free') {
      return res.status(409).json({
        message:
          'The free tier cannot be archived. Set its limits to zero if you want to close it off.',
      })
    }

    plan.active = false
    plan.archivedAt = new Date()
    await plan.save()

    // Stops Flutterwave starting new subscriptions on it. Existing ones keep
    // renewing, which is the point of archiving rather than cancelling.
    if (plan.flwPlanId) void deactivatePaymentPlan(plan.flwPlanId)

    /*
      The year goes with the month.

      A yearly plan is the same tier bought differently, so leaving it on sale
      after its monthly half is withdrawn offers a product that has just been
      retired -- at a price derived from a figure nobody can see any more.
      Archiving, not cancelling: whoever already bought a year keeps it, which
      is what archiving has always meant here.
    */
    /*
      Every longer period of the same tier, not only the year.

      A quarterly plan left on sale after its monthly half is withdrawn
      offers a product that has just been retired, at a price derived from a
      figure nobody can see any more -- which was already the reason the
      yearly half went with it. Both link names are matched, because rows
      made before `sameTierAs` carry only the older one.
    */
    const yearly = await Plan.find({
      $or: [{ sameTierAs: plan._id }, { yearlyOf: plan._id }],
      active: true,
    })
    for (const companion of yearly) {
      companion.active = false
      companion.archivedAt = new Date()
      await companion.save()
      if (companion.flwPlanId) void deactivatePaymentPlan(companion.flwPlanId)
      console.log('[billing] archived the yearly half too', { plan: plan.name })
    }

    await audit(req, {
      category: 'privileged',
      action: 'plan.archived',
      target: { type: 'plan', id: plan._id, label: plan.name },
      // Who was on it at the time. Existing subscribers keep renewing, so the
      // number matters when somebody later asks why money is still arriving
      // against a plan nobody can buy.
      metadata: { amountMinor: plan.amountMinor, currency: plan.currency },
    })

    return res.json(plan)
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/* ---------------------------------------------------------------- gating */

/** Every feature, whether it is gated, and which plans include it. */
export const adminListFeatures = async (_req: Request, res: Response) => {
  try {
    const [settings, plans] = await Promise.all([
      FeatureSetting.find({}).lean(),
      Plan.find({ active: true }).select('name entitlements audience kind').lean(),
    ])
    const gated = new Map(settings.map((row) => [row.key, row.gated]))

    return res.json(
      FEATURE_KEYS.map((key) => ({
        key,
        ...FEATURE_LABELS[key],
        kind: FEATURE_KIND[key],
        unit: FEATURE_UNIT[key],
        gated: gated.get(key) ?? false,
        // So an administrator can see what gating this would actually cost
        // people, before they do it -- including what the free tier still
        // leaves them, which is the difference between "fewer" and "none".
        includedIn: plans
          .filter((plan) => (plan.entitlements ?? []).some((row) => row.feature === key))
          .map((plan) => ({
            id: plan._id,
            name: plan.name,
            audience: plan.audience,
            kind: plan.kind,
            limit: (plan.entitlements ?? []).find((row) => row.feature === key)?.limit ?? null,
          })),
      })),
    )
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/**
 * Gates a feature, or frees it.
 *
 * Gating something no plan sells would take it from everybody and give nobody
 * a way to buy it back, so that is refused. Ungating is always allowed -- the
 * way out of a mistake must never be blocked.
 */
export const adminSetFeatureGate = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const key = param(req.params.featureKey) as FeatureKey
    if (!FEATURE_KEYS.includes(key)) return res.status(404).json({ message: 'Unknown feature' })

    const gated = Boolean(req.body?.gated)

    /*
      The sellers, and the free tier they sit above.

      Read once, before the gate is written, because both halves of the guard
      below need them and because an audit entry is written from the same
      answer afterwards.
    */
    /*
      Of the right audience, which is the half this used to miss.

      Enforcement picks the plan from the SUBJECT it weighs: `communities.create`
      is checked against the person and can only be lifted by a reader plan,
      while `communities.unlimitedGroups` is checked against the community and
      can only be lifted by a community one. Both are named `communities.*`,
      and nothing stops an administrator putting either key on either kind of
      plan. So "some non-free plan sells this" could be satisfied by a plan
      that nobody affected is able to buy, and the guard below would then
      measure the wrong free tier as well. `FEATURE_AUDIENCE` is the one
      answer both halves now use.
    */
    const sellers = await Plan.find({
      active: true,
      // `$ne: 'free'` rather than `'paid'`, so a plan the backfill has not
      // reached yet still counts. Refusing to gate because a field is
      // missing would be a data migration deciding product policy.
      kind: { $ne: 'free' },
      audience: FEATURE_AUDIENCE[key],
      'entitlements.feature': key,
      flwPlanId: { $exists: true },
    })
      .select('name audience')
      .lean()

    if (gated) {
      if (sellers.length === 0) {
        return res.status(409).json({
          message: `No ${FEATURE_AUDIENCE[key]} plan on sale includes this feature. Gating it now would take it away with no way to buy it back.`,
        })
      }

      /*
        The other end of the same question: what does somebody get for nothing?

        For a feature that carries an amount, a free plan that does not mention
        the key grants ZERO of it -- absence means off, which is the only
        reading of a missing row that cannot be mistyped into its opposite.
        That is right for a switch, where off is exactly what free means, and
        catastrophic for an amount: gating `communities.create` against a free
        plan with no row for it does not price communities, it stops every
        free reader creating a single one. A paywall that reads as a broken
        button.

        So an amount may only be gated once somebody has said, in the panel,
        how many come free. Zero is a legitimate answer and is accepted --
        what is refused is nobody having answered. The difference between a
        row saying `0` and no row at all is the difference between a decision
        and an oversight, and only one of them should be able to lock people
        out.
      */
      if (FEATURE_KIND[key] === 'amount') {
        /*
          The free plan the enforcement will actually read, not the free plans
          belonging to whatever audiences happen to be selling it. Derived
          from the key rather than from the sellers for the reason above --
          and because taking it from the sellers meant a plan with no
          `audience` recorded put `undefined` into the query, matched no free
          plan at all, and let the gate through with the question unasked.
        */
        const unanswered = await Plan.find({
          kind: 'free',
          audience: FEATURE_AUDIENCE[key],
          'entitlements.feature': { $ne: key },
        })
          .select('name')
          .lean()

        if (unanswered.length > 0) {
          return res.status(409).json({
            message: `Set the free allowance first. ${unanswered
              .map((plan) => plan.name)
              .join(' and ')} does not say how much of this a free account gets, so gating it now would give them none at all. Zero is a fine answer -- it just has to be one.`,
          })
        }
      }
    }

    const setting = await FeatureSetting.findOneAndUpdate(
      { key },
      { $set: { gated, updatedBy: new Types.ObjectId(req.user.id) } },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    )

    /*
      The one action on this screen that takes something away from people.

      Gating a feature removes it from everyone not on a plan that includes
      it, so the entry records which plans could still sell it at the time --
      the question anybody reviewing this decision will ask first.
    */
    await audit(req, {
      category: 'privileged',
      action: gated ? 'feature.gated' : 'feature.freed',
      target: { type: 'feature', id: key, label: FEATURE_LABELS[key]?.label ?? key },
      metadata: { soldOn: sellers.map((plan) => plan.name) },
    })

    console.log('[billing] feature gate changed', { key, gated, by: req.user.id })
    return res.json(setting)
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/* ------------------------------------------------------------- oversight */

/** Money as it stands, and anything that needs a human. */
export const adminBillingOverview = async (_req: Request, res: Response) => {
  try {
    const [
      active,
      pastDue,
      cancelling,
      pendingIntents,
      stuck,
      ungranted,
      uncancellable,
      disputed,
    ] = await Promise.all([
      Subscription.countDocuments({ status: 'active' }),
      Payment.countDocuments({ disputedAt: { $exists: true } }),
      Subscription.countDocuments({ status: 'past_due' }),
      Subscription.countDocuments({ status: 'cancelling' }),
      PaymentIntent.countDocuments({ status: 'pending' }),
      // Pending far longer than any real checkout: the queue worth looking at.
      PaymentIntent.find({
        status: 'pending',
        createdAt: { $lt: new Date(Date.now() - 3_600_000) },
      })
        .select('txRef payerType expectedAmountMinor currency createdAt')
        .sort({ createdAt: 1 })
        .limit(20)
        .lean(),
      /*
        Money taken and nothing given for it.

        The sweep retries these every few minutes, so a number above zero that
        does not fall is the one thing on this screen that means a customer is
        out of pocket right now.
      */
      Payment.countDocuments({ extendedTo: { $exists: false } }),
      /*
        Subscriptions being charged that we cannot stop.

        Flutterwave does not return a subscription id on the charge, so it is
        looked up afterwards; anything still missing one cannot be cancelled by
        the subscriber or by an admin, and has to be stopped by hand in the
        Flutterwave dashboard.
      */
      Subscription.countDocuments({
        status: { $in: ['active', 'past_due'] },
        flwSubscriptionId: { $exists: false },
      }),
    ])

    return res.json({
      subscriptions: { active, pastDue, cancelling },
      pendingIntents,
      needsAttention: stuck,
      ungrantedPayments: ungranted,
      uncancellableSubscriptions: uncancellable,
      /*
        Refunds and chargebacks nobody has looked at.

        Nothing is undone automatically when money goes back -- a buyer keeps
        their book, a subscriber keeps their period -- so this number is the
        only thing standing between a reversal and nobody noticing. It counts
        what has been flagged, not what has been resolved, because resolving
        one is a decision a person makes outside this system.
      */
      disputedPayments: disputed,
    })
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/** Runs the sweep now, for when somebody is waiting on an answer. */
export const adminReconcileNow = async (req: Request, res: Response) => {
  try {
    const report = await reconcilePayments()

    await audit(req, {
      category: 'money',
      action: 'reconciliation.run',
      metadata: report as unknown as Record<string, unknown>,
    })

    return res.json(report)
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/* --------------------------------------------------------- the kill switch */

export const adminGetBillingSwitch = async (_req: Request, res: Response) => {
  try {
    return res.json(await acceptingPayments())
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/**
 * Stops or resumes new payments.
 *
 * Deliberately blunt and deliberately loud: it is the fastest safe action
 * available when something looks wrong, and every flip is recorded with who
 * did it and why they said they did.
 */
export const adminSetBillingSwitch = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const on = Boolean(req.body?.acceptingPayments)
    const message = String(req.body?.message ?? '').trim().slice(0, 300) || undefined

    const row = await BillingSwitch.findOneAndUpdate(
      { key: BILLING_SWITCH_KEY },
      {
        $set: {
          acceptingPayments: on,
          message,
          changedBy: new Types.ObjectId(req.user.id),
          changedAt: new Date(),
        },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    )

    await audit(req, {
      category: 'money',
      action: on ? 'payments.resumed' : 'payments.paused',
      target: { type: 'billing', id: BILLING_SWITCH_KEY, label: 'Payments' },
      metadata: { reason: message },
    })

    console.warn('[billing] payments switched', { on, by: req.user.id })
    return res.json({ on: row.acceptingPayments, message: row.message })
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}

/* ------------------------------------------------------ who is subscribed */

/**
 * The subscriber list.
 *
 * The overview counts; this names. "Twelve active" is not an answer when
 * somebody writes in asking why they were charged, or when you need to know
 * which accounts a price change will actually touch.
 *
 * Paged and filterable, because this grows with the business and a screen that
 * fetches every subscription will stop loading on the day it matters most.
 */
export const adminListSubscriptions = async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, Number(param(req.query.page)) || 1)
    const limit = Math.min(100, Math.max(1, Number(param(req.query.limit)) || 25))

    const filter: Record<string, unknown> = {}

    const status = param(req.query.status)
    if (status && status !== 'all') {
      if (!['active', 'past_due', 'cancelling', 'expired'].includes(status)) {
        return res.status(400).json({ message: 'Unknown status' })
      }
      filter.status = status
    }

    const planId = param(req.query.plan)
    if (planId && planId !== 'all') {
      if (!Types.ObjectId.isValid(planId)) {
        return res.status(400).json({ message: 'That is not a plan id' })
      }
      filter.plan = new Types.ObjectId(planId)
    }

    /*
      Subscriptions we are billing but cannot stop, surfaced as a filter of
      its own. It is the one query an operator needs in a hurry, and hunting
      for it among the others wastes the time that matters.
    */
    if (param(req.query.uncancellable) === 'true') {
      filter.flwSubscriptionId = { $exists: false }
      filter.status = { $in: ['active', 'past_due'] }
    }

    const [rows, total] = await Promise.all([
      Subscription.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('plan', 'name amountMinor currency interval audience')
        .lean(),
      Subscription.countDocuments(filter),
    ])

    /*
      Who it is for, resolved per page rather than denormalised onto the
      subscription. A subscriber's name is not billing data, and copying it
      here would mean a renamed account showing its old name on an invoice
      screen forever.
    */
    const userIds = rows.filter((r) => r.subjectType === 'user').map((r) => r.subject)
    const communityIds = rows.filter((r) => r.subjectType === 'community').map((r) => r.subject)

    const [users, communities] = await Promise.all([
      userIds.length
        ? User.find({ _id: { $in: userIds } }).select('username email').lean()
        : Promise.resolve([]),
      communityIds.length
        ? Community.find({ _id: { $in: communityIds } }).select('name').lean()
        : Promise.resolve([]),
    ])

    const userById = new Map(users.map((u) => [String(u._id), u]))
    const communityById = new Map(communities.map((c) => [String(c._id), c]))

    const shaped = rows.map((row) => {
      const who =
        row.subjectType === 'user'
          ? userById.get(String(row.subject))
          : communityById.get(String(row.subject))

      return {
        ...row,
        subscriber: {
          type: row.subjectType,
          name:
            (who as { username?: string; name?: string })?.username ??
            (who as { name?: string })?.name ??
            'Account no longer exists',
          email: (who as { email?: string })?.email,
        },
        // Stated rather than left to be worked out from a missing field.
        cancellable: Boolean(row.flwSubscriptionId),
      }
    })

    return res.json({
      data: shaped,
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    })
  } catch (error) {
    return serverError(res, 'admin request failed', error)
  }
}
