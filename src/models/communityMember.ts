import mongoose, { Schema, Document, Model, Types } from 'mongoose'

/**
 * One person's membership of one community.
 *
 * Its own collection rather than an array on the community, because a community
 * is meant to scale to a university. Embedding would mean every join rewrites
 * one ever-growing document, two joins at once contend on it, and at some point
 * it meets Mongo's 16MB ceiling. Here a join is an insert that touches nothing
 * anyone else is reading.
 *
 * The roles are a ladder, not a set: owner > admin > moderator > member. A
 * permission check asks whether the holder's rank clears the bar, so adding a
 * capability later means naming the rank that unlocks it rather than editing
 * every role's list.
 */

export type CommunityRole = 'owner' | 'admin' | 'moderator' | 'member'

export interface ICommunityMember extends Document {
  community: Types.ObjectId
  user: Types.ObjectId
  role: CommunityRole
  /**
   * Whether this member's reading is shown to the community.
   *
   * Joining is what consent rests on; this is the way back from it without
   * leaving. Mirrors the same field on a reading group member.
   */
  visible: boolean
  joinedAt: Date
  /** Set when the migration moved this person across from a reading group. */
  migrated?: boolean
  createdAt: Date
  updatedAt: Date
}

/** Rank order. Higher clears every bar a lower rank clears. */
const RANK: Record<CommunityRole, number> = {
  owner: 3,
  admin: 2,
  moderator: 1,
  member: 0,
}

/**
 * What each capability costs, named once.
 *
 * The PRD lists permissions per role; expressing them as the minimum rank keeps
 * them in one readable place and makes "can a moderator do this?" answerable by
 * reading a single line rather than four lists.
 */
export const PERMISSION_RANK = {
  /*
    A member, not a moderator.

    Starting a reading group is the thing most people join a community to do,
    and putting it behind a moderator meant the ordinary case went through a
    queue.

    What bounds it is NOT the plan ceiling on `communities.unlimitedGroups`.
    An earlier version of this comment said it was, and that was wrong in the
    only configuration that matters: features default to ungated, so
    `ceilingFor` returns null on a fresh deployment and createGroup skips the
    limit entirely. The real bound is `MAX_MEMBER_GROUPS` -- a structural cap
    on how many live groups one member may have started in one community --
    which applies whether or not anybody is being charged for anything.

    The plan ceiling, when an administrator does turn it on, is per
    *community* rather than per member, so this rank also hands every member
    the ability to spend a shared allowance. Hence the refusal that names the
    real numbers, and the audit entry on every creation, so an owner can find
    out where the allowance went.
  */
  createGroup: RANK.member,
  /*
    Removing somebody else's group is a moderation act.

    It sat at RANK.admin while only a moderator could create one. Now that any
    member can, the rank that can make the mess must be below the rank that
    can clear it up, or the only people able to tidy up are the handful of
    admins -- one group at a time. A moderator already removes posts under
    `moderateDiscussion`; a group somebody abandoned is the same job.

    Deleting a group you made yourself is a different question and is not
    answered here -- see `canDeleteGroup`.
  */
  deleteGroup: RANK.moderator,
  postAnnouncement: RANK.admin,
  moderateDiscussion: RANK.moderator,
  inviteMembers: RANK.member,
  manageMembers: RANK.admin,
  createChallenge: RANK.moderator,
  editCommunity: RANK.admin,
  assignRoles: RANK.owner,
  deleteCommunity: RANK.owner,
} as const

export type CommunityPermission = keyof typeof PERMISSION_RANK

/** Whether a role clears the bar for a capability. */
export function can(role: CommunityRole | undefined, permission: CommunityPermission): boolean {
  if (!role) return false
  return RANK[role] >= PERMISSION_RANK[permission]
}

/**
 * Whether this caller may delete a reading group.
 *
 * Two different questions sharing one verb.
 *
 * Undoing your own false start is not an administrative act. A member who
 * creates the wrong group should not have to find an admin to undo a
 * thirty-second mistake, and until somebody does, that mistake is also
 * holding one of the community's group slots. So `isCreator` passes on its
 * own -- and without consulting `role`, because a group need not belong to a
 * community at all and then there is no role to consult.
 *
 * But only while the group is still just theirs. Once other readers have
 * joined, deleting it destroys their positions and puts their conversation
 * beyond reach, and that is an act over other people's work however it
 * started -- so it goes back to needing `deleteGroup` in the community.
 * Without `hasOtherMembers` a rank-0 member could end a fifty-reader group
 * and six months of its comments with one unconfirmed request.
 *
 * `isCreator` means the creator who is *still in the group*; the caller
 * establishes that, because membership lives on the group document rather
 * than here.
 */
export function canDeleteGroup(options: {
  role?: CommunityRole
  isCreator: boolean
  hasOtherMembers: boolean
}): boolean {
  if (options.isCreator && !options.hasOtherMembers) return true
  return can(options.role, 'deleteGroup')
}

const communityMemberSchema = new Schema<ICommunityMember>(
  {
    community: { type: Schema.Types.ObjectId, ref: 'Community', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    role: {
      type: String,
      required: true,
      enum: ['owner', 'admin', 'moderator', 'member'],
      default: 'member',
    },
    visible: { type: Boolean, default: true },
    joinedAt: { type: Date, default: Date.now },
    migrated: { type: Boolean },
  },
  { timestamps: true },
)

/**
 * One membership per person per community, enforced by the database.
 *
 * Also the index that answers "is this caller a member, and what may they do",
 * which runs before almost every community request.
 */
communityMemberSchema.index({ community: 1, user: 1 }, { unique: true })

/** The member list, and finding the admins to notify. */
communityMemberSchema.index({ community: 1, role: 1, joinedAt: -1 })

/** "Which communities am I in", for the reader's own list. */
communityMemberSchema.index({ user: 1, updatedAt: -1 })

const CommunityMember: Model<ICommunityMember> = mongoose.model<ICommunityMember>(
  'CommunityMember',
  communityMemberSchema,
)

export default CommunityMember
