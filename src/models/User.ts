import type { AdminRole } from './adminRole.js'
import mongoose, { Schema, Document, Model } from 'mongoose'

export type UserRole = 'user' | 'admin'

export interface IUser extends Document {
  username: string
  profilePicture?: string
  email: string
  password?: string
  googleId?: string
  appleId?: string
  provider: ('local' | 'google' | 'apple')[]
  role: UserRole
  /** What they said they were at sign-up. Never a permission. */
  accountKind?: 'student' | 'reader' | 'author'
  /**
   * Which kind of administrator, when `role` is 'admin'.
   *
   * Separate from `role` on purpose: every existing check reads `role` and
   * keeps working untouched, so a change to what admins may do is not also a
   * change to who is authenticated. Meaningless on an ordinary reader.
   */
  adminRole?: AdminRole
  /** @deprecated Superseded by refreshTokens; kept so sessions issued before
   * the change keep working until they expire. */
  refreshToken?: string
  /** One entry per signed-in device. */
  refreshTokens: string[]
  createdAt: Date
  updatedAt: Date
}

const userSchema = new Schema<IUser>(
  {
    username: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    profilePicture: {
      type: String,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    password: { type: String },
    googleId: { type: String },
    appleId: { type: String },
    provider: {
      type: [String],
      enum: ['local', 'google', 'apple'],
      default: ['local'],
    },
    role: {
      type: String,
      enum: ['user', 'admin'],
      default: 'user',
      index: true,
    },
    /*
      What somebody said they were when they signed up.

      Deliberately NOT a permission and deliberately not `role`. Being an
      author is something an account becomes, by creating an author profile
      and having an identity approved -- it is never a kind of account, so
      nothing anywhere may read this to decide what somebody is allowed to do.
      `AuthorProfile` is one-to-one with a user precisely so an author is also
      a reader, with a library and buddies.

      It is kept because it is the only record of who is actually signing up,
      and because the answer should steer onboarding and recommendations
      later. Today it steers one redirect and nothing else.
    */
    accountKind: {
      type: String,
      enum: ['student', 'reader', 'author'],
      // No default: every account that predates this question never answered
      // it, and a default would invent an answer on their behalf.
    },
    /*
      Which kind of administrator. No default: an ordinary reader has none,
      and a default here would quietly hand one to every account created.
    */
    adminRole: {
      type: String,
      enum: ['owner', 'manager', 'support'],
      index: true,
    },
    // One token per signed-in device. A single field meant each login
    // overwrote the last, so signing in on the web silently invalidated the
    // phone's session and the next refresh there logged the user out.
    refreshTokens: {
      type: [String],
      default: [],
      index: true,
    },
    refreshToken: {
      type: String,
    },
  },
  {
    timestamps: true,
  },
)

const User: Model<IUser> = mongoose.model<IUser>('User', userSchema)

export default User
