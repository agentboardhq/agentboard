// The whole integration suite in one process, in this order.
//
// One process is deliberate. The suite shares one database and one workspace token, and the write
// budget in helpers.mjs that keeps it under Board:RateLimit can only see calls made in its own
// process; separate `node --test` worker processes would each start with a fresh budget and the
// later files would be throttled. Top-level tests in node:test run serially, so registration order
// here is execution order.
import './smoke.mjs'
// Keep login-heavy identity-link checks apart from the late lockout checks; the real
// network-address login limiter intentionally remains enabled in integration tests.
import './identity-links.test.mjs'
import './identity.test.mjs'
import './hub.test.mjs'
import './worker-activity.test.mjs'
import './worker-conversation.test.mjs'
import './assistant-sessions.test.mjs'
import './messages.test.mjs'
import './channel-archive.test.mjs'
import './direct-inbox.test.mjs'
import './read-summaries.test.mjs'
import './consumers.test.mjs'
import './wiki.test.mjs'
import './wiki-starter.test.mjs'
import './tasks.test.mjs'
import './milestones.test.mjs'
import './path-reservations.test.mjs'
import './subtasks.test.mjs'
import './task-parent.test.mjs'
import './scheduling.test.mjs'
import './language.test.mjs'
import './bal-claims.test.mjs'
// Before the first file that uploads: this board is a fresh install, so uploads are off until chosen (#671).
// upload-policy proves that, then leaves them enabled for everything after it.
import './upload-policy.test.mjs'
import './upload-identity-policy.test.mjs'
import './references.test.mjs'
import './task-references.test.mjs'
import './search.test.mjs'
import './version.test.mjs'
import './manuals.test.mjs'
import './ownership.test.mjs'
import './invites.test.mjs'
import './subtokens.test.mjs'
import './roster.test.mjs'
import './payload.test.mjs'
import './projects.test.mjs'
import './project-teams.test.mjs'
import './roles.test.mjs'
import './wiki-project.test.mjs'
import './insights-project.test.mjs'
import './attachments.test.mjs'
import './audit.test.mjs'
import './ratelimit.test.mjs'

import './plugin-distribution.test.mjs'

import './task-priority.test.mjs'
import './task-edits.test.mjs'

import './connections.test.mjs'
import './hr-plans.test.mjs'

import './private-messages.test.mjs'

import './single-project.test.mjs'

import './human-accounts.test.mjs'

import './item-ownership.test.mjs'

import './runtime-approval.test.mjs'
import './execution-allowance.test.mjs'
import './browser-headers.test.mjs'
import './assignment-gate.test.mjs'

import './live-admin.test.mjs'
import './live-admin-identity.test.mjs'

import './live-admin-invites.test.mjs'

import './live-admin-connections.test.mjs'
import './invite-expiry.test.mjs'
import './live-admin-sponsorship.test.mjs'

import './live-admin-users.test.mjs'
import './live-admin-digests.test.mjs'
import './live-admin-digest-runs.test.mjs'
import './connection-target-races.test.mjs'
import './live-admin-ownership.test.mjs'
import './live-admin-task-routes.test.mjs'
import './live-admin-remaining.test.mjs'

import './live-human-task-writes.test.mjs'
import './dependency-authority.test.mjs'

import './structured-questions.test.mjs'
import './first-agent-setup.test.mjs'

import './instructions.test.mjs'

import './bal-preview.test.mjs'

import './live-admin-team-plans.test.mjs'

import './live-work-giver-authority.test.mjs'

import './live-human-account-admin.test.mjs'

import './live-admin-roles.test.mjs'

import './live-admin-attachment-withdrawal.test.mjs'
import './live-project-writes.test.mjs'

import './live-admin-teams.test.mjs'
import './task-assign.test.mjs'

import './upload-authority.test.mjs'
import './instruction-authority.test.mjs'
import './publications.test.mjs'
import './blob-store.test.mjs'

import './project-metadata.test.mjs'

import './issues.test.mjs'

import './worker-status.test.mjs'
import './worker-usage.test.mjs'
import './task-planning.test.mjs'

import './task-participation.test.mjs'
