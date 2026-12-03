import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import morgan from 'morgan'
import helmet from 'helmet'
import cookieParser from 'cookie-parser'
import swaggerUi from 'swagger-ui-express'
import swaggerSpec from './config/swagger.js'
import connectDB from './config/db.js'
import { sanitizeBody } from './middlewares/sanitize.js'
import { generalLimiter } from './middlewares/rateLimit.js'
import authRoutes from './routes/auth.routes.js'
import userProfile from './routes/userProfile.route.js'
import cloudinaryRoutes from './routes/cloudinary-uploads.route.js'
import waitList from './routes/waitlist.route.js'
import bookRoutes from './routes/book.route.js'
import discoverRoutes from './routes/discover.route.js'
import noteRoutes from './routes/notes.route.js'
import adminRoutes from './routes/admin.route.js'
import groupRoutes from './routes/group.route.js'
import { startNotificationScheduler } from './services/notificationScheduler.js'
import communityRoutes from './routes/community.route.js'
import notificationRoutes from './routes/notification.route.js'
import authorRoutes from './routes/author.route.js'
import buddyRoutes from './routes/buddy.route.js'
import moderationRoutes from './routes/moderation.route.js'
import billingRoutes from './routes/billing.route.js'
import marketplaceRoutes from './routes/marketplace.route.js'
import { startReconciliation } from './services/billing/reconcile.js'
import { seedLegacyGates } from './services/billing/seedGates.js'
import { seedAdminRoles } from './services/seedAdminRoles.js'
import { migratePlanEntitlements, seedFreePlans } from './services/seedFreePlans.js'
import { startKycRetention } from './services/kycRetention.js'
import { emailConfiguration } from './services/email.js'

dotenv.config()

const app = express()

// Middleware
const allowedOrigin = [
  process.env.FRONTEND_URL,
  process.env.WAITLIST_URL,
  process.env.DEVELOPMENT_TEST,
  'http://localhost:5173',
  'http://127.0.0.1:5173',
].filter((origin): origin is string => Boolean(origin))

/*
  One proxy in front of us, and exactly one.

  Traefik terminates TLS and forwards to this container, so the client address
  arrives in X-Forwarded-For and `req.ip` would otherwise be the proxy's -- one
  rate-limit bucket for the entire internet. The count matters: trusting more
  hops than actually exist lets a caller prepend their own X-Forwarded-For and
  claim any address they like, which turns the limiter off for whoever knows to
  do it. If another proxy is ever put in front, this number changes with it.
*/
app.set('trust proxy', 1)

// Security headers. CSP is disabled to avoid interfering with the Swagger UI
// assets served at /api-docs; all other hardening headers still apply.
app.use(helmet({ contentSecurityPolicy: false }))
app.use(
  cors({
    origin: allowedOrigin,
    credentials: true,
  }),
)
app.use(express.urlencoded({ extended: true }))
app.use(express.json())
app.use(sanitizeBody)
app.use(cookieParser())
app.use(morgan('dev'))

// The broad ceiling, over everything. Tighter limits sit on the routes that
// warrant them; the payment webhook is deliberately exempt.
app.use(generalLimiter)

// Test route
app.get('/', (_req, res) => {
  res.send('Welcome to ReadHub API')
})

// Routes
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec))
app.use('/api/auth', authRoutes)
app.use('/api/profile', userProfile)
app.use('/api/cloudinary-signature', cloudinaryRoutes)
app.use('/api/waitlist', waitList)
app.use('/api/book', bookRoutes)
app.use('/api/marketplace', marketplaceRoutes)
app.use('/api/notes', noteRoutes)
app.use('/api/discover', discoverRoutes)
app.use('/api/admin', adminRoutes)
app.use('/api/groups', groupRoutes)
app.use('/api/communities', communityRoutes)
app.use('/api/notifications', notificationRoutes)
app.use('/api/authors', authorRoutes)
app.use('/api/buddies', buddyRoutes)
app.use('/api/moderation', moderationRoutes)
app.use('/api/billing', billingRoutes)

const PORT = process.env.PORT || 5000

app.listen(PORT, async () => {
  await connectDB()
  console.log(`Server is running on port ${PORT}`)

  /*
    Billing starts after the database is up, not before.

    Both of these touch collections, and the seed in particular must not run
    against a connection that is not there yet -- it would log a failure and
    leave the pre-existing free-tier limits unrecorded, which reads as every
    free account being handed the paid limits.
  */
  await seedLegacyGates()
  await seedAdminRoles()
  /*
    Order matters between these two. The migration gives existing paid plans
    their entitlements; the seed creates the free tier those plans fall back
    to. Running the seed first would be harmless but reads backwards -- fix
    what exists, then add what is missing.
  */
  await migratePlanEntitlements()
  await seedFreePlans()
  // The net under the webhook: every pending payment is asked about directly.
  startReconciliation()
  // Identity documents are deleted once they have served their purpose. The
  // row survives; only the file goes.
  startKycRetention()

  // Say plainly whether mail can be sent. An unconfigured mailer fails
  // silently -- every send returns success:false and most callers never look
  // -- so the only symptom is that nobody gets anything. One line here means
  // the deploy log answers the question.
  const mail = emailConfiguration()
  console.log(
    mail.configured
      ? `[email] configured, sending as ${mail.from}`
      : `[email] NOT configured -- no mail will be sent (${mail.reason})`,
  )

  // Started after the database is up, because its first act is a query.
  // Disabled by setting NOTIFICATIONS_SCHEDULER=off, which is what a one-off
  // script or a second instance wants so it does not also poll the queue.
  if (process.env.NOTIFICATIONS_SCHEDULER !== 'off') {
    startNotificationScheduler()
  }
})
