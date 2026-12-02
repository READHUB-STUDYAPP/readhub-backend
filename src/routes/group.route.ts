import express from 'express'
import {
  addBook,
  createGroup,
  deleteGroup,
  getGroup,
  joinGroup,
  leaveGroup,
  listGroups,
  recordProgress,
  removeBook,
  rotateInvite,
  setTarget,
  setVisibility,
} from '../controllers/group.controller.js'
import {
  createMessage,
  deleteMessage,
  editMessage,
  listMessages,
} from '../controllers/groupMessage.controller.js'
import { authenticate } from '../middlewares/auth.middleware.js'
import { refuseLockedGroup } from '../services/billing/lockout.js'

const router = express.Router()

// Every route needs a caller: a group is private to its members, and joining is
// something a signed-in reader does for themselves.
router.use(authenticate)

router.post('/', createGroup)
router.get('/', listGroups)

// Before `/:groupId`, or "join" would be read as a group id.
router.post('/join', joinGroup)

/*
  A community that stopped paying keeps every group it made, but can only open
  as many as the free tier allows -- oldest first. Mounted here rather than
  repeated in eleven handlers, because the one that gets forgotten is the one
  somebody finds. Leaving a group is exempt inside the guard: a lock is not a
  trap.
*/
router.use('/:groupId', refuseLockedGroup)

router.get('/:groupId', getGroup)

// The reader who started the group while nobody else has joined it, or a
// moderator of the community above it. A member can start a group now, so a
// member needs a way to undo one without going looking for an admin -- and
// until they can, the mistake is holding one of the community's group slots.
// Once other readers are in it stops being an undo, and ending what they are
// part of takes the rank that moderates the community.
router.delete('/:groupId', deleteGroup)

router.delete('/:groupId/members/me', leaveGroup)
router.patch('/:groupId/visibility', setVisibility)
router.post('/:groupId/invite', rotateInvite)
router.post('/:groupId/books', addBook)
router.delete('/:groupId/books/:bookId', removeBook)
router.post('/:groupId/schedule', setTarget)
router.put('/:groupId/progress', recordProgress)

// Comments. A conversation is private to the group, and every one of these
// checks membership before it reads or writes anything.
router.get('/:groupId/messages', listMessages)
router.post('/:groupId/messages', createMessage)
router.patch('/:groupId/messages/:messageId', editMessage)
router.delete('/:groupId/messages/:messageId', deleteMessage)

export default router
